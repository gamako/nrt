// 話す相手の一覧
import { $, make } from "./dom.js";
import { add, clear, rest } from "./log.js";
import { post } from "./net.js";
import { loadPast, relay } from "./past.js";
import { peers } from "./settings.js";
import { ui } from "./state.js";

/** 道具の印。画像が無ければ頭文字にする。Herdr Core は Herdr と同じ絵なので、「C」を重ねて見分ける */
function mark(i, tool) {
  const letter = { Herdr: "H", "Herdr Core": "HC", Rex: "R", tmux: "T" }[tool] ?? "·",
    src = { Herdr: "/icon/herdr", "Herdr Core": "/icon/herdr", Rex: "/icon/rex" }[tool];
  if (!src || missing.has(src)) {
    i.textContent = letter;
    return;
  }
  const img = make("img");
  img.src = src;
  img.alt = "";
  img.onerror = () => {
    missing.add(src);
    i.className = "";
    i.textContent = letter;
  };
  i.className = "pic";
  i.append(img);
  if (tool === "Herdr Core") {
    const c = make("b");
    c.textContent = "C";
    i.append(c);
  }
}
const missing = new Set();
let presses = 0; // 一覧を押した回数。後から押したものがあれば、前の結果は使わない
/** 一覧を出す。1 つだけで、それを選んでいるなら出さない */
export function who(items, hosts = [], only = false, off = []) {
  peers(items, off);
  const now = items.find((x) => x.current);
  ui.look = only && !!now;
  $("write").hidden = ui.look;
  $("look").hidden = !ui.look;
  $("look").querySelector("span").textContent = now?.elsewhere ? "ほかの画面で使っています" : "見ているだけです";
  $("look").querySelector("button").onclick = async () => {
    const r = await post("/api/select?take=1&client=" + now.client);
    if (r && !r.ok) add("bad", "移せませんでした。もう一度押してください。");
    if (!ui.on) peek();
  };
  ui.choosing = !items.some((x) => x.current);
  $("who").hidden = items.length === 1 && !ui.choosing && !hosts.length;
  if (!items.length && !hosts.length)
    return $("who").replaceChildren(
      off.some((x) => !x.gone)
        ? "一覧に出す Claude がありません。設定の「Claude の一覧」で選べます"
        : "つながっている claude がありません。Herdr・Rex・tmux の中で claude を起動してください",
    );
  // 端末の道具ごとにまとめ、頭文字の印を 1 つだけ付ける
  const byTool = (items) =>
    Object.entries(Object.groupBy(items, (x) => x.tool)).map(([tool, list]) => {
      const g = make("span", "group"),
        i = make("i");
      mark(i, tool);
      i.title = tool;
      i.dataset.tool = tool;
      i.setAttribute("role", "img");
      i.setAttribute("aria-label", tool);
      g.setAttribute("role", "group");
      g.setAttribute("aria-label", tool);
      g.append(
        i,
        ...list.map((x) => {
          const b = make("button", x.ask ? "ask-me" : ""),
            mark = x.ask ? "許可待ち" : x.unread ? "返事あり" : x.working ? "作業中" : "";
          b.textContent = x.name;
          b.title = x.title + (x.elsewhere ? "\nほかの画面で使っています" : "");
          // 様子は、幅が変わって行が折り返さないように、角に重ねた印で出す
          if (mark) {
            const m = make("span", "badge");
            m.dataset.is = x.ask ? "ask" : x.unread ? "new" : "work";
            m.title = mark;
            m.setAttribute("role", "img");
            m.setAttribute("aria-label", mark);
            m.style.animationDelay = -(performance.now() % 1000) + "ms";
            b.append(m);
          } // 一覧を作り直しても、回る印が止まって見えないように
          if (x.elsewhere) b.classList.add("lent");
          b.setAttribute("aria-pressed", x.current);
          b.onclick = async () => {
            if (ui.on && x.client !== ui.client) {
              ui.ear?.postMessage({ split: true });
              ui.aim = x.client;
            } else ui.aim = null;
            const n = ++presses;
            const r = await post("/api/select?client=" + x.client);
            if (n !== presses) return;
            if (!r?.ok) ui.aim = null;
            if (r?.status === 409) return add("bad", "選べませんでした。もう一度押してください。");
            if (r && !r.ok) return add("bad", "この相手は、もう終わっています。");
            if (r && !ui.on) {
              clear();
              ui.client = undefined;
              await loadPast();
              peek();
            }
          };
          return b;
        }),
      );
      return g;
    });
  // ほかの機械の中継が使っているときは、譲ってもらうボタンを出す
  const take = (path) => {
    const b = make("button");
    b.textContent = "こちらで使う";
    b.onclick = async () => {
      b.disabled = true;
      await post(path);
      if (!ui.on) peek();
    };
    return b;
  };
  // 別の機械は、名前を付けて後ろに並べる
  $("who").replaceChildren(
    ...byTool(items.filter((x) => !x.host)),
    ...hosts.map((h) => {
      const box = make("span", "host" + (h.up ? "" : " down")),
        name = make("b");
      name.textContent = h.name;
      box.append(name);
      box.setAttribute("role", "group");
      box.setAttribute("aria-label", h.name);
      const mine = items.filter((x) => x.host === h.name);
      if (mine.length) box.append(...byTool(mine));
      else {
        const t = make("small");
        t.textContent = h.up ? "claude なし" : h.busy ? "ほかの機械で使っています" : "つながっていません";
        box.title = h.why;
        box.append(t);
        if (h.busy) box.append(take("/api/take?host=" + encodeURIComponent(h.name)));
      }
      return box;
    }),
  );
  ui.busy = items.find((x) => x.current)?.working ?? false;
  if (document.body.dataset.state !== "hear") rest();
}
/** ほかの画面で使っている間も、一覧と返事を見られるようにする。この画面で使っている間は、サーバーから届く */
export async function peek() {
  if (ui.on || document.hidden) return;
  const all = await fetch("/api/list")
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (!all || ui.on) return;
  const { items, hosts } = all;
  who(items, hosts, all.look, all.off);
  const now = items.find((x) => x.current);
  if (!now) return;
  const fresh = ui.said && (ui.said.client !== now.client || ui.said.n !== now.said);
  ui.said = { client: now.client, n: now.said };
  if (!fresh) return;
  const past = await fetch("/api/history?client=" + now.client)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (past && !ui.on && past.client === now.client) relay(past);
}
