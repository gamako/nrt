// マイクと読み上げの、入・切のボタン
import { $ } from "./dom.js";
import { add } from "./log.js";
import { recallMic } from "./mic-input.js";
import { post } from "./net.js";
import { hush, kome, spans } from "./play.js";
import { ui } from "./state.js";

const ICON = {
  // 切のときは、斜めの線を重ねる
  マイク: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M9 21h6"/>',
  読み上げ: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"/>',
};
/** 入・切を見せるボタン。絵だけなので、名前は読み上げソフトと吹き出しに出す */
export function toggle(b, name, on) {
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}${on ? "" : '<path d="M4 3.5l16 17"/>'}</svg>`;
  b.title = `${name} ${on ? "入" : "切"}（押すと${on ? "止める" : "使う"}）`;
  b.setAttribute("aria-label", name);
  b.setAttribute("aria-pressed", on);
  b.classList.toggle("off", !on);
}
/** 読み上げだけ止める。返事は読むための書き方で、全部画面に出る。次に開いたときも覚えている。
    ブラウザは、画面を一度さわるまで音を鳴らせないので、それまでは止めておく */
const wantsVoice = () => localStorage.getItem("quiet") !== "1";
ui.quiet = !wantsVoice() || !navigator.userActivation?.hasBeenActive;
export const tellQuiet = () => post("/api/quiet?on=" + (ui.quiet ? 1 : 0));
export function showQuiet() {
  toggle($("quiet"), "読み上げ", !ui.quiet);
}
export async function setQuiet(want) {
  $("quiet").disabled = true;
  const r = await post("/api/quiet?on=" + (want ? 1 : 0));
  $("quiet").disabled = false;
  if (!r?.ok) {
    if (r) add("bad", "読み上げを切り替えられませんでした。");
    return;
  }
  ui.quiet = want;
  showQuiet();
  if (ui.quiet) {
    for (const s of ui.waiting.splice(0)) {
      clearTimeout(s.timer);
      s.classList.remove("now");
    }
    spans.clear();
    hush();
  } else if ($("voice").value !== "voicevox") kome();
}
$("quiet").onclick = () => {
  localStorage.setItem("quiet", ui.quiet ? "0" : "1");
  setQuiet(!ui.quiet);
};
for (const type of ["pointerup", "keydown"])
  addEventListener(type, function first(e) {
    if (!navigator.userActivation?.hasBeenActive) return;
    removeEventListener(type, first);
    if (!$("mute").contains(e.target)) recallMic();
    if (ui.on && ui.quiet && wantsVoice() && !$("quiet").contains(e.target)) setQuiet(false);
  });
