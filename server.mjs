// 声と Claude Code の間に立つ。ブラウザ ⇄ ここ ⇄ 端末の道具（入力）・フック（返事）
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, appendFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Reader, answer, history, imageType, isNow, isStop, operation, summary, typed, voiceTag } from "./text.mjs";
import { open } from "./terminals.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.NORITO_PORT || 8790), owner = Number(process.env.NORITO_OWNER || 0);
const key = readFileSync(process.env.NORITO_KEY_FILE || homedir() + "/.config/norito/vercel-key", "utf8").trim();
const voicevox = process.env.NORITO_VOICEVOX_URL || "http://127.0.0.1:50021";
const speaker = process.env.NORITO_SPEAKER || "3", speed = Number(process.env.NORITO_SPEED || 1.3);
const dailyUsd = Number(process.env.NORITO_DAILY_USD || 1);
const log = (...x) => console.log(new Date().toISOString(), ...x);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

if (owner) setInterval(() => { try { process.kill(owner, 0); } catch { process.exit(0); } }, 2000);

// ---- 外の API（学習に使わせない）
const spendFile = (process.env.NORITO_STATE || homedir() + "/.local/state/norito") + "/spend.jsonl";
const boot = Date.now();
let spent = [], session;
try { spent = readFileSync(spendFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { /* 初回 */ }
const spend = () => ({ ...summary(spent, { session, boot, now: Date.now() }), limit: dailyUsd });
const tellSpend = () => { const { session, today } = spend(); tell({ type: "spend", session, today }); };
async function gateway(kind, model, body, more) {
  if (spent.reduce((n, s) => (s.time > Date.now() - 86400e3 ? n + s.usd : n), 0) >= dailyUsd) throw new Error("音声の 1 日の費用の上限に達しました");
  const r = await fetch(`https://ai-gateway.vercel.sh/v4/ai/${kind}-model`, {
    method: "POST", signal: AbortSignal.timeout(15000), body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${key}`, "content-type": "application/json", "ai-gateway-protocol-version": "0.0.1",
      "ai-gateway-auth-method": "api-key", [`ai-${kind}-model-specification-version`]: "4", "ai-model-id": model,
    },
  });
  if (!r.ok) throw new Error(`${kind} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const reply = await r.json();
  const s = { time: Date.now(), usd: Number(reply.providerMetadata?.gateway?.cost) || 0, kind, session, ...more };
  spent.push(s); appendFileSync(spendFile, JSON.stringify(s) + "\n", { mode: 0o600 });
  tellSpend();
  return reply;
}
const noTraining = { disallowPromptTraining: true };
function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
async function hear(pcm) {
  const r = await gateway("transcription", "microsoft/mai-transcribe-2.5", {
    audio: wav(pcm).toString("base64"), mediaType: "audio/wav", providerOptions: { gateway: noTraining, microsoft: { language: "ja" } },
  }, { seconds: pcm.length / 32000 });
  return (r.text ?? "").trim();
}
async function judge(text) {
  const r = await gateway("decision", "typesafe-ai/jev-1.16.0", {
    providerOptions: { gateway: noTraining },
    stateParts: [{ type: "text", text: JSON.stringify({ assistant_last_message: lastReply.slice(-1000), user_words_so_far: text }) }],
    questions: {
      finished: { type: "boolean", instructions: "Has the speaker finished what they wanted to say, so that the assistant should answer now? The text is Japanese speech recognition output. Answer no if the sentence is cut off or more is clearly coming." },
      addressed: { type: "boolean", instructions: "Is the speaker talking to the AI coding assistant (Claude, クロード), rather than to another person in the room, on the phone, or is it a TV?" },
      thinking: { type: "boolean", instructions: "Is the speaker only thinking aloud, hesitating or announcing that they are about to speak (for example うーんと、そうだな / えっと、ちょっと待って / 今はその), with no question, request, answer or opinion yet, so that the assistant should stay silent and keep waiting? Answer no if the words contain anything to respond to, including a short answer to the assistant's last question such as はい or いいえ." },
    },
  });
  const p = (n, none = 1) => Number(r.answers?.[n]?.probability ?? none);
  return { finished: p("finished"), addressed: p("addressed"), thinking: p("thinking", 0) };
}
async function voiceOf(text) {
  const post = async (path, body) => {
    const r = await fetch(voicevox + path, { method: "POST", body, headers: { "content-type": "application/json", connection: "close" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error("voicevox " + r.status);
    return r;
  };
  const q = await (await post(`/audio_query?speaker=${speaker}&text=${encodeURIComponent(text)}`)).json();
  q.speedScale = speed;
  return Buffer.from(await (await post(`/synthesis?speaker=${speaker}`, JSON.stringify(q))).arrayBuffer());
}

// ---- 端末（最後につないだ 1 台だけ）
let device = null;
const tell = (m) => device?.write(`data: ${JSON.stringify(m)}\n\n`);
setInterval(() => device?.write(": alive\n\n"), 15000);
const fail = (what, e) => { log(what, e.message); tell({ type: "error", text: `${what}（${e.message}）` }); };

// ---- 読み上げ
let queue = [], epoch = 0, speaking = 0, making = null, audioId = Date.now();
const audios = new Map(), texts = new Map();
const isSpeaking = () => speaking && Date.now() - speaking < 60000;
const screen = []; // 画面に出した文と時刻
let maker = "kome"; // 声を作るところ。kome はブラウザの中、voicevox はこの機械の VOICEVOX
const hasVoicevox = () => fetch(voicevox + "/version", { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
let quiet = false; // 読み上げを止めているか。画面のボタンで変わる
/** 文字はすぐ画面に出し、声は後から同じ番号で送る。{ show } は画面にだけ出す */
const say = (...items) => {
  if (!device) return;
  for (let x of items) {
    if (quiet && typeof x === "string") x = { show: x, code: false, main: true };
    if ((x.show ?? x).trim()) screen.push({ time: Date.now(), text: x.show ?? x });
    if (screen.length > 300) screen.shift();
    if (typeof x !== "string") { tell({ type: "show", text: x.show, code: x.code, main: x.main }); continue; }
    texts.set(++audioId, x);
    if (texts.size > 1000) texts.delete(texts.keys().next().value);
    queue.push({ id: audioId, text: x }); tell({ type: "text", id: audioId, text: x });
  }
};
/** 利用者の話が続いているか。息つぎの間や、渡す前の言葉があるときも含む。この間は読み上げを待たせる */
const talking = () => isSpeaking() || hearing || segments.length > 0 || words !== "";
/** 読み残しを捨てて、どれを捨てたかを画面に知らせる（「続きを読む」で読み直せる） */
function drop() {
  const ids = [...(making ? [making] : []), ...queue.map((q) => q.id)];
  epoch++; queue = []; making = null;
  if (ids.length) tell({ type: "cut", ids });
}
(async () => {
  for (;;) {
    if (!queue.length || talking()) { await sleep(30); continue; }
    const { id, text } = queue.shift(), mine = epoch;
    if (maker === "kome") { tell({ type: "say", id, text, speed }); continue; }
    making = id;
    try {
      const bytes = await voiceOf(text);
      while (mine === epoch && talking()) await sleep(30);
      if (mine !== epoch) continue;
      audios.set(id, bytes);
      if (audios.size > 40) audios.delete(audios.keys().next().value);
      tell({ type: "say", id, text });
    } catch (e) { fail("声にできませんでした", e); }
    if (mine === epoch) making = null;
  }
})();

// ---- 画面に貼った画像と文章。ファイルに置き、次に渡す言葉に場所を付ける
const pasteDir = process.env.NORITO_PASTES || homedir() + "/.cache/norito/pastes";
const pastes = new Map(); let attached = [], pasteId = Date.now(); // 番号 → 場所と種類、まだ渡していない番号
try { for (const f of readdirSync(pasteDir)) if (/^\d+\.(png|jpeg|gif|webp|txt)$/.test(f) && Date.now() - statSync(`${pasteDir}/${f}`).mtimeMs > 7 * 86400e3) rmSync(`${pasteDir}/${f}`); } catch (e) { log("pastes", e.message); }
const listed = (ids) => ids.map((id) => ({ id, text: pastes.get(id).text }));
const tellPastes = () => tell({ type: "pastes", items: listed(attached) });
function attach(bytes, isText) {
  const type = isText ? bytes.length && "txt" : imageType(bytes);
  if (!type) return false;
  const path = `${pasteDir}/${++pasteId}.${type}`;
  writeFileSync(path, bytes, { mode: 0o600 });
  pastes.set(pasteId, { path, type, text: isText ? bytes.toString("utf8").slice(0, 300) : undefined }); attached.push(pasteId); tellPastes();
  return true;
}

// ---- 聞き取り → 言い終わりの判定 → 入力
let spoken = null, segment = null; // words を話した時刻と、今の一区切りの始まり
let hearing = false, words = "", segments = [], deadline = 0, addressed = true, lastReply = "";
let turn = false; // Claude が作業中か（フックで知る）
const [kind, ...place] = (process.env.NORITO_TERMINAL ?? "").split(" ");
const terminal = open({ kind, id: place.join(" ") }, () => turn);
/** 渡さなかった言葉。画面で押されたら渡す */
const ignored = new Map(); let ignoredId = Date.now();
function ignore(text, spoken) {
  ignored.set(++ignoredId, { text, spoken });
  if (ignored.size > 50) ignored.delete(ignored.keys().next().value);
  tell({ type: "ignored", id: ignoredId, text });
}
async function submit(text, spoken) {
  try {
    if (isStop(text)) { drop(); await terminal.keys("esc"); tell({ type: "sent", text: "（止めました）" }); return; }
    if (isNow(text)) { await now(); return; }
    const t = typed(text);
    if (!t) return;
    // 確認中に別の話を始めたら、確認は保留にして話を先に渡す
    if (pending) pending.done("hold");
    const queued = await terminal.working();
    const pasted = attached; attached = [];
    let ok = false;
    try { ok = await enter([voiceTag(spoken, screen, quiet), t, ...pasted.map((id) => `[${pastes.get(id).type === "txt" ? "文章" : "画像"} ${pastes.get(id).path}]`)].join(" ")); } // 目印は、端末で打ったものと見分けるため
    finally { if (!ok) attached = [...pasted, ...attached]; if (pasted.length) tellPastes(); }
    if (ok) tell({ type: "sent", text: t, queued, pastes: listed(pasted) });
  } catch (e) { fail("入力できませんでした", e); }
}
/** 作業中に渡した言葉はキューで待つ。それをすぐ渡すキー（chat:sendNow）を押す。
    コマンドの実行中なら裏に回して続き、文を書いている途中なら中断する */
async function now() {
  if (await terminal.working()) await terminal.keys("ctrl+x", "ctrl+s");
  tell({ type: "now" });
}
/** 端末に入力する。確認画面が閉じるまで少し待つ。閉じなければ false */
async function enter(text) {
  for (let i = 0; ; i++) {
    try { await terminal.prompt(text); return true; } catch (e) {
      if (!e.message.includes("agent_blocked")) throw e;
      if (i >= 10) { say("端末で確認待ちです。先にそちらで答えてください。"); return false; }
      await sleep(300);
    }
  }
}
(async () => {
  for (;;) {
    await sleep(30);
    if (segments.length) {
      let text;
      const { pcm, ...when } = segments.shift();
      hearing = true;
      try { text = await hear(pcm); } catch (e) { fail("聞き取れませんでした", e); continue; } finally { hearing = false; }
      if (!text) continue;
      if (pending) {
        const a = answer(text) ?? (isStop(text) ? "deny" : null);
        if (a) tell({ type: "heard", text });
        if (a === "deny") { pending.done("deny"); continue; }
        if (a) { say("許可は、画面のボタンでお願いします。"); continue; }
      }
      spoken = words ? { ...spoken, to: when.to } : when;
      words += text;
      tell({ type: "heard", text: words });
      if (isSpeaking()) continue;
      if (isStop(words)) { addressed = true; deadline = 0; continue; }
      try {
        const j = await judge(words);
        addressed = j.addressed >= 0.35;
        // 考えているだけなら渡さずに待ち、続きの言葉とつなげる
        const think = addressed && j.thinking >= 0.6;
        if (think) tell({ type: "waiting", text: words });
        deadline = Date.now() + (think ? 5000 : j.finished >= 0.5 ? 0 : j.finished >= 0.2 ? 1500 : 3500);
      } catch (e) { log("judge", e.message); addressed = true; deadline = Date.now() + 1500; }
      continue;
    }
    if (words && !isSpeaking() && Date.now() >= deadline) {
      const text = words; words = "";
      if (addressed) await submit(text, spoken); else ignore(text, spoken);
    }
  }
})();

// ---- フック
/** 端末で答えても、フックの接続は切れない（2.1.353 で確認）。確認画面が消えたことを、端末の様子で知る */
async function watchTerminal(ok) {
  const mine = pending;
  let shown = false;
  while (pending === mine) {
    await sleep(500);
    const blocked = await terminal.blocked().catch(() => shown);
    if (shown && !blocked) return ok("closed");
    shown ||= blocked;
  }
}
let pending = null, readers = new Map();
// 保留にした操作（番号 → 中身）と、後から許可した操作（中身の鍵 → 期限）。許可は同じ操作に 1 回だけ、10 分まで
const held = new Map(), approved = new Map();
let askId = Date.now();
const HOLD = "利用者はまだ答えていない（保留）。断られたのではない。この操作を別の方法で行わないこと。ほかに進められることがあれば進め、無ければ終わる。後で「[画面]」の付いた許可が届いたら、まったく同じ内容でもう一度実行する。";
const card = (a, isHeld) => tell({ type: "ask", id: a.id, tool: a.tool, text: a.text, held: isHeld });
/** 画面のボタン。待っている確認にも、保留にしたものにも使う */
async function press(id, allow) {
  if (pending?.id === id) { pending.done(allow ? "allow" : "deny"); return true; }
  const a = held.get(id);
  if (!a) return false;
  held.delete(id);
  if (allow) {
    approved.set(a.key, Date.now() + 600e3);
    const ok = await enter(`[画面] 保留にしていた操作を許可した。同じ内容でもう一度実行して。${a.tool}: ${typed(a.text).slice(0, 300)}`).catch((e) => { fail("入力できませんでした", e); return false; });
    if (!ok) { approved.delete(a.key); held.set(id, a); card(a, true); return true; }
  }
  tell({ type: "answered", id, text: allow ? "（保留の操作を許可）" : "（保留の操作をやめた）", busy: allow });
  return true;
}
async function hook(h, res) {
  const nothing = () => res.writeHead(200).end();
  if (h.agent_id) return nothing(); // サブエージェントの分は扱わない
  if (h.transcript_path) transcript = h.transcript_path;
  if (h.session_id && h.session_id !== session) { session = h.session_id; tellSpend(); tell({ type: "session" }); }
  if (h.hook_event_name === "SessionStart") return res.writeHead(200, { "content-type": "application/json" }).end(["startup", "resume"].includes(h.source) ? JSON.stringify({ systemMessage: "norito の画面: " + pageUrl() }) : "");
  if (h.hook_event_name === "UserPromptSubmit") { turn = true; return nothing(); }
  if (["Stop", "StopFailure", "Interrupt"].includes(h.hook_event_name)) turn = false;
  if (h.hook_event_name === "MessageDisplay") {
    nothing();
    if (!readers.has(h.message_id)) { readers.set(h.message_id, new Reader()); tell({ type: "message" }); } // 発言ごとに吹き出しを分ける
    say(...readers.get(h.message_id).push(h.delta ?? "", h.final, quiet));
    if (h.final) readers.delete(h.message_id);
    return;
  }
  if (h.hook_event_name === "Stop") { pending?.done("closed"); lastReply = h.last_assistant_message ?? ""; tell({ type: "done" }); return nothing(); }
  if (h.hook_event_name === "Notification") {
    if (h.notification_type === "permission_prompt" && !pending) say("端末で確認待ちです。");
    return nothing();
  }
  if (h.hook_event_name !== "PermissionRequest") return nothing();
  const reply = (decision) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }));
  const { text, key } = operation(h.tool_name, h.tool_input, h.cwd);
  const until = approved.get(key);
  approved.delete(key);
  log("permission", h.permission_mode, h.tool_name, until > Date.now() ? "approved" : "ask");
  if (until > Date.now()) return reply({ behavior: "allow" });
  if (!device || pending) return nothing(); // 端末の確認画面に任せる
  const a = { id: ++askId, tool: h.tool_name, text, key };
  const got = await new Promise((ok) => {
    pending = { ...a, done: ok };
    card(a, false);
    say("許可の確認です。画面を見てください。");
    res.on("close", () => ok("closed"));
    watchTerminal(ok);
    setTimeout(() => ok("hold"), 60000);
  });
  pending = null;
  log("permission answer", got);
  if (got === "hold") { held.set(a.id, a); card(a, true); return reply({ behavior: "deny", message: HOLD }); }
  tell({ type: "answered", id: a.id, text: { allow: "（許可）", deny: "（許可しない）", closed: "（端末で答えた）" }[got], busy: true });
  if (got === "closed") return;
  reply(got === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "利用者が断った" });
}

// ---- 前の会話。Claude Code の記録から読む
let transcript = "";
function past() {
  let text; try { text = readFileSync(transcript, "utf8"); } catch { return []; } // 始まったばかりで、まだ無い
  return history(text).map(({ files, ...x }) => (files ? { ...x, pastes: listed(files.map(known).filter(Boolean)) } : x));
}
/** 記録に出てくる貼ったもの。置き場所の中に残っているものだけ、番号を返す */
function known(path) {
  const [, id, type] = path.startsWith(pasteDir + "/") ? /^(\d+)\.(png|jpeg|gif|webp|txt)$/.exec(path.slice(pasteDir.length + 1)) ?? [] : [];
  if (!id || !existsSync(path)) return null;
  if (!pastes.has(+id)) pastes.set(+id, { path, type, text: type === "txt" ? readFileSync(path, "utf8").slice(0, 300) : undefined });
  return +id;
}

// ---- 受け口（127.0.0.1 だけ）
const files = { "/": ["index.html", "text/html; charset=utf-8"], "/mic.js": ["mic.js", "text/javascript"], "/voice.js": ["voice.js", "text/javascript"] };
for (const f of ["index.js", "mame-yomi.js", "matmul.js", "kome.wasm", "mame-yomi.lzma", "words.lzma", "voice.lzma"]) files["/kome/" + f] = ["kome/" + f, { js: "text/javascript", wasm: "application/wasm" }[f.split(".").pop()] ?? "application/octet-stream", "max-age=86400"];
async function body(req, max) {
  const parts = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw new Error("too large"); parts.push(c); }
  return Buffer.concat(parts);
}
/** 合言葉。初めは URL で受け取り、あとはブラウザが覚えたもの（Cookie）で見る。フックはヘッダーで送る */
const webKey = process.env.NORITO_WEB_KEY ?? "", cookie = "norito_" + port;
if (webKey.length < 20) throw new Error("NORITO_WEB_KEY がありません。nrt から起動してください");
const openedFile = (process.env.NORITO_STATE || homedir() + "/.local/state/norito") + "/opened"; // 最後に開かれた合言葉の印。中身は合言葉のハッシュ
const mark = createHash("sha256").update(webKey).digest("hex");
/** Claude Code の中に出す画面の URL。一度開いた後は、合言葉を出さない */
function pageUrl() {
  let seen = ""; try { seen = readFileSync(openedFile, "utf8"); } catch { /* まだ開いていない */ }
  return seen === mark ? `http://localhost:${port}/（別のブラウザで開くときは、端末で nrt url）` : `http://localhost:${port}/?key=${webKey}`;
}
const isKey = (s) => { const a = Buffer.from(s ?? ""), b = Buffer.from(webKey); return a.length === b.length && timingSafeEqual(a, b); };
const hasCookie = (req) => (req.headers.cookie ?? "").split(/;\s*/).some((c) => c.startsWith(cookie + "=") && isKey(c.slice(cookie.length + 1)));
http.createServer(async (req, res) => {
  const end = (code) => res.writeHead(code).end();
  try {
    // よそのページや、名前をすり替えたページから使わせない
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return end(403);
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/" && isKey(url.searchParams.get("key"))) {
      writeFileSync(openedFile, mark, { mode: 0o600 });
      return res.writeHead(303, { location: "/", "set-cookie": `${cookie}=${webKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
    }
    if (req.method === "POST" && url.pathname === "/hook" ? !isKey(req.headers["x-norito"]) : !hasCookie(req))
      return res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end('<!doctype html><meta name="viewport" content="width=device-width"><title>norito</title><p>合言葉の付いた URL から開いてください。端末で <code>nrt url</code> と打つと出ます。');
    if (req.method === "GET") {
      const f = files[url.pathname];
      if (f) return res.writeHead(200, { "content-type": f[1], "cache-control": f[2] ?? "no-store" }).end(readFileSync(here + "web/" + f[0]));
      if (url.pathname === "/api/voices") return res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ voicevox: await hasVoicevox() }));
      if (url.pathname === "/api/history") return res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(past()));
      if (url.pathname === "/api/spend") return res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(spend()));
      if (url.pathname === "/api/audio") {
        const b = audios.get(Number(url.searchParams.get("id")));
        return b ? res.writeHead(200, { "content-type": "audio/wav" }).end(b) : end(404);
      }
      if (url.pathname === "/api/image") {
        const p = pastes.get(Number(url.searchParams.get("id")));
        return p && p.type !== "txt" ? res.writeHead(200, { "content-type": "image/" + p.type, "x-content-type-options": "nosniff" }).end(readFileSync(p.path)) : end(404);
      }
      if (url.pathname === "/api/live") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        if (device) { tell({ type: "taken" }); device.end(); }
        device = res; speaking = 0; queue = []; log("device on");
        tell({ type: "ready" });
        tellSpend();
        tellPastes();
        for (const a of held.values()) card(a, true);
        if (pending) card(pending, false);
        res.on("close", () => { if (device === res) { device = null; queue = []; speaking = 0; words = ""; log("device off"); } });
        return;
      }
      return end(404);
    }
    if (req.method !== "POST" || !req.headers["x-norito"]) return end(403);
    if (url.pathname === "/hook") return await hook(JSON.parse(await body(req, 32e6)), res);
    if (url.pathname === "/api/start") {
      // 話し始めたら、読み残しは捨てる。話の途中（息つぎの後）なら、待たせている文なので残す
      if (!talking()) drop();
      speaking = Date.now();
      segment = { from: speaking, reading: texts.get(Number(url.searchParams.get("reading"))) };
      return end(204);
    }
    if (url.pathname === "/api/read") {
      const items = JSON.parse(await body(req, 1e5)).map((id) => ({ id, text: texts.get(id) })).filter((x) => x.text);
      queue.push(...items);
      return end(items.length ? 204 : 404);
    }
    if (url.pathname === "/api/attach") return end(attach(await body(req, 20e6), url.searchParams.get("kind") === "text") ? 204 : 415);
    if (url.pathname === "/api/detach") {
      const id = Number(url.searchParams.get("id"));
      if (!attached.includes(id)) return end(404);
      attached = attached.filter((x) => x !== id); rmSync(pastes.get(id).path, { force: true }); pastes.delete(id); tellPastes();
      return end(204);
    }
    if (url.pathname === "/api/voice") {
      const want = url.searchParams.get("name");
      if (want !== "kome" && !(want === "voicevox" && await hasVoicevox())) return end(409);
      maker = want; return end(204);
    }
    if (url.pathname === "/api/quiet") {
      quiet = url.searchParams.get("on") === "1";
      if (quiet) { epoch++; queue = []; making = null; } // 読み残しは捨てる。画面では読めるので cut は知らせない
      return end(204);
    }
    if (url.pathname === "/api/now") { await now(); return end(204); }
    if (url.pathname === "/api/answer") return end((await press(Number(url.searchParams.get("id")), url.searchParams.get("allow") === "1")) ? 204 : 404);
    if (url.pathname === "/api/pass") {
      const id = Number(url.searchParams.get("id")), it = ignored.get(id);
      if (!it) return end(404);
      ignored.delete(id); end(204);
      return await submit(it.text, it.spoken);
    }
    if (url.pathname === "/api/segment") {
      const pcm = await body(req, 2e6);
      speaking = 0;
      if (pcm.length >= 6400) segments.push({ pcm: pcm.subarray(0, pcm.length & ~1), from: Date.now(), ...segment, to: Date.now() });
      return end(204);
    }
    end(404);
  } catch (e) { log("request", e.message); if (!res.headersSent) end(500); }
}).listen(port, "127.0.0.1", () => log(`http://localhost:${port}/ ${terminal.name}`));
