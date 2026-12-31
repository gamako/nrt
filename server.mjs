// 声と Claude Code の間に立つ。ブラウザ ⇄ ここ ⇄ 端末の道具（入力）・フック（返事）
import { execFile } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { history, Reader, isNow, isStop, operation, shown, typed, unspoken, voiceTag, unwrap } from "./text.mjs";
import { Ordered, Sessions, note } from "./sessions.mjs";
import { Hosts } from "./remote.mjs";
import { Far, sweep } from "./far.mjs";
import { Gateway } from "./gateway.mjs";
import { Pastes } from "./pastes.mjs";
import { Keys, open } from "./http.mjs";
import { Listen } from "./listen.mjs";
import { Speech } from "./speech.mjs";
import { Talk, Voicevox } from "./talk.mjs";
import { holder, lines, send } from "./wire.mjs";
import { MacEar, canHear } from "./hear.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const { version } = JSON.parse(readFileSync(here + "package.json", "utf8"));
const port = Number(process.env.NRT_PORT || 8790),
  stateDir = process.env.NRT_STATE || homedir() + "/.local/state/nrt";
/** 外の API の鍵。無ければ ""（そのときは、聞き取りも判定も、この Mac の中だけでする） */
const apiKey = () => {
  try {
    return readFileSync(process.env.NRT_KEY_FILE || homedir() + "/.config/nrt/vercel-key", "utf8").trim();
  } catch {
    return "";
  }
};
const speed = Number(process.env.NRT_SPEED || 1.3);
const voicevox = new Voicevox({
  url: process.env.NRT_VOICEVOX_URL || "http://127.0.0.1:50021",
  speaker: process.env.NRT_SPEAKER || "3",
  speed,
});
const dailyUsd = Number(process.env.NRT_DAILY_USD || 1);
const keys = new Keys({ web: process.env.NRT_WEB_KEY ?? "", port, stateDir });
const log = (...x) => console.log(new Date().toISOString(), ...x);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- 声を文字にし、言い終わりを決める
const gateway = new Gateway({ key: apiKey, file: stateDir + "/spend.jsonl", dailyUsd, changed: () => tellSpend() });
const tellSpend = () => {
  const { session, today } = gateway.spend(current?.session);
  tell({ type: "spend", session, today });
};
const macEar = new MacEar(stateDir, log);

// ---- 端末（最後につないだ 1 台だけ）
let device = null;
let turn = 0; // 画面がつながるたびに変わる番号。前の画面から遅れて届いた、読み上げの知らせを捨てるため
const speech = new Speech(() => {
    if (!speech.on) turn++;
    tellListeners();
  }),
  tellListeners = () => tell({ type: "listeners", on: speech.on, turn }); // 読み上げの出来事を聞いている、ほかのアプリ
const tell = (m) => device?.write(`data: ${JSON.stringify(m)}\n\n`);
setInterval(() => device?.write(": alive\n\n"), 15000);
const fail = (what, e) => {
  log(what, e.message);
  tell({ type: "error", text: `${what}（${e.message}）` });
};

// ---- 話す相手。声は、画面で選んだ 1 つだけに届ける
const plainDir = homedir() + "/.local/state/nrt/plain"; // プラグインのフックは NRT_STATE を知らないので、場所を決めておく
const sessions = new Sessions(stateDir + "/sessions", plainDir, {
    guard: () => {
      if (!owns()) throw new Error("この機械の claude を、別の nrt が使っています");
    },
  }),
  currentFile = stateDir + "/current";
let current = null;
let settled = true,
  settling = 0; // 選んだ相手の会話を読んでいる間は、その相手の分をまだ出さない（読み終わったら、まとめて出す）
const tellTo = (s, m) => {
  if (s === current && settled) tell(m);
}; // 選んでいない相手の分は、画面に出さない
const listing = () => ({ items: sessions.view(current), hosts: hosts.view(), look: looking });
const tellList = () => tell({ type: "list", ...listing() });
/** 選んでいる相手の会話を読んでから、画面に出す */
async function settle(message, read = true) {
  const s = current,
    mine = ++settling;
  settled = false;
  let items;
  const until = Date.now() + 5000; // 読むのが遅くても、許可の確認などを待たせない
  for (let i = 0, n; s && Date.now() < until && read && i < 10 && n !== s.said; i++) {
    // 読んでいる間に発言が終わったら、それも入るように読み直す
    n = s.said;
    items = await Promise.race([
      past(s),
      sleep(until - Date.now()).then(() => items ?? [{ note: "前の会話を読むのに時間がかかっています" }]),
    ]);
    if (mine !== settling) return; // 読んでいる間に、相手か画面が替わった
  }
  settled = true;
  tell({ ...message, items });
  tellCurrent();
}
let lost = null; // 選んでいたのに、機械との接続が切れた相手。つなぎ直したら選び直す
/** 話す相手を選ぶ。1 つの相手と話せる画面は 1 つだけなので、ほかの画面が使っていれば、会話を見るだけにする（looking）。take なら、こちらに移してもらう。選べたら true */
let choosing = null,
  picks = 0; // 使えるかの返事を待っている相手と、選んだ回数
