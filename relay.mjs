// 別の機械の側で動く中継。手元のサーバーが ssh で起動し、ssh と一緒に終わる。
// この機械の claude のフックを受けて手元に送り、手元の頼みで文字を打ち込む。判断はすべて手元で行う
import http from "node:http";
import net from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { Sessions, note } from "./sessions.mjs";
import { HELLO, VERSION, lines, send } from "./wire.mjs";

process.umask(0o077);
const base = homedir() + "/.local/state/nrt", plainDir = base + "/plain", serverFile = plainDir + "/server", socketFile = `${base}/relay-${process.pid}.sock`;
const pasteDir = homedir() + "/.cache/nrt/pastes", PASTE = /^\d+\.(png|jpeg|gif|webp|txt)$/;
const key = randomBytes(24).toString("base64url"), pointer = `url = "http://localhost/hook"\nunix-socket = "${socketFile}"\nheader = "x-nrt: ${key}"\n`;
const sessions = new Sessions(base + "/none", plainDir, { guard: () => mustOwn() }); // nrt claude で起動したものは扱わない
const out = (m) => send(process.stdout, m);
let beat = Date.now(), mine = null, leaving = false, count = 0;
const waiting = new Map(); // 手元の返事を待っているフック

/** 待たせているフックは、空の返事で端末の確認画面に戻す */
function leave(code = 0) {
  if (leaving) return; leaving = true;
  for (const res of waiting.values()) res.writeHead(200).end();
  try { if (statSync(socketFile).ino === mine) rmSync(socketFile); } catch { /* もう無い */ }
  if (own()) rmSync(serverFile, { force: true });
  setTimeout(() => process.exit(code), 200);
}
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => leave());
process.stdin.on("end", () => leave()).on("error", () => leave()); process.stdout.on("error", () => leave());
setInterval(() => { if (Date.now() - beat > 30000) leave(); }, 1000);

/** フックの送り先が、まだ自分か */
const own = () => { try { return readFileSync(serverFile, "utf8") === pointer; } catch { return false; } };
const mustOwn = () => { if (leaving || !own()) throw new Error("向こうで別の nrt が動き始めました"); };
function scan() {
  if (leaving) return;
  // ほぼ同時に始まった別の中継に送り先を書き換えられたら、譲る（フックは後のほうに届く）
  if (!own()) { out({ t: "bye", why: "向こうで別の nrt が動き始めました" }); return leave(3); }
  const { added, removed } = sessions.scan();
  for (const s of removed) out({ t: "removed", c: s.client });
  for (const s of added) out({ t: "added", c: s.client, cwd: s.cwd, born: s.born, kind: s.terminal.kind, name: s.terminal.name });
}

const DO = {
  prompt: (s, text) => s.terminal.prompt(String(text)),
  keys: (s, ...k) => s.terminal.keys(...k.filter((x) => /^(esc|enter|ctrl\+[a-z])$/.test(x))),
  blocked: (s) => s.terminal.blocked(),
  working: (s) => s.terminal.working(),
  past: (s) => s.past(),
  paste: (s, name, data) => {
    if (!PASTE.test(name)) throw new Error("ファイル名が違います");
    mkdirSync(pasteDir, { recursive: true }); writeFileSync(`${pasteDir}/${name}`, Buffer.from(data, "base64")); return `${pasteDir}/${name}`;
  },
};
async function call({ n, c, act, a }) {
  try {
    const s = sessions.get(c); if (!s) throw new Error("相手の Claude Code が終わっています");
    mustOwn();
    if (!Object.hasOwn(DO, act)) throw new Error("知らない頼みです: " + act);
    out({ t: "result", n, v: await DO[act](s, ...a) });
  } catch (e) { out({ t: "result", n, e: e.message }); }
}
lines(process.stdin, (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  beat = Date.now();
  if (m.t === "beat") out({ t: "beat" });
  if (m.t === "call") call(m);
  if (m.t === "reply") { const res = waiting.get(m.n); waiting.delete(m.n); if (m.v) res?.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(m.v)); else res?.writeHead(200).end(); }
}, () => leave(1));

const isKey = (s) => { const a = Buffer.from(s ?? ""), b = Buffer.from(key); return a.length === b.length && timingSafeEqual(a, b); };
const server = http.createServer(async (req, res) => {
  const end = (code) => res.writeHead(code).end();
  try {
    if (req.method !== "POST" || req.url !== "/hook" || !isKey(req.headers["x-nrt"])) return end(403);
    const parts = []; let size = 0; for await (const c of req) { if ((size += c.length) > 25e6) return end(413); parts.push(c); }
    const h = JSON.parse(Buffer.concat(parts)), c = "p" + req.headers["x-nrt-pid"];
    if (!h.hook_event_name) return end(Date.now() - beat < 15000 ? 200 : 503); // 許可の前の、生きているかの確認
    if (!sessions.get(c)) scan();
    const s = sessions.get(c); if (!s || leaving) return end(200);
    if (h.agent_id) return end(200); // サブエージェントの分は扱わない
    note(s, h);
    const n = ++count, answered = ["SessionStart", "UserPromptSubmit", "PermissionRequest"].includes(h.hook_event_name);
    if (answered) { waiting.set(n, res); res.on("close", () => { if (waiting.delete(n)) out({ t: "hookClosed", n }); }); } else end(200);
    out({ t: "hook", n, c, h });
  } catch { if (!res.headersSent) end(500); }
});

mkdirSync(plainDir, { recursive: true });
try { for (const f of readdirSync(pasteDir)) if (PASTE.test(f) && Date.now() - statSync(`${pasteDir}/${f}`).mtimeMs > 7 * 86400e3) rmSync(`${pasteDir}/${f}`); } catch { /* まだ無い */ }
/** つないでみて、誰かが答えるか */
const answers = (path) => new Promise((ok) => { const c = net.connect(path).on("connect", () => { c.destroy(); ok(true); }).on("error", () => ok(false)); });
// 動いているものがあれば譲る。返事の無いソケットは、前の中継やサーバーの残り
let old = ""; try { old = /^unix-socket = "(.*)"$/m.exec(readFileSync(serverFile, "utf8"))?.[1] ?? ""; } catch { /* 無い */ }
if (old && await answers(old)) { process.stdout.write(`${HELLO}busy\n`); process.exit(3); }
for (const f of readdirSync(base)) if (/^relay-\d+\.sock$/.test(f) && !await answers(`${base}/${f}`)) rmSync(`${base}/${f}`, { force: true });
server.on("error", (e) => { console.error(e.message); process.exit(1); }).listen(socketFile, () => {
  mine = statSync(socketFile).ino; writeFileSync(serverFile, pointer);
  process.stdout.write(`${HELLO}${VERSION}\n`); out({ t: "hello", pasteDir });
  scan(); setInterval(scan, 2000);
});
