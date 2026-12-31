// 設定の「読み上げの声」。声を選ぶ・それを元に作る・値を変える・消す
import { $ } from "./dom.js";
import { change, copy, DIALS, find, isOwn, remove, voices } from "./voices.js";

let extra = []; // kome-tts のほかの声（VOICEVOX）
let picked = () => {}; // 選んだとき・値を変えたとき
const dials = new Map();

/** 選ぶ所を作り直す */
function fill(id) {
  $("voice").replaceChildren(
    ...voices().map((v) => new Option(v.name || "（名前なし）", v.id)),
    ...extra.map((v) => new Option(...v)),
  );
  $("voice").value = id;
  if ($("voice").value !== id) $("voice").value = "kome";
  show();
}
/** 選んでいる声の値を出す。変えられるのは、自分で作った声だけ */
function show() {
  const id = $("voice").value,
    v = find(id);
  $("make").hidden = id === "voicevox";
  $("shape").hidden = !isOwn(id);
  $("drop").textContent = "消す";
  if (!isOwn(id)) return;
  $("voice-name").value = v.name;
  $("base").value = v.base;
  for (const [key, { input, out }] of dials) out.textContent = input.value = v[key];
}
function pick(id) {
  localStorage.setItem("voice", id);
  fill(id);
  picked();
}
/** changed は、選んだときと、値を変えたときに呼ぶ */
export function startVoices(changed) {
  for (const [key, label, min, max] of DIALS) {
    const row = document.createElement("label"),
      input = document.createElement("input"),
      out = document.createElement("output"),
      name = document.createElement("span");
    name.textContent = label;
    Object.assign(input, { type: "range", min, max, step: 1 });
    input.oninput = () => (out.textContent = input.value);
    input.onchange = () => {
      change($("voice").value, { [key]: Number(input.value) });
      picked();
    };
    row.className = "dial";
    row.append(name, input, out);
    $("dials").append(row);
    dials.set(key, { input, out });
  }
  $("voice").onchange = () => pick($("voice").value);
  $("make").onclick = () => {
    pick(copy($("voice").value));
    $("voice-name").select();
  };
  $("voice-name").oninput = () => {
    const id = $("voice").value,
      name = $("voice-name").value.trim();
    change(id, { name });
    $("voice").selectedOptions[0].textContent = name || "（名前なし）";
  };
  $("base").onchange = () => {
    change($("voice").value, { base: $("base").value });
    picked();
  };
  // 戻せないので、2 回押して消す
  $("drop").onclick = () => {
    if ($("drop").textContent === "消す") return ($("drop").textContent = "もう一度押すと消えます");
    remove($("voice").value);
    pick("kome");
  };
  $("drop").onblur = () => ($("drop").textContent = "消す");
  fill(localStorage.getItem("voice") ?? "kome");
  picked = changed;
}
/** VOICEVOX が動いていれば足す。前に選んでいたら、選び直して true */
export function addVoicevox() {
  extra = [["VOICEVOX:ずんだもん", "voicevox"]];
  const was = localStorage.getItem("voice") === "voicevox";
  fill(was ? "voicevox" : $("voice").value);
  return was;
}