let looking = false; // current を見ているだけで、話せないか。相手が空いても、利用者が選ぶまではこのまま（誰もいない画面で読み上げないため）
const barred = (s) => s.elsewhere || (looking && s === current);
async function choose(s, take) {
  const mine = ++picks;
  choosing = null;
  if (s === current && !looking) return true;
  if (s.elsewhere && !take) {
    select(s, true);
    return true;
  }
  if (s.host) {
    choosing = s;
    let ok = false;
    try {
      ok = await s.claim(take);
    } catch (e) {
      log("claim", e.message);
    }
    if (mine !== picks) {
      if (ok && s !== choosing && (s !== current || looking)) s.leave();
      return s === choosing || s === current;
    } // 待っている間に、選び直した
    choosing = null;
    if (!sessions.has(s) || (!ok && !s.elsewhere)) return false;
  } else if (s.guest) {
    s.guest = null;
    s.elsewhere = false;
    unask(s);
  }
  select(s, s.elsewhere);
  return true; // elsewhere は、選んだすぐ後に、ほかの画面に取られたとき
}
function remember() {
  try {
    writeFileSync(currentFile, looking ? "" : current.client + (current.host ? "\n" + current.born : ""), {
      mode: 0o600,
    });
  } catch (e) {
    log("current", e.message);
  }
} // 見ているだけのものは覚えない（起動し直したときに、取り返さない）
/** ほかの画面に移った。会話は見られるままにする */
function lose() {
  release(current);
  looking = true;
  talk.clear();
  remember();
  tell({ type: "away" });
  tellList();
  listen.abandon(current);
}
function select(s, look = false) {
  if (s === current && look === looking) return;
  if (s === current && look) return lose();
  const before = current,
    held = !looking;
  looking = look;
  lost = null;
  if (s === before) {
    remember();
    tellOwner(s);
    if (settled) tellCurrent(true);
    return;
  } // 見ていた相手と話せるようになった
  release(before);
  current = s;
  if (held) before?.leave?.();
  tellOwner(before);
  tellOwner(s);
  s.unread = s.missed = false;
  remember();
  talk.clear(); // 前の相手の読み残しは捨てる
  settle({ type: "switch", client: s.client });
}
/** 普段どおり起動したものの許可の確認は、画面で選んでいる間だけ受ける。離れたら、端末の確認画面に任せる */
const release = (s) => {
  if (s?.plain) s.pending?.done("closed");
};
/** 選んでいる相手の、会話の記録にまだ無い分を画面に送る */
function tellCurrent(mid = false) {
  // mid: 書いている途中の分は、もう出してある
  tellList();
  tellSpend();
  tellPastes();
  tellLine();
  if (!current) return;
  if (current.live.length && !mid) {
    tell({ type: "message" });
    show(...current.live);
  }
  if (looking) return;
  for (const a of current.held.values()) card(current, a, true);
  if (current.pending) card(current, current.pending, false);
}
/** 増えた・終わった Claude を一覧に反映する */
function rescan() {
  hosts.sync();
  const { added, removed } = sessions.scan();
  changed(added, removed);
}
/** cut: 終わったのではなく、機械との接続が切れた */
function changed(added, removed, cut = false) {
  if (!added.length && !removed.length) return;
  for (const s of removed) {
    s.pending?.done("closed");
    log("end", s.client, s.cwd);
    if (shared(s)) for (const g of guests) g.removed(s);
  }
  // 話していた相手が終わっても、ほかの相手には切り替えない（言葉が別のところに届くため）
  if (current && !sessions.has(current)) {
    if (cut) lost = { client: current.client, born: current.born, look: looking };
    current = null;
    looking = false;
    settled = true;
    settling++;
    talk.clear();
    tell({ type: "gone", cut });
    tellPastes();
    tellLine();
  }
  for (const s of added) {
    log("start", s.client, s.cwd, s.terminal.name);
    if (shared(s)) for (const g of guests) g.added(s);
  }
  const back = lost && !current && added.find((s) => s.client === lost.client && s.born === lost.born);
  if (back && lost.look) select(back, true);
  else if (back && !choosing) choose(back); // 返事の前にまた切れたら、lost を残して次に選び直す
  // ほかに誰もいないところで始まったものは、選ぶまでもない
  if (!current && added.length === 1 && !added[0].plain && sessions.list.size === 1) select(added[0]);
  tellList();
}
const hosts = new Hosts({
  added: (s) => {
    sessions.list.set(s.client, s);
    changed([s], []);
  },
  removed: (list, cut) => {
    for (const s of list) sessions.list.delete(s.client);
    changed([], list, cut);
  },
  hook: (h, client, onClose) => hook(h, client, onClose),
  owner: (s) => {
    if (s === current && s.elsewhere && !looking) lose();
    else tellList();
  },
  state: () => tellList(),
  log,
});

// ---- 客。別の機械の nrt が、ssh の先の中継を通してつながり、この機械の claude を一緒に使う。
// 出来事は全員に届け、どの画面がどの相手を選んでいるかは、このサーバーだけが決める
const guests = new Set(),
  shared = (s) => s.plain && !s.host;
