// マイク。声の始まりと終わりを見分けて、一区切りずつ送る
import { toggle } from "./buttons.js";
import { $ } from "./dom.js";
import { add, follow, hearing, rest, unsketch } from "./log.js";
import { post } from "./net.js";
import { audio, duck, hush, playing, stopReading } from "./play.js";
import { careful } from "./settings.js";
import { ui } from "./state.js";

let stream, mic, meter, wake;
let pcm = []; // 話している一区切りの音
/** 許可の確認を画面に出してよいか。画面を見ているか、マイクが入っているときだけにする */
export const tellWatch = () => {
  if (ui.on)
    fetch("/api/watch?on=" + (document.hidden && ui.muted ? 0 : 1), {
      method: "POST",
      headers: { "x-nrt": "1" },
    }).catch(() => {});
};
/** 丸の大きさで、マイクに声が入っていることを見せる */
function level() {
  if (!meter) return document.body.style.removeProperty("--level");
  const a = new Float32Array(meter.fftSize);
  meter.getFloatTimeDomainData(a);
  document.body.style.setProperty(
    "--level",
    Math.min(1.6, 0.8 + Math.sqrt(a.reduce((n, x) => n + x * x, 0) / a.length) * 8).toFixed(2),
  );
  requestAnimationFrame(level);
}
/** 話した一区切りを送る。始まりと同じ番号を付けて、話し始めたときの相手に届くようにする */
let utter = "";
let brief = ""; // 読み上げ中の、短い声か通知音の番号
async function send(blob, u = utter) {
  const r = await post("/api/segment?u=" + u, blob);
  if (r?.status === 409) add("bad", "つなぎ直した直後だったので、渡せませんでした。もう一度話してください。");
}
let worklet = null,
  micId = 0;
let nextPeek = 0; // 話し続けている間は、途中の声も送って文字を出す。次に送る長さ（32 ms ごとの数）。初めは 2.5 秒、後は 3 秒ごとで、長くなるほど間をあける
/** 話している途中の言葉を捨てる。まだ話していたら、そのひと続きが終わるまで捨てる */
export function cancel() {
  if (!ui.draft && !ui.talking) return;
  ui.dropped = ui.talking;
  unsketch();
  pcm = [];
  ui.unsure = false;
  post("/api/cancel");
}
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.isComposing && !document.querySelector("dialog[open]")) {
    if (ui.draft || ui.talking) cancel();
    else stopReading();
  }
});
let earReady = null;
/** 声を見分ける別スレッドを用意する。使えるようになるまで待つ */
const listen = () =>
  (earReady ??= new Promise((ok, no) => {
    const fail = (text) => {
      ui.ear?.terminate();
      ui.ear = earReady = null;
      no(new Error(text));
    };
    ui.ear = new Worker("/ear.js", { type: "module" });
    ui.ear.onerror = (e) => {
      fail(e.message || "声を見分ける部品を読み込めません");
      if (!ui.muted) {
        setMic(false);
        add("bad", "声を見分ける部品が止まりました。マイクを入れ直してください。");
      }
    };
    ui.ear.onmessage = ({ data }) => {
      if (data.type === "ready") return ok();
      if (data.type === "error") return fail(data.text);
      if (!mic || data.n !== micId) return; // 止めた後に届いた分は使わない
      if (data.type === "sound") {
        pcm.push(data.pcm);
        if (careful() && !brief && !ui.dropped && pcm.length >= nextPeek) {
          nextPeek = pcm.length + Math.max(94, pcm.length >> 2);
          fetch("/api/partial?u=" + utter, { method: "POST", headers: { "x-nrt": "1" }, body: new Blob(pcm) }).catch(
            () => {},
          );
        }
        return;
      }
      if (data.type === "maybe") return void duck(true);
      if (data.type === "brief") {
        ui.talking = false;
        brief = crypto.randomUUID();
        pcm = [];
        return;
      }
      if (data.type === "end" && brief) {
        // 読み上げは続けたまま聞き取る。言葉だったら、サーバーが hush を返す
        const u = brief,
          blob = new Blob(pcm),
          r = ui.waiting.find((s) => s.classList.contains("now"))?.num ?? "";
        brief = "";
        pcm = [];
        duck(false);
        return void post(`/api/start?brief&u=${u}&client=${ui.aim ?? ui.client}&reading=${r}`).then(() =>
          send(blob, u),
        );
      }
      if (data.type === "start") {
        ui.talking = true;
        ui.dropped = false;
        pcm = [];
        nextPeek = 78;
        if (!ui.unsure) ui.cutoff = null;
        ui.unsure = true;
        const r = ui.waiting.find((s) => s.classList.contains("now"))?.num ?? "";
        hush();
        post(`/api/start?u=${(utter = crypto.randomUUID())}&client=${ui.aim ?? ui.client}&reading=${r}`);
        hearing("聞き取り中");
        clearTimeout(ui.idle);
      } else if (ui.dropped) {
        ui.talking = ui.dropped = false;
        pcm = [];
        rest();
      } else {
        ui.talking = false;
        send(new Blob(pcm));
        pcm = [];
        hearing("聞き取り中");
      }
    };
  }));
