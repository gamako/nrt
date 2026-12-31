// 声と Claude Code の間に立つ。ブラウザ ⇄ ここ ⇄ 端末の道具（入力）・フック（返事）
import { execFile } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  readFileSync,
  appendFileSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readdirSync,
  statSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  history,
  PASTE,
  Reader,
  answer,
  ending,
  imageType,
  isCancel,
  isNow,
  isStop,
  operation,
  read,
  readings,
  safeName,
  shown,
  summary,
  typed,
  unspoken,
  voiceTag,
  unwrap,
} from "./text.mjs";
import { Ordered, Sessions, note } from "./sessions.mjs";
import { Hosts } from "./remote.mjs";
import { Far, sweep } from "./far.mjs";
import { Speech } from "./speech.mjs";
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
const voicevox = process.env.NRT_VOICEVOX_URL || "http://127.0.0.1:50021";
const speaker = process.env.NRT_SPEAKER || "3",
  speed = Number(process.env.NRT_SPEED || 1.3);
const dailyUsd = Number(process.env.NRT_DAILY_USD || 1);
const log = (...x) => console.log(new Date().toISOString(), ...x);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- 外の API（学習に使わせない）
const spendFile = stateDir + "/spend.jsonl";
const boot = Date.now();
let spent = [];
try {
  spent = readFileSync(spendFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
} catch {
  /* 初回 */
}
const spend = () => ({ ...summary(spent, { session: current?.session, boot, now: Date.now() }), limit: dailyUsd });
const tellSpend = () => {
  const { session, today } = spend();
  tell({ type: "spend", session, today });
};
/** 声の聞き取りの失敗を、原因が分かる言葉にする。声が聞き取りにくかったのとは違うので */
function whyNotHeard(e) {
  if (e.name === "TimeoutError") return "ネットワークエラーのようです（聞き取りのサービスから返事がありません）";
  if (e instanceof TypeError && e.message === "fetch failed")
    return "ネットワークエラーです（聞き取りのサービスにつながりません）";
  if (/^transcription 5\d\d:/.test(e.message))
    return "聞き取りのサービスが、一時的に使えません。少し待って、もう一度話してください";
}
async function gateway(kind, model, body, session, more) {
  if (spent.reduce((n, s) => (s.time > Date.now() - 86400e3 ? n + s.usd : n), 0) >= dailyUsd)
    throw new Error("音声の 1 日の費用の上限に達しました");
  const r = await fetch(`https://ai-gateway.vercel.sh/v4/ai/${kind}-model`, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${apiKey()}`,
      "content-type": "application/json",
      "ai-gateway-protocol-version": "0.0.1",
      "ai-gateway-auth-method": "api-key",
      [`ai-${kind}-model-specification-version`]: "4",
      "ai-model-id": model,
    },
  });
  if (!r.ok) throw new Error(`${kind} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const reply = await r.json();
  const s = { time: Date.now(), usd: Number(reply.providerMetadata?.gateway?.cost) || 0, kind, session, ...more };
  spent.push(s);
  appendFileSync(spendFile, JSON.stringify(s) + "\n", { mode: 0o600 });
  tellSpend();
  return reply;
}
const noTraining = { disallowPromptTraining: true };
function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
const macEar = new MacEar(stateDir, log);
let onMac = false; // この Mac の中で文字にするか。画面で選ぶ。失敗しても、声を外に送って代わりにすることはしない
async function hear(pcm, s) {
  if (onMac || !apiKey()) return (await macEar.hear(pcm)).trim();
  const r = await gateway(
    "transcription",
    "microsoft/mai-transcribe-2.5",
    {
      audio: wav(pcm).toString("base64"),
      mediaType: "audio/wav",
      providerOptions: { gateway: noTraining, microsoft: { language: "ja" } },
    },
    s.session,
    { seconds: pcm.length / 32000 },
  );
  return (r.text ?? "").trim();
}
let byShape = false; // 言い終わりを、言葉の終わりの形と間の長さだけで決めるか（外に送らない）。画面で選ぶ
/** 形だけで決めるときの、待つ長さ。話しかけた声かどうかは見分けられないので、全部渡す。長く話した後の間は、短めに切り上げる */
function judgeByShape(text) {
  const e = ending(text),
    long = text.length > 60;
  return { addressed: 1, thinking: e === "hum" ? 1 : 0, wait: { end: 500, maybe: 1500, more: long ? 2000 : 3500 }[e] };
}
async function judge(text, s) {
  if (byShape || !apiKey()) return judgeByShape(text);
  const r = await gateway(
    "decision",
    "typesafe-ai/jev-1.16.0",
    {
      providerOptions: { gateway: noTraining },
      stateParts: [
        {
          type: "text",
          text: JSON.stringify({ assistant_last_message: s.lastReply.slice(-1000), user_words_so_far: text }),
        },
      ],
      questions: {
        finished: {
          type: "boolean",
          instructions:
            "Has the speaker finished what they wanted to say, so that the assistant should answer now? The text is Japanese speech recognition output. Answer no if the sentence is cut off or more is clearly coming.",
        },
        addressed: {
          type: "boolean",
          instructions:
            "Is the speaker talking to the AI coding assistant (Claude, クロード), rather than to another person in the room, on the phone, or is it a TV?",
        },
        thinking: {
          type: "boolean",
          instructions:
            "Is the speaker only thinking aloud, hesitating or announcing that they are about to speak (for example うーんと、そうだな / えっと、ちょっと待って / 今はその), with no question, request, answer or opinion yet, so that the assistant should stay silent and keep waiting? Answer no if the words contain anything to respond to, including a short answer to the assistant's last question such as はい or いいえ.",
        },
      },
    },
    s.session,
  );
  const p = (n, none = 1) => Number(r.answers?.[n]?.probability ?? none);
  return { finished: p("finished"), addressed: p("addressed"), thinking: p("thinking", 0) };
}
async function voiceOf(text) {
  const post = async (path, body) => {
    const r = await fetch(voicevox + path, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", connection: "close" },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error("voicevox " + r.status);
    return r;
  };
  const q = await (await post(`/audio_query?speaker=${speaker}&text=${encodeURIComponent(text)}`)).json();
  q.speedScale = speed;
  return Buffer.from(await (await post(`/synthesis?speaker=${speaker}`, JSON.stringify(q))).arrayBuffer());
}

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
  epoch++;
  queue = [];
  making = null;
  remember();
  tell({ type: "away" });
  tellList();
  // 話している途中の声や、渡す前の言葉は捨てる。移った後の分まで、あとで届かないように
  cancels++;
  if (to === current) forgetWords();
  segments = segments.filter((x) => x.s !== current);
  for (const x of uttering.values()) if (x.s === current) x.s = null;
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
  epoch++;
  queue = [];
  making = null; // 前の相手の読み残しは捨てる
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
    epoch++;
    queue = [];
    making = null;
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
  if (req.url !== "/api/guest" || !isKey(req.headers["x-nrt"])) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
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
let queue = [],
  epoch = 0,
  speaking = 0,
  making = null,
  audioId = Date.now();
let holdUntil = 0; // 物音で止めた文を、画面が頼み直すまで、後の文を待たせる
const audios = new Map(),
  texts = new Map();
const isSpeaking = () => speaking && Date.now() - speaking < 60000;
let maker = "kome"; // 声を作るところ。kome はブラウザの中、voicevox はこの機械の VOICEVOX
const hasVoicevox = () =>
  fetch(voicevox + "/version", { signal: AbortSignal.timeout(1500) }).then(
    (r) => r.ok,
    () => false,
  );
let watching = true; // 画面を見ているか、マイクが入っているか。違えば、許可の確認は端末だけに任せる
let quiet = false; // 読み上げを止めているか。画面のボタンで変わる
/** 読みの辞書。Claude や利用者が書き足したら、次の文から効くように、毎回読む */
const yomi = () => {
  try {
    return readings(readFileSync(process.env.NRT_YOMI || homedir() + "/.config/nrt/yomi.txt", "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") log("yomi", e.message);
    return new Map();
  }
};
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
    texts.set(++audioId, raw);
    if (texts.size > 1000) texts.delete(texts.keys().next().value);
    tell({ type: "text", id: audioId, text: x });
    if (s.silent) tell({ type: "cut", ids: [audioId] });
    else queue.push({ id: audioId, text: raw });
  }
};
/** 利用者の話が続いているか。息つぎの間や、渡す前の言葉があるときも含む。この間は読み上げを待たせる */
const talking = () => isSpeaking() || hearing || segments.length > 0 || words !== "";
/** 読み残しを捨てて、どれを捨てたかを画面に知らせる（「続きを読む」で読み直せる） */
function drop() {
  const ids = [...(making ? [making] : []), ...queue.map((q) => q.id)];
  epoch++;
  queue = [];
  making = null;
  if (ids.length) tell({ type: "cut", ids });
}
(async () => {
  for (;;) {
    if (!queue.length || talking() || Date.now() < holdUntil) {
      await sleep(30);
      continue;
    }
    const { id, text: raw } = queue.shift(),
      mine = epoch,
      text = read(raw, yomi());
    if (maker === "kome") {
      tell({ type: "say", id, text, speed });
      continue;
    }
    making = id;
    try {
      const bytes = await voiceOf(text);
      while (mine === epoch && talking()) await sleep(30);
      if (mine !== epoch) continue;
      audios.set(id, bytes);
      if (audios.size > 40) audios.delete(audios.keys().next().value);
      tell({ type: "say", id, text });
    } catch (e) {
      fail("声にできませんでした", e);
    }
    if (mine === epoch) making = null;
  }
})();

// ---- 画面に貼った画像と文章。ファイルに置き、次に渡す言葉に場所を付ける
const pasteDir = process.env.NRT_PASTES || homedir() + "/.cache/nrt/pastes";
const pastes = new Map();
let pasteId = Date.now(); // 番号 → 場所と種類
try {
  for (const f of readdirSync(pasteDir))
    if (PASTE.test(f) && Date.now() - statSync(`${pasteDir}/${f}`).mtimeMs > 7 * 86400e3) rmSync(`${pasteDir}/${f}`);
} catch (e) {
  log("pastes", e.message);
}
const listed = (ids) => ids.map((id) => ({ id, text: pastes.get(id).text, name: pastes.get(id).name }));
const KIND = { txt: "文章", file: "ファイル" }; // ほかは画像
const tellLine = () => tell({ type: "line", text: current?.line ?? "" }); // ステータスライン（nrt line が送る）
const tellPastes = () => tell({ type: "pastes", items: listed(current?.attached ?? []) });
async function attach(s, bytes, isText, name) {
  if (!bytes.length) return false;
  const type = isText ? "txt" : (imageType(bytes) ?? "file"),
    called = type === "file" ? safeName(name) : undefined;
  const id = ++pasteId,
    file = called ? `${id}-${called}` : `${id}.${type}`,
    path = `${pasteDir}/${file}`;
  writeFileSync(path, bytes, { mode: 0o600 });
  // 別の機械の相手には、そこにも置く。画面に出すのは、いつも手元のもの
  const there = s.host ? await s.paste(file, bytes) : path;
  pastes.set(id, { path, there, type, name: called, text: isText ? bytes.toString("utf8").slice(0, 300) : undefined });
  s.attached.push(id);
  tellPastes();
  return true;
}

// ---- 聞き取り → 言い終わりの判定 → 入力
let spoken = null; // words を話した時刻
const uttering = new Map(); // 話している一区切り（画面が付けた番号 → 始まりと相手）。終わりが届いたら 1 回だけ使う
let hearing = false,
  words = "",
  segments = [],
  deadline = 0,
  addressed = true;
let to = null; // words を渡す相手。話し始めたときに選んでいた相手で、後から切り替えても変わらない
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
      if (s === current) drop();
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
          ...pasted.map((id) => `[${KIND[pastes.get(id).type] ?? "画像"} ${pastes.get(id).there}]`),
        ].join(" "),
      );
    } finally {
      // 目印は、端末で打ったものと見分けるため
      if (!ok) s.attached = [...pasted, ...s.attached];
      if (pasted.length) tellPastes();
    }
    if (ok) tellTo(s, { type: "sent", text: t, queued, pastes: listed(pasted) });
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
// 渡す前の言葉（words）は、音も取っておく。息つぎの後の声が来たら、前の音とつなげて全体を聞き直す（前後が分かるほうが正確になるため）。
// 長くなったら（20 秒。料金を抑えるため）、それまでの文字は決まりにして（fixed）、そこからの音だけをつなげる
const LONG = 20 * 32000;
let sound = [],
  fixed = "";