const tellOwner = (s) => {
  if (s && shared(s)) for (const g of guests) g.owner(s);
};
/** 選んでいる画面が替わったら、答えを待っている許可の確認は端末に戻す。前の画面の答えが、後から届いても使わない */
const unask = (s) => {
  for (const f of s.asked) f();
};
function lend(s, guest) {
  if (s.guest !== guest) unask(s);
  s.guest = guest;
  s.elsewhere = !!guest;
  tellOwner(s);
  if (guest && s === current && !looking) lose();
  else tellList();
}
function welcome(req, socket, head) {
  if (req.url !== "/api/guest" || !keys.fromHook(req)) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  const g = new Far({
    out: (m) => send(socket, m),
    get: (c) => {
      const s = sessions.get(c);
      return s && shared(s) ? s : null;
    },
    guard: () => {
      if (!owns()) throw new Error("この機械の claude を、別の nrt が使っています");
    },
    who: (s) => (s.guest === g ? "me" : s.guest || (s === current && !looking) ? "other" : ""),
    select: (s, take) => {
      if (g.who(s) === "other" && !take) return false;
      lend(s, g);
      return true;
    },
    leave: (s) => {
      if (s.guest === g) lend(s, null);
    },
  });
  const timer = setInterval(() => {
    if (Date.now() - g.beat > 30000) socket.destroy();
  }, 1000);
  socket
    .on("error", () => {})
    .on("end", () => socket.destroy())
    .on("close", () => {
      clearInterval(timer);
      guests.delete(g);
      g.close();
      for (const s of sessions.list.values()) if (s.guest === g) lend(s, null);
      log("guest off");
    });
  socket.setTimeout(0);
  socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: nrt\r\n\r\n");
  if (head.length) socket.unshift(head);
  lines(
    socket,
    (l) => g.take(l),
    () => socket.destroy(),
  );
  sweep();
  rescan();
  guests.add(g);
  log("guest on");
  g.hello();
  for (const s of sessions.list.values()) if (shared(s)) g.added(s);
}
/** 出来事を、この画面と客の両方で扱う。返事は、選んでいるほうのものを先に使う。無ければ、ほかから来たもの（少し前に許可した操作など） */
async function hookAll(h, client, onClose) {
  if (!sessions.get(client)) rescan();
  const s = sessions.get(client);
  if (!s || !shared(s) || !guests.size || h.agent_id) return hook(h, client, onClose);
  const cancels = [],
    stop = () => {
      for (const f of cancels) f();
    };
  onClose(stop);
  // 選んでいない客の返事は、少しだけ待つ（眠っている機械に、普段の claude を待たせないため）
  const permission = h.hook_event_name === "PermissionRequest",
    soon = (p) => Promise.race([p, sleep(2000)]);
  const far = [...guests].map((g) => {
    const p = Promise.resolve(g.hook(s, h, (f) => cancels.push(f)));
    return { mine: s.guest === g, p: permission && s.guest === g ? p : soon(p) };
  });
  const here = hook(h, client, (f) => cancels.push(f));
  here.catch(() => {});
  const owner = far.find((x) => x.mine)?.p;
  if (!permission) return (await owner) ?? here;
  const all = [here, ...far.map((x) => x.p)];
  let back;
  const got = await new Promise((ok) => {
    back = () => ok();
    s.asked.add(back);
    for (const p of all)
      p.then(
        (v) => {
          if (v) ok(v);
        },
        () => {},
      );
    Promise.allSettled(all).then(() => ok());
  });
  s.asked.delete(back);
  stop();
  return got;
}
setInterval(rescan, 2000);

// ---- 読み上げ
const talk = new Talk({
  tell,
  busy: () => listen.talking,
  fail,
  log,
  voicevox,
  speed,
  yomi: process.env.NRT_YOMI || homedir() + "/.config/nrt/yomi.txt",
});
let watching = true; // 画面を見ているか、マイクが入っているか。違えば、許可の確認は端末だけに任せる
let quiet = false; // 読み上げを止めているか。画面のボタンで変わる
const seen = (s, text) => {
  if (text.trim()) s.screen.push({ time: Date.now(), text });
  if (s.screen.length > 300) s.screen.shift();
};
/** 選んでいる相手の文を、読み上げずに画面に出す */
const show = (...items) => {
  for (let x of items) {
    if (typeof x === "string") x = shown(x);
    seen(current, x.show ?? x);
    tell({ type: "show", text: x.show ?? x, code: x.code ?? false, main: x.main ?? typeof x === "string" });
  }
};
/** 文字はすぐ画面に出し、声は後から同じ番号で送る。{ show } は画面にだけ出す。選んでいない相手の分は出さない */
const say = (s, ...items) => {
  if (!device || s !== current || !settled) return;
  for (let x of items) {
    const raw = x;
    if (typeof x === "string") x = shown(x);
    if ((quiet || looking) && typeof x === "string") x = { show: x, code: false, main: true };
    seen(s, x.show ?? x);
    if (typeof x !== "string") {
      tell({ type: "show", text: x.show, code: x.code, main: x.main });
      continue;
    }
    const id = talk.number(raw);
    tell({ type: "text", id, text: x });
    if (s.silent) tell({ type: "cut", ids: [id] });
    else talk.push({ id, text: raw });
  }
};
// ---- 画面に貼った画像と文章。ファイルに置き、次に渡す言葉に場所を付ける
const pastes = new Pastes(process.env.NRT_PASTES || homedir() + "/.cache/nrt/pastes", log);
const tellLine = () => tell({ type: "line", text: current?.line ?? "" }); // ステータスライン（nrt line が送る）
const tellPastes = () => tell({ type: "pastes", items: pastes.listed(current?.attached ?? []) });
async function attach(s, bytes, isText, name) {
  if (!bytes.length) return false;
  const id = await pastes.add(bytes, isText, name, s.host && ((file, bytes) => s.paste(file, bytes)));
  s.attached.push(id);
  tellPastes();
  return true;
}

