// 許可の確認
import { $ } from "./dom.js";
import { add, follow, put, rest } from "./log.js";
import { post } from "./net.js";
import { ui } from "./state.js";

const cardOf = (id) => $("list").querySelector(`[data-id="${id}"]`);
/** 答えた確認は、その場所で 1 行にする */
export function settle(id, text) {
  const c = cardOf(id);
  if (!c) return add("note", text);
  const p = document.createElement("p");
  p.className = "m note";
  p.textContent = text + " " + c.dataset.what;
  c.replaceWith(p);
  follow();
}
/** 許可の確認。会話の中に置き、保留になっても同じ場所で後から答えられる */
export function ask(m) {
  const c = document.createElement("div"),
    b = document.createElement("b"),
    pre = document.createElement("pre"),
    row = document.createElement("div");
  c.className = "ask" + (m.held ? " held" : "");
  c.dataset.id = m.id;
  c.dataset.what = m.tool + ": " + m.text.replace(/\s+/g, " ").slice(0, 60);
  b.textContent = (m.held ? "保留中: " : "許可しますか？ ") + m.tool;
  pre.textContent = m.text;
  pre.tabIndex = 0;
  const buttons = [
    ["断る", 0],
    ["許可", 1],
  ].map(([t, allow]) => {
    const x = document.createElement("button");
    x.textContent = t;
    x.disabled = true;
    x.onclick = async () => {
      for (const y of buttons) y.disabled = true;
      const r = await post(`/api/answer?id=${m.id}&allow=${allow}`);
      if (r?.ok) return;
      if (r) {
        settle(m.id, "（もう終わった確認）");
        rest();
      } else for (const y of buttons) y.disabled = false;
    };
    setTimeout(() => {
      x.disabled = false;
    }, 700); // 出た瞬間の押し間違いを防ぐ
    return x;
  });
  row.append(...buttons);
  c.append(b, pre, row);
  const old = cardOf(m.id);
  if (old) old.replaceWith(c);
  else {
    ui.reply = ui.shown = null;
    put(c);
  }
  follow();
}