let careful = false; // 途中の文字と聞き直しを使うか。画面で選ぶ。使わなければ、料金は 4 分の 1 ほど
function forgetWords() {
  words = fixed = "";
  sound = [];
  to = null;
}
/** 続きの声を聞き取る。声が無ければ ""。alone はその声だけの言葉、all は渡す前の言葉の全体 */
async function hearMore(pcm, s) {
  const joined = [...sound, pcm],
    again = careful && sound.length > 0 && joined.reduce((n, x) => n + x.length, 0) <= LONG;
  const [alone, whole] = await Promise.all([
    hear(pcm, s),
    again
      ? hear(Buffer.concat(joined), s).catch((e) => {
          log("rehear", e.message);
          return "";
        })
      : "",
  ]);
  if (!alone) return { alone };
  const before = words.slice(fixed.length);
  // 聞き直しで大きく減ったときは、言葉が抜けたとみて、つなげただけのものを使う
  if (again && whole.length >= (before.length + alone.length) * 0.6)
    return {
      alone,
      all: fixed + whole,
      keep: () => {
        sound = joined;
      },
    };
  return {
    alone,
    all: words + alone,
    keep: () => {
      fixed = words;
      sound = [pcm];
    },
  };
}
let peeking = false;
/** 話している途中の声を、画面に出すためだけに聞き取る。渡す言葉は、途切れてから聞き直す */
async function peek(u, pcm) {
  const began = uttering.get(u),
    mine = cancels;
  if (!careful || peeking || !began?.s || pcm.length < 32000) return;
  peeking = true;
  try {
    const text = await hear(pcm, began.s);
    if (text && mine === cancels && uttering.has(u) && (!to || to === began.s))
      tellTo(began.s, { type: "heard", text: words + text });
  } catch (e) {
    log("peek", e.message);
  } finally {
    peeking = false;
  }
}
/** まだ渡していない言葉と、話している途中の声を捨てる */
let cancels = 0;
function cancel() {
  cancels++;
  forgetWords();
  segments.length = 0;
  uttering.clear();
  speaking = 0;
  tell({ type: "cancelled" });
}
/** たまっている言葉を、話していた相手に渡す */
async function flush() {
  const s = to,
    text = words,
    when = spoken;
  forgetWords();
  if (addressed) await submit(s, text, when);
  else ignore(s, text, when);
}
(async () => {
  for (;;) {
    await sleep(30);
    if (segments.length) {
      let text, more;
      const { pcm, s, ...when } = segments.shift();
      if (words && to !== s) await flush(); // 別の相手への言葉とは、つなげない
      hearing = true;
      const mine = cancels;
      try {
        more = await hearMore(pcm, s);
        text = more.alone;
      } catch (e) {
        const why = whyNotHeard(e);
        if (why) {
          log("聞き取れませんでした", e.message, e.cause?.code ?? "");
          tell({ type: "error", text: why });
        } else fail("聞き取れませんでした", e);
        continue;
      } finally {
        hearing = false;
      }
      if (mine !== cancels) continue;
      if (!text) {
        // 通知音などの物音だった。話の途中でなければ、止めた文を読み直させる
        if (!words && !segments.length && !isSpeaking() && s === current) {
          holdUntil = Date.now() + 700;
          tell({ type: "noise" });
        }
        continue;
      }
      if (when.brief && s === current) {
        tell({ type: "hush" });
        drop();
      }
      if (s.pending) {
        const a = answer(text) ?? (isStop(text) ? "deny" : null);
        if (a) tellTo(s, { type: "heard", text });
        if (a === "deny") {
          s.pending.done("deny");
          continue;
        }
        if (a) {
          say(s, "許可は、画面のボタンでお願いします。");
          continue;
        }
      }
      if (words && isCancel(text)) {
        cancel();
        continue;
      } // 話しかけの言葉としての「取り消して」は、相手に渡す
      spoken = words ? { ...spoken, to: when.to } : when;
      more.keep();
      words = more.all;
      to = s;
      tellTo(s, { type: "heard", text: words });
      if (isSpeaking()) continue;
      if (isStop(words)) {
        addressed = true;
        deadline = 0;
        continue;
      }
      try {
        const j = await judge(words, s);
        if (mine !== cancels) continue;
        addressed = j.addressed >= 0.35;
        // 考えているだけなら渡さずに待ち、続きの言葉とつなげる
        const think = addressed && j.thinking >= 0.6;
        if (think) tellTo(s, { type: "waiting", text: words });
        deadline = Date.now() + (think ? 5000 : (j.wait ?? (j.finished >= 0.5 ? 0 : j.finished >= 0.2 ? 1500 : 3500)));
      } catch (e) {
        log("judge", e.message);
        addressed = true;
        deadline = Date.now() + 1500;
      }
      continue;
    }
    if (words && !isSpeaking() && Date.now() >= deadline) await flush();
  }
})();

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
  const talk = s.session,
    same = () => s.session === talk; // 待っている間に会話が変わったら、許可もカードも戻さない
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
    return ["startup", "resume"].includes(h.source) ? { systemMessage: "nrt の画面: " + pageUrl() } : undefined;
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
  if (s.plain && h.tool_name === "Read" && dirname(h.tool_input?.file_path ?? "") === (s.host ? s.pasteDir : pasteDir))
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
    files ? { ...x, pastes: listed(files.map((f) => known(f, s.host ? s.pasteDir : pasteDir)).filter(Boolean)) } : x,
  );
}
/** 記録に出てくる貼ったもの。手元の置き場所に残っているものだけ、番号を返す。dir は相手の機械での置き場所で、ファイル名だけを使う */
function known(there, dir) {
  const [file, id, plain, name] = there.startsWith(dir + "/") ? (PASTE.exec(there.slice(dir.length + 1)) ?? []) : [];
  const type = plain ?? "file",
    path = `${pasteDir}/${file}`;
  if (!id || !existsSync(path)) return null;
  if (!pastes.has(+id))
    pastes.set(+id, {
      path,
      there,
      type,
      name,
      text: type === "txt" ? readFileSync(path, "utf8").slice(0, 300) : undefined,
    });
  return +id;
}