// ---- 聞き取り → 言い終わりの判定 → 入力
const listen = new Listen({
  gateway,
  macEar,
  talk,
  tell,
  tellTo,
  say,
  submit,
  ignore,
  isCurrent: (s) => s === current,
  fail,
  log,
});
/** 渡さなかった言葉。画面で押されたら渡す */
const ignored = new Map();
let ignoredId = Date.now();
function ignore(s, text, spoken) {
  ignored.set(++ignoredId, { s, text, spoken });
  if (ignored.size > 50) ignored.delete(ignored.keys().next().value);
  tellTo(s, { type: "ignored", id: ignoredId, text });
}
/** spoken が無いのは、画面で打ったもの。目印を付けず、端末で打ったのと同じ扱いにする。渡せたら true */
async function submit(s, text, spoken) {
  const { terminal } = s;
  try {
    if (!sessions.has(s)) throw new Error("相手の Claude Code が終わっています");
    free(s);
    if (spoken && isStop(text)) {
      if (s === current) talk.drop();
      await terminal.keys(() => free(s), "esc");
      tellTo(s, { type: "sent", text: "（止めました）" });
      return;
    }
    if (spoken && isNow(text)) {
      await now(s);
      return;
    }
    const t = spoken ? typed(text) : text.replace(/[\p{Cc}\s]+/gu, " ").trim();
    if (!t && (spoken || !s.attached.length)) return; // 添付だけなら、「送る」で送れる
    // 確認中に別の話を始めたら、確認は保留にして話を先に渡す
    s.pending?.done("hold");
    const queued = await terminal.working();
    const pasted = s.attached;
    s.attached = [];
    let ok = false;
    try {
      ok = await enter(
        s,
        [
          ...(spoken ? [voiceTag(spoken, s.screen, quiet)] : []),
          ...(t ? [t] : []),
          ...pasted.map((id) => pastes.tag(id)),
        ].join(" "),
      );
    } finally {
      // 目印は、端末で打ったものと見分けるため
      if (!ok) s.attached = [...pasted, ...s.attached];
      if (pasted.length) tellPastes();
    }
    if (ok) tellTo(s, { type: "sent", text: t, queued, pastes: pastes.listed(pasted) });
    return ok;
  } catch (e) {
    fail("入力できませんでした", e);
  }
}
const free = (s) => {
  if (barred(s)) throw new Error("ほかの画面で使っています");
};
/** 作業中に渡した言葉はキューで待つ。それをすぐ渡すキー（chat:sendNow）を押す。
    コマンドの実行中なら裏に回して続き、文を書いている途中なら中断する */
async function now(s) {
  free(s);
  if (await s.terminal.working()) await s.terminal.keys(() => free(s), "ctrl+x", "ctrl+s");
  tellTo(s, { type: "now" });
}
const flat = (s) => s.replace(/[\p{Cc}\s]+/gu, " ").trim();
/** 届いた言葉から、この画面で入力した行（もう出してある）を除いたもの。待っていたものが、行を分けてまとめて届くこともある */
function elsewhereTyped(s, prompt) {
  const lines = unwrap(prompt).split("\n"),
    rest = lines.filter((x) => {
      const i = s.sent.indexOf(flat(x));
      if (i >= 0) s.sent.splice(i, 1);
      return i < 0;
    });
  return rest.length === lines.length ? prompt : rest.join("\n").trim();
}
/** 端末に入力する。確認画面が閉じるまで少し待つ。閉じなければ false */
async function enter(s, text, still = () => true) {
  for (let i = 0; ; i++) {
    if (!still()) return false;
    free(s);
    const key = flat(text);
    s.sent.push(key);
    if (s.sent.length > 20) s.sent.shift(); // 入力が終わる前に、届いた知らせが来ることもある
    try {
      await s.terminal.prompt(text, () => free(s));
      return true;
    } catch (e) {
      s.sent = s.sent.filter((x) => x !== key);
      if (!e.message.includes("agent_blocked")) throw e;
      if (i >= 10) {
        if (s === current) say(s, "端末で確認待ちです。先にそちらで答えてください。");
        else fail("渡せませんでした", new Error("前の相手が、端末で確認待ちです"));
        return false;
      }
      await sleep(300);
    }
  }
}

// ---- フック
/** 端末で答えても、フックの接続は切れない（2.1.353 で確認）。確認画面が消えたことを、端末の様子で知る */
async function watchTerminal(s, ok) {
  const mine = s.pending;
  let shown = false;
  while (s.pending === mine) {
    await sleep(500);
    const blocked = await s.terminal.blocked().catch(() => shown);
    if (shown && !blocked) return ok("closed");
    shown ||= blocked;
  }
}
let askId = Date.now();
const HOLD =
  "利用者はまだ答えていない（保留）。断られたのではない。この操作を別の方法で行わないこと。ほかに進められることがあれば進め、無ければ終わる。後で「[画面]」の付いた許可が届いたら、まったく同じ内容でもう一度実行する。";
