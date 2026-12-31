// undefined
import { $ } from "./dom.js";
import { add, clear, pasted, put, sentence, show, thought } from "./log.js";
import { ui } from "./state.js";

/** 会話を出し直す。前のほうを読んでいるときは、その場所を動かさない */
export function relay(past) {
  const log = $("log"),
    top = log.scrollTop,
    below = log.scrollHeight - top - log.clientHeight > 80;
  clear();
  ui.client = past.client;
  lay(past.items);
  if (below) log.scrollTop = top;
}
/** 前の会話を並べる。もう何か話していたら出さない */
let loading = false;
export async function loadPast() {
  const empty = () => !$("list").querySelector(".me,.ai");
  if (loading || !empty()) return;
  loading = true;
  const past = await fetch("/api/history?client=" + (ui.client ?? ""))
    .then((r) => r.json())
    .catch(() => null);
  loading = false;
  if (!past || !empty() || (ui.client !== undefined && ui.client !== past.client)) return; // 読んでいる間に切り替わった
  ui.client = past.client;
  lay(past.items);
}
export function lay(items) {
  if (!items.length) return;
  for (const x of items) {
    ui.reply = ui.shown = null;
    if (x.note) add("note", x.note);
    else if (x.think) thought(x.think, x.id);
    else if (x.ai)
      for (const y of x.ai) {
        if (typeof y === "string") sentence(y);
        else show(y.show, y.code, y.main);
      }
    else {
      const p = add(x.pasted ? "me pasted" : "me", x.me);
      for (const y of x.pastes) put(pasted(y), p);
    }
  }
  add("note", "ここまでが前の会話");
  $("log").scrollTop = $("log").scrollHeight;
}