// ---- 受け口（127.0.0.1 だけ）
const files = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/mic.js": ["mic.js", "text/javascript"],
  "/voice.js": ["voice.js", "text/javascript"],
  "/ear.js": ["ear.js", "text/javascript"],
  "/silero/vad.safetensors": ["silero/vad.safetensors", "application/octet-stream", "max-age=86400"],
};
files["/icon/herdr"] = ["herdr/logo.svg", "image/svg+xml", "max-age=86400"];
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
for (const f of ["index.js", "mame-yomi.js", "matmul.js", "kome.wasm", "mame-yomi.lzma", "words.lzma", "voice.lzma"])
  files["/kome/" + f] = [
    "kome/" + f,
    { js: "text/javascript", wasm: "application/wasm" }[f.split(".").pop()] ?? "application/octet-stream",
    "max-age=86400",
  ];
async function body(req, max) {
  const parts = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw new Error("too large");
    parts.push(c);
  }
  return Buffer.concat(parts);
}
/** 合言葉。初めは URL で受け取り、あとはブラウザが覚えたもの（Cookie）で見る。フックはヘッダーで送る */
const webKey = process.env.NRT_WEB_KEY ?? "",
  cookie = "nrt_" + port;
if (webKey.length < 20) throw new Error("NRT_WEB_KEY がありません。nrt から起動してください");
const openedFile = stateDir + "/opened"; // 最後に開かれた合言葉の印。中身は合言葉のハッシュ
const mark = createHash("sha256").update(webKey).digest("hex");
/** Claude Code の中に出す画面の URL。一度開いた後は、合言葉を出さない */
function pageUrl() {
  let seen = "";
  try {
    seen = readFileSync(openedFile, "utf8");
  } catch {
    /* まだ開いていない */
  }
  return seen === mark
    ? `http://localhost:${port}/（別のブラウザで開くときは、端末で nrt url）`
    : `http://localhost:${port}/?key=${webKey}`;
}
// Cookie は同じ機械の別のポートにも送られるので、フックや停止に使う合言葉そのものは入れない
const browserKey = createHash("sha256")
  .update("browser " + webKey)
  .digest("base64url");
