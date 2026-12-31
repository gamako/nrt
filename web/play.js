// 読み上げ。声を順に鳴らし、割り込まれたら止めて「続きを読む」を付ける
import { setQuiet } from "./buttons.js";
import { $ } from "./dom.js";
import { add, far, follow, rest } from "./log.js";
import { post } from "./net.js";
import { ELSEWHERE } from "./send.js";
import { ui } from "./state.js";
import { how } from "./voices.js";
import { heardAt, opening, sounding, tellCut, tellSpeech, wav } from "./tell.js";

let round = 0; // 割り込まれるたびに変わる
let at = 0; // 次の文を鳴らし始める時刻（AudioContext の時刻）
let chain = Promise.resolve(); // 文を順に鳴らすための列
export const spans = new Map();
/** 読まれなかった文に印を付け、「続きを読む」を出す */
export function cut(list) {
  if (!list.length) return;
  for (const s of list) {
    clearTimeout(s.timer);
    s.classList.remove("now");
    s.classList.add("cut");
    spans.delete(s.num);
  }
  if (ui.cutoff) {
    ui.cutoff.push(...list);
    if (ui.cutoff.button.isConnected) list.at(-1).parentNode.append(ui.cutoff.button);
    return follow();
  }
  const all = (ui.cutoff = [...list]),
    b = document.createElement("button");
  all.button = b;
  b.className = "more";
  b.textContent = "▶ 続きを読む";
  const resume = (all.resume = async (first) => {
    if (!ui.on) return add("note", ELSEWHERE);
    if (ui.look) return add("note", "「こちらで使う」を押すと読めます");
    if (ui.quiet && !first) await setQuiet(false);
    b.disabled = true;
    if (ui.cutoff === all) ui.cutoff = null;
    for (const s of all) {
      spans.set(s.num, s);
      s.classList.remove("cut");
    }
    const r = await post("/api/read" + (first ? "?first" : ""), JSON.stringify(all.map((s) => s.num)));
    if (r?.ok) return b.remove();
    for (const s of all) {
      spans.delete(s.num);
      s.classList.add("cut");
    }
    if (r) {
      b.remove();
      add("bad", "この続きは、もう読めません。");
    } else b.disabled = false;
  });
  b.onclick = () => resume(false);
  list[0].parentNode.append(b);
  follow();
}
let trial = null; // 設定で試しに鳴らしている声
export function playing() {
  showStop();
  ui.ear?.postMessage({ playing: ui.nodes.length > 0 || !!trial });
  if (document.body.dataset.state !== "hear") rest();
  if (ui.muted && !ui.nodes.length && !ui.waiting.length && !trial) ui.ctx?.suspend();
}
/** 音の出入り口。使っていない間は止めておく（動かしたままだと、機械がスリープしなくなる） */
export const audio = async () => {
  ui.ctx ??= new AudioContext();
  await ui.ctx.resume();
  return ui.ctx;
};
let gone = 0; // 文と文の間で消えたり出たりしないように、少し待ってから消す
const isReading = () => ui.nodes.length > 0 || ui.waiting.length > 0;
const hideStop = () => {
  clearTimeout(gone);
  gone = 0;
  $("reading").hidden = true;
  far();
};
/** 読んでいる間だけ、止めるボタンを出す。Claude の作業は止めない */
function showStop() {
  if (!isReading()) {
    if (!gone && !$("reading").hidden) gone = setTimeout(hideStop, 1000);
    return;
  }
  clearTimeout(gone);
  gone = 0;
  if ($("reading").hidden) {
    $("reading").hidden = false;
    follow();
  }
}
export async function stopReading() {
  if ($("reading").hidden) return;
  hideStop();
  ui.hushing = true;
  ui.unsure = false;
  ui.cutoff = null;
  hush();
  const r = await post("/api/hush");
  if (!r?.ok) ui.hushing = false;
}
$("stop").onclick = stopReading;
/** 読み上げの音量。声かもしれない音がしたら、声だと分かるまで下げておく */
let volume = null;
function out() {
  if (!volume) {
    volume = ui.ctx.createGain();
    volume.connect(ui.ctx.destination);
  }
  return volume;
}
export const duck = (low) => volume?.gain.setTargetAtTime(low ? 0.25 : 1, ui.ctx.currentTime, 0.04);
export function hush() {
  stopTrial();
  duck(false);
  tellCut([...sounding]);
  round++;
  at = 0;
  jobs = [];
  chain = Promise.resolve();
  for (const n of ui.nodes.splice(0)) {
    n.onended = null;
    n.stop();
  }
  cut(ui.waiting.splice(0));
  playing();
  hideStop();
}
/** kome-tts に作らせる。一つずつ頼み、割り込まれたら残りは頼まない */
let worker = null,
  jobs = [],
  making = null,
  jobId = 0;
