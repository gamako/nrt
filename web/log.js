// 会話の表示と、下に出す様子。新しいものが下。上に戻って読んでいる間は動かさない
import { $, make } from "./dom.js";
import { markdown } from "./markdown.js";
import { cancel } from "./mic-input.js";
import { hush, spans } from "./play.js";
import { ui } from "./state.js";

export const state = (kind, t) => {
  document.body.dataset.state = kind;
  if ($("state").textContent !== t) $("state").textContent = t;
};

// ---- 会話の表示。新しいものが下。上に戻って読んでいる間は動かさない
export function put(el, parent = $("list")) {
  if (parent === $("list") && ui.draft) parent.insertBefore(el, ui.draft);
  else parent.append(el);
  while ($("list").childElementCount > 500) $("list").querySelector(":scope>:not(.ask)").remove();
  follow();
}
const jump = (top) =>
  $("log").scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion:reduce)").matches ? "auto" : "smooth" });
let bottom = true; // 一番下を見ているか
export const far = () => {
  const l = $("log"),
    d = l.scrollHeight - l.scrollTop - l.clientHeight;
  bottom = d < 80;
  $("down").hidden = d < 150;
  away();
};
$("log").onscroll = far;
// 確認の欄が出て狭くなっても、一番下を見ていたなら一番下のままにする
export const follow = () => {
  if (bottom) $("log").scrollTop = $("log").scrollHeight;
  far();
};
new ResizeObserver(follow).observe($("log"));
/** 画面の外にある、答えていない確認へ飛ぶボタン。急ぐもの（保留でないもの）を先にする */
let target = null;
function away() {
  const l = $("log").getBoundingClientRect(),
    out = [...document.querySelectorAll(".ask")].filter((c) => {
      const r = c.getBoundingClientRect();
      return r.bottom < l.top + 40 || r.top > l.bottom - 40;
    });
  target = out.find((c) => !c.classList.contains("held")) ?? out.at(-1);
  $("toask").hidden = !target;
  if (target)
    $("toask").textContent =
      (target.getBoundingClientRect().top < l.top ? "↑" : "↓") +
      " 許可の確認へ" +
      (out.length > 1 ? `（${out.length} 件）` : "");
}
$("toask").onclick = () => {
  const c = target,
    l = $("log");
  if (!c?.isConnected) return;
  jump(l.scrollTop + c.getBoundingClientRect().top - l.getBoundingClientRect().top - 60);
  c.classList.add("mark");
  setTimeout(() => c.classList.remove("mark"), 2500);
};
$("down").onclick = () => jump($("log").scrollHeight);
let fade = 0;
/** 聞き取り中の言葉。話し始めたらすぐ、一番下に仮の吹き出しを出し、渡ったら本物に置き換える。まだ渡していないので、下のボタンで取り消せる */
function sketch(t) {
  if (!ui.draft) {
    const p = make("p", "m me"),
      x = make("button"),
      dots = make("span", "dots");
    x.textContent = "取り消す";
    x.title = "この言葉を渡さない（Esc）";
    x.onclick = cancel;
    dots.append(make("i"), make("i"), make("i"));
    p.append(make("span"), dots);
    const d = make("div", "draft");
    d.append(p, x);
    put(d);
    ui.draft = d;
  }
  if (t != null) ui.draft.querySelector("span").textContent = t;
  follow();
  clearTimeout(fade);
  fade = setTimeout(unsketch, 60000); // 渡ったとも渡さなかったとも知らせが来ないとき
}
export function unsketch() {
  clearTimeout(fade);
  ui.draft?.remove();
  ui.draft = null;
  far();
}
export function add(c, t) {
  const p = document.createElement("p");
  p.className = "m " + c;
  p.textContent = t;
  ui.reply = ui.shown = null;
  put(p);
  return p;
}
/** 作業の途中のまとめ。会話の記録と見回りの両方から届くことがあるので、同じものは 1 度だけ出す */
export function thought(t, id) {
  if (id && [...$("list").querySelectorAll(".think")].some((x) => x.dataset.id === id)) return;
  add("think", t).dataset.id = id;
}
export function sentence(t) {
  if (!ui.reply?.isConnected) ui.reply = add("ai", "");
  const s = document.createElement("span");
  s.textContent = t;
  put(s, ui.reply);
  return s;
}
/** 読み上げないもの。続けて来たら 1 つにまとめ、表などが途中まででも崩れないように全体を整え直す */
export function show(t, code, main) {
  const c = main ? "m ai md" : code ? "m show code" : "m show md";
  if (!t.trim() && ui.shown?.className !== c) return;
  if (ui.shown?.className !== c) {
    const p = make("div", c);
    ui.reply = null;
    put(p);
    ui.shown = p;
    p.raw = t;
  } else ui.shown.raw += "\n" + t;
  if (code) ui.shown.textContent = ui.shown.raw;
  else ui.shown.replaceChildren(...markdown(ui.shown.raw));
  follow();
}
/** 話し声が無いときの状態 */
export function rest() {
  clearTimeout(ui.idle);
  if (ui.draft && !ui.draft.querySelector("span").textContent) unsketch(); // 言葉が無かった
  if (!ui.on) return;
  if (document.querySelector(".ask:not(.held)")) state("ask", "許可の確認を待っています");
  else if (ui.nodes.length) state("speak", "話しています");
  else if (ui.busy) state("think", "考えています");
  else if (ui.look) state("mute", "見ているだけ");
  else if (ui.choosing) state("ask", "話す相手を選んでください");
  else if (ui.muted) state("mute", "マイクはオフ");
  else state("listen", "聞いています");
}
/** 物音だけで言葉が無かったときは、サーバーから何も来ないので時間で戻す */
export function hearing(t, words) {
  state("hear", t);
  sketch(words);
  clearTimeout(ui.idle);
  if (!ui.talking) ui.idle = setTimeout(rest, 8000);
}
/** 会話の表示を空にする。別の相手の会話を出す前に使う */
export function clear() {
  unsketch();
  spans.clear();
  hush();
  ui.cutoff = ui.reply = ui.shown = null;
  $("list").replaceChildren();
  far();
}
/** 貼った画像・文章。次に渡す言葉に付くまで、下の欄に小さく出す */
export function pasted({ id, text, name }) {
  if (name) {
    const e = make("span", "clip file");
    e.textContent = name;
    e.title = name;
    return e;
  }
  if (text != null) {
    const e = make("span", "clip");
    e.textContent = text;
    e.title = text;
    return e;
  }
  const i = document.createElement("img");
  i.src = "/api/image?id=" + id;
  i.alt = "貼った画像";
  i.onload = follow;
  return i;
}
