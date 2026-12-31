// 設定の「読み上げの声」。声を選び、つまみで変え、名前を付けて保存する
import { $ } from "./dom.js";
import {
  add,
  aimAt,
  choose,
  chosen,
  DIALS,
  isApart,
  isOwn,
  isTuned,
  nameFor,
  now,
  overwrite,
  remove,
  setApart,
  tune,
  voices,
} from "./voices.js";

let extra = []; // kome-tts のほかの声（VOICEVOX）
let changed = () => {}; // 選んだとき・値を変えたとき
const dials = new Map();
const id = () => $("voice").value;

/** 選ぶ所を作り直す */
function fill(want) {
  $("voice").replaceChildren(...[...voices().map((v) => [v.name, v.id]), ...extra].map((v) => new Option(...v)));
  $("voice").value = want;
  if (id() !== want) $("voice").value = "kome";
  show();
}
/** 今の値を、つまみに出す */
function show() {
  const v = now(id()),
    fixed = !isTuned(id());
  $("base").value = v.base;
  for (const [key, { input, out }] of dials) out.textContent = input.value = v[key];
  $("shape").hidden = id() === "voicevox";
  $("back").disabled = fixed;
  $("over").disabled = fixed || !isOwn(id()); // 初めからある声は変えない
  $("drop").hidden = !isOwn(id());
  $("drop").textContent = "消す";
  naming(false);
}
/** 名前を付けている間は、ボタンの列を名前の欄に替える */
function naming(on) {
  $("naming").hidden = !on;
  $("acts").hidden = on;
}
function pick(want) {
  choose(want);
  fill(want);
  changed();
}
function turn(part) {
  tune(id(), part);
  show();
  changed();
}
/** onchange は、選んだときと、値を変えたときに呼ぶ */
export function startVoices(onchange) {
  for (const [key, label, min, max] of DIALS) {
    const row = document.createElement("label"),
      input = document.createElement("input"),
      out = document.createElement("output"),
      name = document.createElement("span");
    name.textContent = label;
    Object.assign(input, { type: "range", min, max, step: 1 });
    input.oninput = () => (out.textContent = input.value);
    input.onchange = () => turn({ [key]: Number(input.value) });
    row.className = "dial";
    row.append(name, input, out);
    $("dials").append(row);
    dials.set(key, { input, out });
  }
  $("voice").onchange = () => pick(id());
  $("apart").onchange = () => {
    const before = JSON.stringify(now(id()));
    setApart($("apart").checked);
    fill(chosen());
    if (JSON.stringify(now(id())) !== before) changed();
  };
  $("base").onchange = () => turn({ base: $("base").value });
  $("back").onclick = () => pick(id());
  $("over").onclick = () => {
    overwrite(id());
    show();
  };
  $("add").onclick = () => {
    $("voice-name").value = nameFor(id());
    naming(true);
    $("voice-name").select();
  };
  const done = () => {
    const name = $("voice-name").value.trim();
    if (!name) return $("voice-name").focus();
    const made = add(id(), name);
    choose(made);
    fill(made);
  };
  $("name-ok").onclick = done;
  $("name-no").onclick = () => naming(false);
  $("voice-name").onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") done();
    else if (e.key === "Escape") naming(false);
    else return;
    e.preventDefault(); // 設定の画面は閉じない
  };
  // 戻せないので、2 回押して消す
  $("drop").onclick = () => {
    if ($("drop").textContent === "消す") return ($("drop").textContent = "本当に消す");
    remove(id());
    pick("kome");
  };
  $("drop").onblur = () => ($("drop").textContent = "消す");
  fill(chosen());
  changed = onchange;
}
/** 話す相手が替わった。その相手の声に切り替える。替わっていなければ false */
let aimed = "";
export function aimVoice(peer) {
  const place = peer?.place ?? "";
  if (place === aimed) return false;
  aimAt((aimed = place));
  $("apart-row").classList.toggle("off", !place);
  $("apart-name").textContent = peer?.name ?? "";
  $("apart").checked = isApart();
  fill(chosen());
  return true;
}
/** VOICEVOX が使えなかったとき。選んだことは覚えておき、次に動いていたら使う */
export const useKome = () => fill("kome");
/** VOICEVOX が動いていれば足す。前に選んでいたら、選び直して true */
export function addVoicevox() {
  extra = [["VOICEVOX:ずんだもん", "voicevox"]];
  const was = chosen() === "voicevox";
  fill(was ? "voicevox" : id());
  return was;
}