const card = (s, a, isHeld) => tellTo(s, { type: "ask", id: a.id, tool: a.tool, text: a.text, held: isHeld });
/** 画面のボタン。待っている確認にも、保留にしたものにも使う */
async function press(id, allow) {
  const s = sessions.asking(id);
  if (!s || barred(s)) return false;
  if (s.pending?.id === id) {
    s.pending.done(allow ? "allow" : "deny");
    return true;
  }
  const a = s.held.get(id);
  s.held.delete(id);
  const before = s.session,
    same = () => s.session === before; // 待っている間に会話が変わったら、許可もカードも戻さない
  if (allow) {
    s.approved.set(a.key, Date.now() + 600e3);
    const ok = await enter(
      s,
      `[画面] 保留にしていた操作を許可した。同じ内容でもう一度実行して。${a.tool}: ${typed(a.text).slice(0, 300)}`,
      same,
    ).catch((e) => {
      fail("入力できませんでした", e);
      return false;
    });
    if (!ok) {
      s.approved.delete(a.key);
      if (same()) {
        s.held.set(id, a);
        if (!barred(s)) card(s, a, true);
      }
      return true;
    }
  }
  tellList();
  tellTo(s, { type: "answered", id, text: allow ? "（保留の操作を許可）" : "（保留の操作をやめた）", busy: allow });
  return true;
}
/** 会話が変わったら（/clear など）、前の会話の許可は使えなくする */
function forget(s) {
  s.pending?.done("closed");
  s.approved.clear();
  for (const id of s.held.keys()) tellTo(s, { type: "answered", id, text: "（会話が変わったので取り消し）" });
  s.held.clear();
  tellList();
}
/** 普段どおり起動したものに、声で話すときの説明書を渡す。最初の声のときと、会話が要約された後に渡す */
function brief(s, h) {
  const voice =
    h.hook_event_name === "UserPromptSubmit"
      ? /^\[(声|画面)[ \]]/.test(h.prompt ?? "") && s.briefed !== h.session_id
      : h.source === "compact" && s.briefed === h.session_id;
  if (!voice) return;
  s.briefed = h.session_id;
  const additionalContext =
    readFileSync(here + "voice-prompt.md", "utf8").trim() +
    "\n- 質問は文章で書く。AskUserQuestion は、声の画面に出ないので使わない。" +
    (s.host
      ? "\n- 読みの辞書は利用者の手元の機械にあり、ここからは書けない。頼まれたら、手元の Claude に頼むよう伝える。"
      : "");
  return { hookSpecificOutput: { hookEventName: h.hook_event_name, additionalContext } };
}
/** フックへの返事（JSON にするもの）を返す。無ければ undefined。onClose は、相手が待つのをやめたときに呼ばれる関数を受け取る */
async function hook(h, client, onClose) {
  if (!sessions.get(client)) rescan();
  const s = sessions.get(client);
  if (!s) return;
  if (h.agent_id) return; // サブエージェントの分は扱わない
  if (h.hook_event_name === "StatusLine") {
    s.line = String(h.line ?? "")
      .trimEnd()
      .slice(0, 1000);
    if (s === current) tellLine();
    return;
  }
  note(s, h);
  if (
    h.hook_event_name === "UserPromptSubmit" ||
    h.hook_event_name === "Stop" ||
    (h.hook_event_name === "MessageDisplay" && h.final)
  ) {
    s.said++;
    if (!device) s.missed = true;
  }
  if (h.session_id && h.session_id !== s.session) {
    if (s.session) forget(s);
    s.session = h.session_id;
    if (s === current) {
      tellSpend();
      tell({ type: "session" });
    }
  }
  // 端末やほかの画面で入力した言葉も出す。この画面から渡したものは、渡したときに出してある
  if (h.hook_event_name === "UserPromptSubmit")
    for (const x of history(JSON.stringify({ type: "user", message: { content: elsewhereTyped(s, h.prompt ?? "") } })))
      tellTo(s, { type: "other", text: x.note ?? (x.me || "（添付）"), note: !!x.note, pasted: x.pasted });
  if (s.plain && ["SessionStart", "UserPromptSubmit"].includes(h.hook_event_name)) {
    if (h.hook_event_name === "UserPromptSubmit") tellList();
    return brief(s, h);
  }
  if (h.hook_event_name === "SessionStart")
    return ["startup", "resume"].includes(h.source) ? { systemMessage: "nrt の画面: " + keys.pageUrl() } : undefined;
  if (h.hook_event_name === "UserPromptSubmit") return tellList();
  if (["Stop", "StopFailure", "Interrupt"].includes(h.hook_event_name)) {
    s.live = [];
    s.unread = s !== current;
    tellList();
  }
  if (h.hook_event_name === "MessageDisplay") {
    if (!s.readers.has(h.message_id)) {
      // 発言ごとに吹き出しを分ける
      const reader = new Reader();
      s.live = [];
      tellTo(s, { type: "message" });
      s.readers.set(
        h.message_id,
        new Ordered((x) => {
          const items = reader.push(x.delta ?? "", x.final, quiet || (looking && s === current));
          s.live.push(...items);
          s.silent = s.hushed.has(x.message_id);
          say(s, ...items);
          s.silent = false;
          if (x.final) s.hushed.delete(x.message_id);
          if (x.final) {
            s.readers.delete(x.message_id);
            s.live = [];
          } // 終わった発言は、会話の記録から読める
        }),
      );
    }
    s.readers.get(h.message_id).push(h.index, h);
    return;
  }
  if (h.hook_event_name === "Stop") {
    s.pending?.done("closed");
    s.lastReply = h.last_assistant_message ?? "";
    if (!quiet && !(looking && s === current) && unspoken(s.lastReply)) say(s, "返事があります。");
    tellTo(s, { type: "done" });
    return;
  }
  if (h.hook_event_name === "Notification") {
    if (h.notification_type === "permission_prompt" && !s.pending) say(s, "端末で確認待ちです。");
    return;
  }
  if (h.hook_event_name !== "PermissionRequest") return;
  const reply = (decision) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
  const { text, key } = operation(h.tool_name, h.tool_input, h.cwd);
  const until = s.approved.get(key);
  s.approved.delete(key);
  log("permission", h.permission_mode, h.tool_name, until > Date.now() ? "approved" : "ask");
  if (until > Date.now()) return reply({ behavior: "allow" });
  if (
    s.plain &&
    h.tool_name === "Read" &&
    dirname(h.tool_input?.file_path ?? "") === (s.host ? s.pasteDir : pastes.dir)
  )
    return reply({ behavior: "allow" }); // 画面に貼ったもの
  if (!device || !watching || s.pending || (s.plain && (s !== current || looking))) return; // 端末の確認画面に任せる
  const a = { id: ++askId, tool: h.tool_name, text, key };
  const got = await new Promise((ok) => {
    s.pending = { ...a, done: ok };
    card(s, a, false);
    tellList();
    say(s, "許可の確認です。画面を見てください。");
    onClose(() => ok("closed"));
    watchTerminal(s, ok);
    setTimeout(() => ok("hold"), 60000);
  });
  s.pending = null;
  log("permission answer", got);
  if (got === "hold") {
    s.held.set(a.id, a);
    card(s, a, true);
    tellList();
    return reply({ behavior: "deny", message: HOLD });
  }
  tellList();
  tellTo(s, {
    type: "answered",
    id: a.id,
    text: { allow: "（許可）", deny: "（許可しない）", closed: "（端末で答えた）" }[got],
    busy: true,
  });
  if (got === "closed") return; // 端末で答えても、フックは返事を待っている
  return reply(got === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "利用者が断った" });
}