export function kome(text, speed) {
  if (!worker) {
    worker = new Worker("/voice.js", { type: "module" });
    worker.onmessage = ({ data }) => {
      const j = making;
      making = null;
      if (data.error) j.no(new Error(data.error));
      else j.ok(data);
      next();
    };
    worker.onerror = (e) => {
      worker.terminate();
      worker = null;
      for (const j of [making, ...jobs.splice(0)]) j?.no(new Error(e.message || "声を作る部品を読み込めません"));
      making = null;
    };
  }
  return text == null
    ? null
    : new Promise((ok, no) => {
        jobs.push({ id: ++jobId, text, speed, ok, no });
        next();
      });
}
function next() {
  if (making || !jobs.length) return;
  making = jobs.shift();
  worker.postMessage({ id: making.id, text: making.text, how: { ...how($("voice").value), speed: making.speed } });
}
const samples = ({ pcm, rate }) => {
  if (!pcm.length) return null;
  const b = ui.ctx.createBuffer(1, pcm.length, rate);
  b.copyToChannel(pcm, 0);
  return b;
};
/** 設定で選んだ声を、短い文で聞いてみる。返事を読んでいる間は、そちらの声が次の文から変わるので鳴らさない */
let trying = 0;
export async function sample(speed) {
  stopTrial();
  const mine = ++trying,
    got = await kome("こんにちは。この声で、返事を読みます。", speed);
  await audio();
  if (mine !== trying) return;
  if (isReading() || ui.talking) return playing();
  trial = ui.ctx.createBufferSource();
  trial.buffer = samples(got);
  trial.connect(out());
  trial.onended = stopTrial;
  trial.start();
  playing();
}
/** 試し聞きをやめる。返事を読み始めるときと、話し始めたとき */
function stopTrial() {
  trying++;
  if (!trial) return;
  trial.onended = null;
  trial.stop();
  trial = null;
  playing();
}
export function play(id, span, own) {
  stopTrial();
  const mine = round,
    bytes = own
      ? kome(own.text, own.speed)
      : fetch("/api/audio?id=" + id).then((r) => {
          if (!r.ok) throw new Error(r.status);
          return r.arrayBuffer();
        });
  const no = opening(); // 知らせる再生の番号。聞いている相手がいなければ 0
  if (no && !own) tellSpeech({ t: "made", play: no, id });
  // 画面で作った声は、できたら上げる。再生は待たせない
  bytes
    .then((got) => {
      if (no && own && sounding.has(no) && got.pcm.length)
        return fetch(`/api/speech-sound?play=${no}&id=${id}&turn=${ui.turn}`, {
          method: "POST",
          headers: { "x-nrt": "1" },
          body: wav(got.pcm, got.rate),
        });
    })
    .catch(() => {});
  ui.waiting.push(span);
  showStop();
  const finish = () => {
    clearTimeout(span.timer);
    span.classList.remove("now");
    ui.waiting = ui.waiting.filter((x) => x !== span);
    showStop();
  };
  chain = chain
    .then(async () => {
      const got = await bytes;
      if (mine !== round) return;
      await audio();
      if (mine !== round) return;
      const buffer = own ? samples(got) : await ui.ctx.decodeAudioData(got);
      if (mine !== round) return;
      if (!buffer) {
        tellCut([no]);
        return finish();
      }
      const n = ui.ctx.createBufferSource();
      n.buffer = buffer;
      n.connect(out());
      at = Math.max(at, ui.ctx.currentTime + 0.05);
      n.start(at);
      if (sounding.has(no)) tellSpeech({ t: "scheduled", play: no, id, at: heardAt(at) });
      span.timer = setTimeout(() => span.classList.add("now"), (at - ui.ctx.currentTime) * 1000);
      at += buffer.duration;
      ui.nodes.push(n);
      playing();
      n.onended = () => {
        if (sounding.delete(no)) tellSpeech({ t: "ended", play: no });
        finish();
        ui.nodes = ui.nodes.filter((x) => x !== n);
        playing();
      };
    })
    .catch((e) => {
      tellCut([no]);
      finish();
      if (mine === round) add("bad", "鳴らせませんでした: " + e.message);
    });
}
