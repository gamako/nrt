// 設定と、使った金額
import { $ } from "./dom.js";
import { add } from "./log.js";
import { post } from "./net.js";
import { sample } from "./play.js";
import { ui } from "./state.js";
import { addVoicevox, startVoices, useKome } from "./voice-edit.js";

const usd = (n) => "$" + n.toFixed(n < 1 ? 4 : 2);
export function showSpend(m) {
  $("spend").hidden = false;
  $("spend").textContent = `この会話 ${usd(m.session)}・今日 ${usd(m.today)}`;
}
/** 声を選ぶ。VOICEVOX は、この機械で動いているときだけ出す */
let asked = 0;
export async function setVoice() {
  const mine = ++asked;
  const v = $("voice").value === "voicevox" ? "voicevox" : "kome",
    speed = "&speed=" + (localStorage.getItem("speed") ?? ""), // 選んでいなければ、サーバーの速さのまま
    r = ui.on ? await post(`/api/voice?name=${v}${speed}`) : { ok: true };
  if (mine !== asked) return; // 待っている間に、選び直した
  if (r && !r.ok) {
    add("bad", "VOICEVOX が動いていないので、kome-tts で読みます。");
    useKome();
    post("/api/voice?name=kome" + speed);
  }
}
const how = () => (ui.keyed ? (localStorage.getItem("careful") ?? "0") : "mac"),
  judging = () => (ui.keyed ? (localStorage.getItem("judge") ?? "jev") : "shape"),
  careful = () => how() !== "0"; // "0" 節約、"1" ていねい、"mac" この Mac で
export const tellCareful = () => {
  if (ui.on) {
    post("/api/careful?on=" + how());
    post("/api/judge?by=" + judging());
  }
};
const showHow = () => {
  for (const [name, now] of [
    ["careful", how()],
    ["judge", judging()],
  ])
    for (const x of document.getElementsByName(name)) {
      x.checked = x.value === now;
      x.disabled = !ui.keyed && !x.checked;
    }
  $("where").textContent =
    (how() === "mac" ? "声は、この Mac から出ません。" : "話した声は、外（Vercel・Microsoft）に送って文字にします。") +
    (judging() === "jev" ? "文字にした言葉は、言い終わりの判定のために外（Vercel）に送ります。" : "") +
    (ui.keyed ? "" : "ほかを選ぶには、端末で nrt key と打って、API キーを登録してください。");
};
for (const x of document.querySelectorAll("[name=careful],[name=judge]"))
  x.onchange = () => {
    localStorage.setItem(x.name, x.value);
    showHow();
    tellCareful();
  };
/** 設定のタブ。最後に見ていたほうを開く */
const TABS = ["hear", "voice"];
const showTab = (name) => {
  for (const t of TABS) {
    $("tab-" + t).ariaSelected = String(t === name);
    $("page-" + t).classList.toggle("off", t !== name);
  }
};
for (const t of TABS)
  $("tab-" + t).onclick = () => {
    localStorage.setItem("tab", t);
    showTab(t);
  };
$("gear").onclick = () => {
  showHow();
  const tab = localStorage.getItem("tab") === "voice" ? "voice" : "hear";
  showTab(tab);
  $("settings").showModal();
  $("tab-" + tab).focus();
};
for (const d of document.querySelectorAll("dialog"))
  d.addEventListener("click", (e) => {
    if (e.target === d) d.close();
  }); // 外側を押しても閉じる
let usual = 1.3; // 起動したときの速さ
const showSpeed = () => ($("speed-now").textContent = Number($("speed").value).toFixed(1) + " 倍");
$("speed").oninput = showSpeed;
$("speed").onchange = () => {
  localStorage.setItem("speed", $("speed").value);
  setVoice();
  trySound();
};
/** 選んだ声を鳴らす。VOICEVOX の声は、この画面では作れないので鳴らさない */
const trySound = () => {
  if ($("voice").value !== "voicevox") sample(Number(localStorage.getItem("speed") ?? usual)).catch(() => {});
};
startVoices(() => {
  setVoice();
  trySound();
});
fetch("/api/voices")
  .then((r) => r.json())
  .then((v) => {
    $("on-mac").hidden = !v.mac && how() !== "mac";
    usual = v.speed;
    $("speed").value = localStorage.getItem("speed") ?? usual;
    showSpeed();
    if (!v.voicevox) return;
    if (addVoicevox() && ui.on) setVoice();
  })
  .catch(() => {});
// 話し始める前から見られるようにする
fetch("/api/spend")
  .then((r) => r.json())
  .then(showSpend)
  .catch(() => {});
$("spend").onclick = async () => {
  const r = await fetch("/api/spend").catch(() => null);
  if (!r?.ok) return add("bad", "金額を読めませんでした。");
  const s = await r.json();
  showSpend(s);
  const el = (tag, t) => {
    const e = document.createElement(tag);
    e.textContent = t;
    return e;
  };
  $("stats")
    .querySelector("dl")
    .replaceChildren(
      ...[
        ["この会話", usd(s.session)],
        ["今日", usd(s.today)],
        ["直近 24 時間", `${usd(s.last24h)} / 上限 ${usd(s.limit)}`],
        ["これまで全部", usd(s.total)],
      ].map(([k, v]) => {
        const d = document.createElement("div");
        d.append(el("dt", k), el("dd", v));
        return d;
      }),
    );
  $("stats")
    .querySelector("tbody")
    .replaceChildren(
      ...s.days.map((d) => {
        const tr = document.createElement("tr");
        tr.append(
          ...[
            d.day,
            usd(d.hear),
            usd(d.judge),
            usd(d.hear + d.judge),
            d.count,
            d.seconds ? (d.seconds / 60).toFixed(1) + " 分" : "—",
          ].map((t) => el("td", t)),
        );
        return tr;
      }),
    );
  $("stats").showModal();
};

export { careful };