// ---- 前の会話。Claude Code の記録から読む
async function past(s) {
  let items;
  try {
    items = await s.past();
  } catch (e) {
    log("past", e.message);
    items = [{ note: "前の会話を読めませんでした" }];
  }
  return items.map(({ files, ...x }) =>
    files
      ? {
          ...x,
          pastes: pastes.listed(files.map((f) => pastes.known(f, s.host ? s.pasteDir : pastes.dir)).filter(Boolean)),
        }
      : x,
  );
}

/** Rex の印は、この機械に入っているアプリから取り出す（配布できないので、写しは持たない）。Mac 以外や、見つからないときは null */
let rexIcon;
async function rexImage() {
  const app = [...sessions.list.values()].find((s) => s.env?.REX_APP)?.env.REX_APP;
  if (rexIcon || !app) return rexIcon ?? null;
  const run = (...a) =>
    new Promise((ok, no) => execFile(...a, { timeout: 5000 }, (e, out) => (e ? no(e) : ok(out.trim()))));
  const out = stateDir + "/rex-icon.png";
  try {
    const name = await run("/usr/bin/plutil", ["-extract", "CFBundleIconFile", "raw", app + "/Contents/Info.plist"]);
    await run("/usr/bin/sips", [
      "-s",
      "format",
      "png",
      "-Z",
      "64",
      `${app}/Contents/Resources/${name.replace(/(\.icns)?$/, ".icns")}`,
      "--out",
      out,
    ]);
    return (rexIcon = readFileSync(out));
  } catch (e) {
    log("rex icon", e.message);
    return null;
  }
}

// ---- フックの送り先
const socketFile = stateDir + "/server.sock",
  serverFile = plainDir + "/server",
  pointer = `url = "http://localhost/hook"\nunix-socket = "${socketFile}"\nheader = "x-nrt: ${keys.web}"\n`;