// 読み上げの出来事と音を取るためだけの合言葉。ほかのアプリに、画面やフックの合言葉を渡さないため
const speechKey = createHash("sha256")
    .update("speech " + webKey)
    .digest("base64url"),
  speechFile = stateDir + "/speech-header";
const isKey = (s, key = webKey) => {
  const a = Buffer.from(s ?? ""),
    b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
};
const hasCookie = (req) =>
  (req.headers.cookie ?? "")
    .split(/;\s*/)
    .some((c) => c.startsWith(cookie + "=") && isKey(c.slice(cookie.length + 1), browserKey));
// フックと nrt コマンドは、自分だけが開けるソケットで話す。ポートだと、別のプログラムが先に使っていたときに合言葉や会話が渡ってしまう
const socketFile = stateDir + "/server.sock",
  serverFile = plainDir + "/server",
  pointer = `url = "http://localhost/hook"\nunix-socket = "${socketFile}"\nheader = "x-nrt: ${webKey}"\n`;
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
let mine = null; // 自分が作ったソケット。同じ場所に別のサーバーが作り直していたら、消さない
function quit() {
  hosts.close();
  try {
    if (statSync(socketFile).ino === mine) rmSync(socketFile);
  } catch {
    /* もう無い */
  }
  try {
    if (readFileSync(serverFile, "utf8") === pointer) rmSync(serverFile);
  } catch {
    /* もう無い */
  }
  process.exit(0);
}
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, quit);
async function serve(req, res) {
  const end = (code) => res.writeHead(code).end();
  try {
    // よそのページや、名前をすり替えたページから使わせない
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return end(403);
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/" && isKey(url.searchParams.get("key"))) {
      writeFileSync(openedFile, mark, { mode: 0o600 });
      return res
        .writeHead(303, {
          location: "/",
          "set-cookie": `${cookie}=${browserKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        })
        .end();
    }
    // フックと nrt コマンドは合言葉をヘッダーで、ブラウザは Cookie で送る
    const play = url.pathname === "/api/audio" ? url.searchParams.get("play") : null;
    if (req.method === "GET" && (play != null || url.pathname === "/api/speech-events")) {
      if (!isKey(req.headers["x-nrt"], speechKey)) return end(401);
      if (play == null) return speech.listen(res);
      const b = speech.sounds.get(Number(play));
      return b ? res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store" }).end(b) : end(404);
    }
    if (
      ["/hook", "/api/ping", "/api/stop", "/api/status"].includes(url.pathname)
        ? !isKey(req.headers["x-nrt"])
        : !hasCookie(req)
    )
      return res
        .writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
        .end(
          '<!doctype html><meta name="viewport" content="width=device-width"><title>nrt</title><p>合言葉の付いた URL から開いてください。端末で <code>nrt url</code> と打つと出ます。',
        );
    if (req.method === "GET") {
      if (url.pathname === "/api/ping") return res.writeHead(200).end(`nrt ${process.env.NRT_VERSION ?? ""} ${port}`);
      if (url.pathname === "/api/status") {
        rescan();
        return res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(
          sessions
            .view(current)
            .map((x) => `${x.current ? "*" : " "} ${x.name}  ${x.title}${x.elsewhere ? "  ほかの画面で使用中" : ""}\n`)
            .join("") +
            hosts
              .view()
              .map(
                (x) =>
                  `${x.name}: ${x.up ? "つながっています" : "つながっていません" + (x.why ? "（" + x.why + "）" : "")}\n`,
              )
              .join(""),
        );
      }
      const f = files[url.pathname];
      if (f)
        return res
          .writeHead(200, { "content-type": f[1], "cache-control": f[2] ?? "no-store" })
          .end(readFileSync(here + "web/" + f[0]));
      if (url.pathname === "/icon/rex") {
        const b = await rexImage();
        return b
          ? res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=86400" }).end(b)
          : end(404);
      }
      if (url.pathname === "/api/voices")
        return res
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify({ voicevox: await hasVoicevox(), mac: canHear() }));
      if (url.pathname === "/api/list") {
        rescan();
        return res
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify(listing()));
      }
      if (url.pathname === "/api/history") {
        const s = sessions.get(url.searchParams.get("client")) ?? current,
          items = s ? await past(s) : [];
        return res
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify({ client: s?.client ?? null, items }));
      }
      if (url.pathname === "/api/spend")
        return res
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify(spend()));
      if (url.pathname === "/api/audio") {
        const b = audios.get(Number(url.searchParams.get("id")));
        return b ? res.writeHead(200, { "content-type": "audio/wav" }).end(b) : end(404);
      }
      if (url.pathname === "/api/image") {
        const p = pastes.get(Number(url.searchParams.get("id")));
        return p && !KIND[p.type]
          ? res
              .writeHead(200, { "content-type": "image/" + p.type, "x-content-type-options": "nosniff" })
              .end(readFileSync(p.path))
          : end(404);
      }
      if (url.pathname === "/api/live") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        if (device) {
          tell({ type: "taken" });
          release(current);
          device.end();
          speech.cut();
          turn++;
        }
        uttering.clear();
        device = res;
        watching = true;
        speaking = 0;
        queue = [];
        log("device on");
        // つながっていない間に発言があれば、会話を出し直させる（読み上げはしない）
        settle(
          { type: "ready", version, key: !!apiKey(), client: current?.client ?? null },
          current?.missed || !settled,
        );
        turn = Math.max(turn + 1, Date.now());
        tellListeners();
        if (current) current.missed = false;
        res.on("close", () => {
          if (device === res) {
            release(current);
            speech.cut();
            turn++;
            device = null;
            queue = [];
            speaking = 0;
            forgetWords();
            log("device off");
          }
        });
        return;
      }
      return end(404);
    }
    if (req.method !== "POST" || !req.headers["x-nrt"]) return end(403);
    if (url.pathname === "/hook") {
      const h = JSON.parse(await body(req, 32e6)),
        client = req.headers["x-nrt-client"] ?? "p" + req.headers["x-nrt-pid"];
      const r = client.includes(":") ? undefined : await hookAll(h, client, (f) => res.on("close", f)); // 「:」が付くのは、別の機械の相手
      return r
        ? res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(r))
        : res.writeHead(200).end();
    }
    if (url.pathname === "/api/stop") {
      res.on("finish", quit);
      return end(204);
    }
    if (url.pathname === "/api/take") {
      // 別の機械の claude を、ほかの機械の中継から移してもらう
      return end(hosts.grab(url.searchParams.get("host")) ? 204 : 404);
    }
    if (url.pathname === "/api/select") {
      const s = sessions.get(url.searchParams.get("client"));
      if (!s) return end(404);
      return end((await choose(s, url.searchParams.get("take") === "1")) ? 204 : 409); // 409 は、選んでいる間に機械との接続が切れたときなど
    }
    // 画面の操作は、そのとき画面に出ていた相手（client）に対するもの。後から届いても、今選んでいる相手には向けない
    const aimed = sessions.get(url.searchParams.get("client"));
    if (url.pathname === "/api/start") {
      // 話し始めたら、読み残しは捨てる。話の途中（息つぎの後）なら、待たせている文なので残す
      const brief = url.searchParams.has("brief"); // 読み上げ中の短い音。通知音かもしれないので、言葉が聞き取れるまで読み上げを止めない
      if (!brief) {
        if (!talking()) drop();
        speaking = Date.now();
      }
      uttering.set(url.searchParams.get("u"), {
        brief,
        from: Date.now(),
        s: aimed && !barred(aimed) ? aimed : null,
        reading: shown(texts.get(Number(url.searchParams.get("reading"))) ?? ""),
      });
      return end(204);
    }
    if (url.pathname === "/api/read") {
      const items = JSON.parse(await body(req, 1e5))
        .map((id) => ({ id, text: texts.get(id) }))
        .filter((x) => x.text);
      if (looking) return end(409);
      current?.hushed.clear();
      if (url.searchParams.has("first")) {
        queue.unshift(...items);
        holdUntil = 0;
      } else queue.push(...items);
      return end(items.length ? 204 : 404);
    }
    if (url.pathname === "/api/attach") {
      const bytes = await body(req, 20e6);
      return end(
        !sessions.has(aimed) || barred(aimed)
          ? 409
          : (await attach(aimed, bytes, url.searchParams.get("kind") === "text", url.searchParams.get("name") ?? ""))
            ? 204
            : 415,
      );
    }
    if (url.pathname === "/api/detach") {
      const id = Number(url.searchParams.get("id"));
      if (!current?.attached.includes(id)) return end(404);
      current.attached = current.attached.filter((x) => x !== id);
      rmSync(pastes.get(id).path, { force: true });
      pastes.delete(id);
      tellPastes();
      return end(204);
    }
    if (url.pathname === "/api/voice") {
      const want = url.searchParams.get("name");
      if (want !== "kome" && !(want === "voicevox" && (await hasVoicevox()))) return end(409);
      maker = want;
      return end(204);
    }
    if (url.pathname === "/api/watch") {
      watching = url.searchParams.get("on") === "1";
      return end(204);
    }
    if (url.pathname === "/api/judge") {
      byShape = url.searchParams.get("by") === "shape";
      return end(204);
    }
    if (url.pathname === "/api/careful") {
      const how = url.searchParams.get("on");
      onMac = how === "mac";
      careful = onMac || how === "1"; // 手元なら料金がかからないので、途中の文字と聞き直しも使う
      if (onMac)
        macEar.start().catch((e) => fail("この Mac では聞き取れません。設定で、ほかの聞き取り方を選んでください", e));
      else macEar.stop();
      return end(204);
    }
    if (url.pathname === "/api/hush") {
      // 今の返事だけ、読み上げをやめる。まだ書いている途中なら、その続きも読まない
      if (current) for (const id of current.readers.keys()) current.hushed.add(id);
      drop();
      tell({ type: "hushed" });
      return end(204);
    }
    if (url.pathname === "/api/quiet") {
      quiet = url.searchParams.get("on") === "1";
      if (quiet) {
        epoch++;
        queue = [];
        making = null;
      } // 読み残しは捨てる。画面では読めるので cut は知らせない
      return end(204);
    }
    if (url.pathname === "/api/type") {
      const text = (await body(req, 1e6)).toString("utf8");
      if (!sessions.has(aimed)) return end(409);
      if (aimed === current) drop();
      return end((await submit(aimed, text)) ? 204 : 502);
    }
    if (url.pathname === "/api/now") {
      if (!aimed) return end(409);
      await now(aimed);
      return end(204);
    }
    if (url.pathname === "/api/answer")
      return end((await press(Number(url.searchParams.get("id")), url.searchParams.get("allow") === "1")) ? 204 : 404);
    if (url.pathname === "/api/pass") {
      const id = Number(url.searchParams.get("id")),
        it = ignored.get(id);
      if (!it) return end(404);
      ignored.delete(id);
      end(204);
      return await submit(it.s, it.text, it.spoken);
    }
    if (url.pathname === "/api/partial") {
      const pcm = await body(req, 2e6);
      peek(url.searchParams.get("u"), pcm.subarray(0, pcm.length & ~1));
      return end(204);
    }
    if (url.pathname === "/api/speech") {
      // 画面から。再生の予約・終わり・中断
      const m = JSON.parse(await body(req, 1e5));
      if (m.turn !== turn) return end(204);
      if (m.t === "made") speech.ready(m.play, m.id, audios.get(m.id)); // サーバーで作った声
      if (m.t === "scheduled") speech.scheduled(m.play, m.id, m.at);
      if (m.t === "ended") speech.ended(m.play);
      if (m.t === "cut") speech.cut(m.plays ?? [], m.at);
      return end(204);
    }
    if (url.pathname === "/api/speech-sound") {
      // 画面の中で作った声（WAV）
      const wav = await body(req, 20e6);
      if (wav.subarray(0, 4).toString("latin1") !== "RIFF") return end(415);
      if (Number(url.searchParams.get("turn")) !== turn) return end(204);
      speech.ready(Number(url.searchParams.get("play")), Number(url.searchParams.get("id")), wav);
      return end(204);
    }
    if (url.pathname === "/api/cancel") {
      cancel();
      return end(204);
    }
    if (url.pathname === "/api/segment") {
      const u = url.searchParams.get("u"),
        began = uttering.get(u);
      uttering.delete(u);
      const pcm = await body(req, 2e6);
      speaking = 0;
      if (pcm.length < 6400) return end(204);
      if (!began) return end(409); // 始まりを知らない声（サーバーや画面が入れ替わった）は、誰にも渡さない
      if (!began.s) tell({ type: "nobody" });
      else segments.push({ pcm: pcm.subarray(0, pcm.length & ~1), ...began, to: Date.now() });
      return end(204);
    }
    end(404);
  } catch (e) {
    log("request", e.message);
    if (!res.headersSent) end(500);
  }
}
const failed = (e) => {
  log("listen", e.message);
  process.exit(1);
};
http
  .createServer(serve)
  .on("error", failed)
  .listen(port, "127.0.0.1", () => {
    process.umask(0o077);
    // 同じ NRT_STATE のサーバーがもう動いていれば譲る。返事のないソケットは、前のサーバーの残り
    net
      .connect(socketFile)
      .on("connect", () => failed(new Error("別のサーバーが動いています")))
      .on("error", () => {
        rmSync(socketFile, { force: true });
        http
          .createServer(serve)
          .on("upgrade", welcome)
          .on("error", failed)
          .listen(socketFile, () => {
            mine = statSync(socketFile).ino;
            ready();
          });
      });
  });
function ready() {
  log(`http://localhost:${port}/`);
  // プラグインのフックに、送り先と合言葉を知らせる（curl の設定ファイルの形）
  mkdirSync(plainDir, { recursive: true, mode: 0o700 });
  rmSync(speechFile, { force: true });
  writeFileSync(speechFile, `x-nrt: ${speechKey}\n`, { mode: 0o600 }); // 作り直して、前の権限を引き継がない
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