async function openMic() {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  await audio();
  await (worklet ??= ui.ctx.audioWorklet.addModule("/mic.js").catch((e) => {
    worklet = null;
    throw e;
  }));
  if (!ui.on) return closeMic();
  await listen();
  if (!ui.on) return closeMic();
  mic = new AudioWorkletNode(ui.ctx, "mic");
  const { port1, port2 } = new MessageChannel();
  mic.port.postMessage({ to: port1 }, [port1]);
  ui.ear.postMessage({ from: port2, n: ++micId, playing: ui.nodes.length > 0 }, [port2]);
  const source = ui.ctx.createMediaStreamSource(stream);
  source.connect(mic);
  meter = ui.ctx.createAnalyser();
  meter.fftSize = 512;
  source.connect(meter);
  level();
}
/** マイクそのものを閉じる。話している途中の分は送らずに捨てる */
export function closeMic() {
  for (const t of stream?.getTracks() ?? []) t.stop();
  mic?.disconnect();
  ui.ear?.postMessage({ stop: true });
  stream = mic = meter = undefined;
  pcm = [];
  brief = "";
  duck(false);
  if (ui.talking) {
    ui.talking = false;
    ui.unsure = false;
    send(new Blob());
  } // 「話し中」をサーバーに解かせる
}
/** マイクの入・切。切っている間も、返事の表示と読み上げは続く。次に開いたときも覚えている */
async function setMic(want) {
  if ($("mute").disabled || want === !ui.muted) return;
  $("mute").disabled = true;
  if (!want) {
    ui.muted = true;
    closeMic();
  } else
    try {
      await openMic();
      ui.muted = !mic;
    } catch (e) {
      closeMic();
      add("bad", "マイクを使えませんでした: " + e.message);
    }
  $("mute").disabled = false;
  showMute();
  tellWatch();
  awake();
  playing();
}
$("mute").onclick = async () => {
  const want = ui.muted;
  await setMic(want);
  if (want === !ui.muted) localStorage.setItem("mic", want ? "1" : "0");
};
/** 前にマイクを入れていたら、押さなくても入れる。見えていないタブでは、見えるまで待つ */
export async function recallMic() {
  if (!ui.on || !ui.muted || document.hidden || localStorage.getItem("mic") !== "1") return;
  const p = await navigator.permissions?.query({ name: "microphone" }).catch(() => null);
  if (p?.state !== "granted") return;
  // ブラウザが、画面にさわるまで音を扱わせないことがある。そのときは、最初にさわったときに入れる
  if (await Promise.race([audio(), new Promise((ok) => setTimeout(ok, 1000))])) await setMic(true);
}
/** マイクが入っている間は、画面を消さない */
export async function awake() {
  if (ui.muted) {
    wake?.release();
    wake = undefined;
  } else if (!document.hidden && (!wake || wake.released))
    wake = await navigator.wakeLock?.request("screen").catch(() => {});
}
document.addEventListener("visibilitychange", () => {
  tellWatch();
  awake();
  recallMic();
});
/** 開いてから一度もマイクを入れず、文字も送っていない間は、話した言葉が出る場所で、切れていることを知らせる */
let hint = false;
export function showHint(want = hint) {
  hint = want;
  $("hint").hidden = !(hint && ui.on && ui.muted);
  follow();
}
$("hint").onclick = () => $("mute").click();
export function showMute() {
  if (!ui.muted) hint = false;
  showHint();
  toggle($("mute"), "マイク", !ui.muted);
}
