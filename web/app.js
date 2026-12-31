// 組み立て。サーバーとつなぎ、届いた知らせを画面に出す
import { ask, settle } from "./ask.js";
import { showQuiet, tellQuiet } from "./buttons.js";
import { $ } from "./dom.js";
import {
  add,
  clear,
  far,
  follow,
  hearing,
  pasted,
  put,
  rest,
  sentence,
  show,
  state,
  thought,
  unsketch,
} from "./log.js";
import { awake, closeMic, recallMic, showHint, showMute, tellWatch } from "./mic-input.js";
import { post } from "./net.js";
import { lay, loadPast, relay } from "./past.js";
import { cut, hush, play, playing, spans } from "./play.js";
import { tray, unqueue, waitTurn } from "./send.js";
import { setVoice, showSpend, tellCareful } from "./settings.js";
import { ui } from "./state.js";
import { sounding } from "./tell.js";
import { peek, who } from "./who.js";

let live; // サーバーからの知らせ
setInterval(peek, 2000);
peek();
const got = {
  list: (m) => who(m.items, m.hosts, m.look, m.off),
  away: () => {
    unqueue();
    unsketch();
    cut([...spans.values()]);
    hush();
    for (const c of document.querySelectorAll(".ask")) c.remove();
  },
  switch: (m) => {
    clear();
    ui.client = m.client;
    ui.aim = null;
    lay(m.items);
    rest();
  },
  gone: (m) => {
    ui.client = ui.aim = null; // 同じ番号が別の claude に使われても、そこには届けない
    unqueue();
    unsketch();
    cut([...spans.values()]);
    hush();
    for (const c of document.querySelectorAll(".ask")) c.remove();
    add(
      "note",
      m.off
        ? "この相手は、一覧から外してあります"
        : m.cut
          ? "機械との接続が切れました。つながり次第、この相手に戻ります"
          : "この Claude Code は終わりました",
    );
  },
  nobody: () => {
    state("bad", ui.look ? "「こちらで使う」を押すと話せます" : "上の一覧で、話す相手を選んでください");
    clearTimeout(ui.idle);
    ui.idle = setTimeout(rest, 4000);
  },
  // つなぎ直したら、サーバーがまだ覚えている確認だけを残す
  ready: (m) => {
    ui.keyed = m.key !== false;
    if (m.version) $("version").textContent = "nrt " + m.version;
    if (ui.client !== undefined && ui.client !== m.client) clear();
    ui.client = m.client;
    unsketch();
    if (m.items) relay(m);
    else cut([...spans.values()]);
    const old = [...document.querySelectorAll(".ask")];
    setTimeout(() => {
      for (const c of old) c.remove();
      far();
      rest();
    }, 1000);
    tellQuiet();
    tellCareful();
    tellWatch();
    setVoice();
    loadPast();
    rest();
  },
  cancelled: () => {
    ui.dropped ||= ui.talking;
    unsketch();
    add("note", "（取り消しました）");
    rest();
  },
  noise: () => {
    if (ui.talking || !ui.unsure) return;
    ui.unsure = false;
    if (!ui.quiet) ui.cutoff?.resume(true);
    rest();
  },
  heard: (m) => hearing("聞き取り中", m.text),
  waiting: (m) => {
    hearing("続きを待っています", m.text);
    clearTimeout(ui.idle);
  },
  other: (m) => {
    ui.busy = true;
    add(m.note ? "note" : m.pasted ? "me pasted" : "me", m.text);
    rest();
  }, // 端末やほかの画面で入力した言葉。話している途中の文字は消さない
  sent: (m) => {
    unsketch();
    const note = /^（.*）$/.test(m.text);
    ui.busy = m.text !== "（止めました）";
    const p = add(note ? "note" : "me", m.text);
    for (const x of m.pastes ?? []) put(pasted(x), p);
    if (m.queued && !note) waitTurn(p);
    rest();
  },
  spend: showSpend,
  line: (m) => {
    $("line").textContent = m.text;
    follow();
  },
  session: loadPast,
  pastes: (m) => tray(m.items),
  now: () => {
    unsketch();
    unqueue();
    rest();
  },
  ignored: (m) => {
    unsketch();
    const p = add("note", m.id ? "" : "渡さなかった言葉: " + m.text);
    if (m.id) {
      const b = document.createElement("button");
      b.className = "m note pass";
      b.textContent = "渡さなかった言葉: " + m.text + "（押すと渡す）";
      b.onclick = async () => {
        b.disabled = true;
        const r = await post("/api/pass?id=" + m.id);
        if (r?.ok) b.textContent = "後から渡した言葉: " + m.text;
        else if (r) add("bad", "もう渡せません。もう一度話してください。");
        else b.disabled = false;
      };
      put(b, p);
    }
    rest();
  },
  ask: (m) => {
    ask(m);
    if (document.body.dataset.state !== "hear") rest();
  },
  answered: (m) => {
    unsketch();
    ui.busy = m.busy || ui.busy;
    settle(m.id, m.text);
    rest();
  },
  message: () => {
    ui.reply = ui.shown = null;
  },
  text: (m) => {
    const s = sentence(m.text);
    s.num = m.id;
    spans.set(m.id, s);
  },
  cut: (m) => cut(m.ids.map((id) => spans.get(id)).filter(Boolean)),
  hush: () => {
    ui.unsure = false;
    ui.cutoff = null;
    hush();
  },
  listeners: (m) => {
    if (!m.on || m.turn !== ui.turn) sounding.clear();
    ui.listeners = m.on;
    ui.turn = m.turn;
  },
  hushed: () => {
    ui.hushing = false;
  },
  show: (m) => show(m.text, m.code, m.main),
  think: (m) => thought(m.text, m.id),
  say: (m) => {
    if (ui.quiet && !spans.has(m.id)) return; // 止める前に作っていた声
    const s = spans.get(m.id) ?? sentence(m.text);
    s.num = m.id;
    spans.delete(m.id);
    if (ui.talking || ui.hushing) cut([s]);
    else play(m.id, s, m.speed && m); // 話し始めと行き違いで届いた声は鳴らさない
  },
  done: () => {
    unqueue();
    ui.busy = false;
    playing();
  },
  error: (m) => {
    add("bad", m.text);
    rest();
  },
  taken: () => stop(),
};
loadPast();
const buttons = (use) => {
  $("mute").hidden = $("quiet").hidden = $("file").hidden = !use;
  $("go").hidden = use;
  showMute();
  showQuiet();
};
/** サーバーにつなぐ。使える画面は 1 つだけで、後から開いたほうが使う */
function start() {
  ui.on = true;
  buttons(true);
  state("think", "つないでいます");
  recallMic().then(() => showHint(ui.muted));
  live = new EventSource("/api/live");
  live.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (["heard", "sent", "ignored", "error", "nobody", "switch", "gone", "ready"].includes(m.type)) ui.unsure = false;
    got[m.type]?.(m);
  };
  live.onerror = () =>
    state(
      "bad",
      live?.readyState === 2
        ? "つながりません。画面を開き直してください"
        : "つなぎ直しています（nrt のサーバーが止まっているかもしれません）",
    );
}
/** ほかの画面が使い始めた */
function stop() {
  ui.on = ui.busy = ui.choosing = false;
  ui.muted = true;
  ui.aim = null;
  live?.close();
  live = undefined;
  tray([]);
  closeMic();
  awake();
  unsketch();
  cut([...spans.values()]);
  for (const c of document.querySelectorAll(".ask")) c.remove();
  hush();
  buttons(false);
  state("off", "ほかの画面で使っています");
  ui.said = null;
  peek();
}
$("go").onclick = start;
start();