/** フックの送り先が、まだ自分か。ファイルが無いときは、取られてはいない */
const owns = () => {
  try {
    return readFileSync(serverFile, "utf8") === pointer;
  } catch {
    return true;
  }
};
/** フックの送り先を自分にする。別の機械の中継が使っていたら、それを見て終わり、次は客としてつながってくる */
const own = () => {
  writeFileSync(serverFile, pointer, { mode: 0o600 });
  rescan();
};
/** 送り先が消えたり、ほぼ同時に始まった中継に書き換えられたりしたら、自分に戻す。別のサーバーなら、取り合わない */
async function watchOwner() {
  if (owns() && existsSync(serverFile)) return;
  const other = await holder(serverFile);
  if (!other || other.relay) own();
}
function quit() {
  hosts.close();
  close();
  try {
    if (readFileSync(serverFile, "utf8") === pointer) rmSync(serverFile);
  } catch {
    /* もう無い */
  }
  process.exit(0);
}
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, quit);
// ---- 受け口。c は 1 つの頼み（http.mjs の Call）。番号を返せば、それだけを返事にする
/** 画面の操作は、そのとき画面に出ていた相手（client）に対するもの。後から届いても、今選んでいる相手には向けない */
const aimed = (c) => sessions.get(c.text("client"));
/** フックと nrt コマンドから */
const hookRoutes = {
  "/hook": {
    get: false,
    run: async (c) => {
      const h = await c.read(32e6);
      const client = c.req.headers["x-nrt-client"] ?? "p" + c.req.headers["x-nrt-pid"];
      if (client.includes(":")) return 200; // 「:」が付くのは、別の機械の相手
      const r = await hookAll(h, client, (f) => c.res.on("close", f));
      return r ? c.json(r) : 200;
    },
  },
  "/api/ping": { get: true, run: (c) => c.send("text/plain", `nrt ${process.env.NRT_VERSION ?? ""} ${port}`) },
  "/api/stop": {
    get: false,
    run: (c) => {
      c.res.on("finish", quit);
    },
  },
  "/api/status": {
    get: true,
    run: (c) => {
      rescan();
      const claudes = sessions
        .view(current)
        .map((x) => `${x.current ? "*" : " "} ${x.name}  ${x.title}${x.elsewhere ? "  ほかの画面で使用中" : ""}\n`);
      const why = (x) => (x.why ? "（" + x.why + "）" : "");
      const machines = hosts
        .view()
        .map((x) => `${x.name}: ${x.up ? "つながっています" : "つながっていません" + why(x)}\n`);
      c.send("text/plain; charset=utf-8", [...claudes, ...machines].join(""));
    },
  },
};
/** 読み上げを聞く、ほかのアプリから */
const listenerRoutes = {
  "/api/speech-events": (c) => speech.listen(c.res),
  "/api/audio": (c) => {
    const b = speech.sounds.get(c.number("play"));
    return b ? c.send("audio/wav", b) : 404;
  },
};
const getRoutes = {
  "/icon/rex": async (c) => {
    const b = await rexImage();
    return b ? c.send("image/png", b, { "cache-control": "max-age=86400" }) : 404;
  },
  "/api/voices": async (c) => c.json({ voicevox: await voicevox.up(), mac: canHear() }),
  "/api/list": (c) => {
    rescan();
    c.json(listing());
  },
  "/api/history": async (c) => {
    const s = aimed(c) ?? current;
    c.json({ client: s?.client ?? null, items: s ? await past(s) : [] });
  },
  "/api/spend": (c) => c.json(gateway.spend(current?.session)),
  "/api/audio": (c) => {
    const b = talk.audios.get(c.number("id"));
    return b ? c.send("audio/wav", b) : 404;
  },
  "/api/image": (c) => {
    const p = pastes.image(c.number("id"));
    return p ? c.send(p.type, p.bytes, { "x-content-type-options": "nosniff" }) : 404;
  },
  "/api/live": (c) => connect(c.res),
};
const postRoutes = {
  // 話す相手
  "/api/take": (c) => (hosts.grab(c.text("host")) ? 204 : 404), // 別の機械の claude を、ほかの機械の中継から移してもらう
  "/api/select": async (c) => {
    const s = aimed(c);
    if (!s) return 404;
    return (await choose(s, c.is("take"))) ? 204 : 409; // 409 は、選んでいる間に機械との接続が切れたときなど
  },
  "/api/watch": (c) => {
    watching = c.is("on");
  },

  // 声
  "/api/start": (c) => {
    const s = aimed(c);
    listen.start(c.text("u"), {
      brief: c.has("brief"),
      s: s && !barred(s) ? s : null,
      reading: shown(talk.texts.get(c.number("reading")) ?? ""),
    });
  },
  "/api/partial": async (c) => {
    const pcm = await c.body(2e6);
    listen.peek(c.text("u"), whole(pcm));
  },
  "/api/segment": async (c) => {
    const began = listen.take(c.text("u"));
    const pcm = await c.body(2e6);
    listen.speaking = 0;
    if (pcm.length < 6400) return 204;
    if (!began) return 409; // 始まりを知らない声（サーバーや画面が入れ替わった）は、誰にも渡さない
    if (began.s) listen.add(whole(pcm), began);
    else tell({ type: "nobody" });
  },
  "/api/cancel": () => listen.cancel(),
  "/api/judge": (c) => {
    listen.byShape = c.is("by", "shape");
  },
  "/api/careful": (c) => {
    listen.onMac = c.is("on", "mac");
    listen.careful = listen.onMac || c.is("on"); // 手元なら料金がかからないので、途中の文字と聞き直しも使う
    if (!listen.onMac) return void macEar.stop();
    macEar.start().catch((e) => fail("この Mac では聞き取れません。設定で、ほかの聞き取り方を選んでください", e));
  },

  // 言葉を渡す
  "/api/type": async (c) => {
    const s = aimed(c);
    const text = (await c.body(1e6)).toString("utf8");
    if (!sessions.has(s)) return 409;
    if (s === current) talk.drop();
    return (await submit(s, text)) ? 204 : 502;
  },
  "/api/now": async (c) => {
    const s = aimed(c);
    if (!s) return 409;
    await now(s);
  },
  "/api/pass": async (c) => {
    const it = ignored.get(c.number("id"));
    if (!it) return 404;
    ignored.delete(c.number("id"));
    c.end(204);
    await submit(it.s, it.text, it.spoken);
  },
  "/api/answer": async (c) => ((await press(c.number("id"), c.is("allow"))) ? 204 : 404),
  "/api/attach": async (c) => {
    const s = aimed(c);
    const bytes = await c.body(20e6);
    if (!sessions.has(s) || barred(s)) return 409;
    return (await attach(s, bytes, c.is("kind", "text"), c.text("name") ?? "")) ? 204 : 415;
  },
  "/api/detach": (c) => {
    const id = c.number("id");
    if (!current?.attached.includes(id)) return 404;
    current.attached = current.attached.filter((x) => x !== id);
    pastes.remove(id);
    tellPastes();
  },

  // 読み上げ
  "/api/read": async (c) => {
    const items = (await c.read(1e5)).map((id) => ({ id, text: talk.texts.get(id) })).filter((x) => x.text);
    if (looking) return 409;
    current?.hushed.clear();
    if (c.has("first")) talk.unshift(...items);
    else talk.push(...items);
    return items.length ? 204 : 404;
  },
  "/api/voice": async (c) => {
    const want = c.text("name");
    if (want !== "kome" && !(want === "voicevox" && (await voicevox.up()))) return 409;
    talk.maker = want;
  },
  "/api/hush": () => {
    // 今の返事だけ、読み上げをやめる。まだ書いている途中なら、その続きも読まない
    if (current) for (const id of current.readers.keys()) current.hushed.add(id);
    talk.drop();
    tell({ type: "hushed" });
  },
  "/api/quiet": (c) => {
    quiet = c.is("on");
    if (quiet) talk.clear(); // 読み残しは捨てる。画面では読めるので cut は知らせない
  },
  // 再生の予約・終わり・中断
  "/api/speech": async (c) => {
    const m = await c.read(1e5);
    if (m.turn !== turn) return;
    if (m.t === "made") speech.ready(m.play, m.id, talk.audios.get(m.id)); // サーバーで作った声
    if (m.t === "scheduled") speech.scheduled(m.play, m.id, m.at);
    if (m.t === "ended") speech.ended(m.play);
    if (m.t === "cut") speech.cut(m.plays ?? [], m.at);
  },
  // 画面の中で作った声（WAV）
  "/api/speech-sound": async (c) => {
    const wav = await c.body(20e6);
    if (wav.subarray(0, 4).toString("latin1") !== "RIFF") return 415;
    if (c.number("turn") === turn) speech.ready(c.number("play"), c.number("id"), wav);
  },
};
/** 音の 1 つ（2 バイト）の途中で切れていたら、そこを除く */
const whole = (pcm) => pcm.subarray(0, pcm.length & ~1);

/** 画面がつながった。前の画面があれば、そちらは終わりにする */
function connect(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  if (device) {
    tell({ type: "taken" });
    release(current);
    device.end();
    speech.cut();
    turn++;
  }
  listen.uttering.clear();
  device = res;
  watching = true;
  listen.speaking = 0;
  talk.queue = [];
  log("device on");
  // つながっていない間に発言があれば、会話を出し直させる（読み上げはしない）
  const hello = { type: "ready", version, key: !!apiKey(), client: current?.client ?? null };
  settle(hello, current?.missed || !settled);
  turn = Math.max(turn + 1, Date.now());
  tellListeners();
  if (current) current.missed = false;
  res.on("close", () => {
    if (device !== res) return;
    release(current);
    speech.cut();
    turn++;
    device = null;
    talk.queue = [];
    listen.speaking = 0;
    listen.forget();
    log("device off");
  });
}

const close = open({
  port,
  socketFile,
  keys,
  routes: { hook: hookRoutes, listener: listenerRoutes, get: getRoutes, post: postRoutes },
  upgrade: welcome,
  ready,
  log,
});
function ready() {
  log(`http://localhost:${port}/`);
  // プラグインのフックに、送り先と合言葉を知らせる（curl の設定ファイルの形）
  mkdirSync(plainDir, { recursive: true, mode: 0o700 });
  const speechFile = stateDir + "/speech-header";
  rmSync(speechFile, { force: true });
  writeFileSync(speechFile, `x-nrt: ${keys.speech}\n`, { mode: 0o600 }); // 作り直して、前の権限を引き継がない
  own();
  (async () => {
    for (;;) {
      await sleep(1000);
      await watchOwner().catch((e) => log("owner", e.message));
    }
  })();
  let last = "",
    born;
  try {
    [last, born] = readFileSync(currentFile, "utf8").split("\n");
  } catch {
    /* まだ選んでいない */
  }
  if (born) lost = { client: last, born }; // 別の機械の相手は、つながってから選ぶ
  if (sessions.get(last)) select(sessions.get(last)); // サーバーだけを起動し直したとき
}
