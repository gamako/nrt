// 別の機械の側で動く中継。手元のサーバーが ssh で起動し、ssh と一緒に終わる。判断はすべて手元で行う。
// この機械で nrt のサーバーが動いていれば、それに客としてつなぎ、間の行をそのまま流す。いなければ、自分がこの機械の claude のフックを受ける
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { Far, sweep } from "./far.mjs";
import { Sessions, note } from "./sessions.mjs";
import { HELLO, VERSION, answers, holder, lines, send } from "./wire.mjs";

process.umask(0o077);
const base = homedir() + "/.local/state/nrt",
  plainDir = base + "/plain",
  serverFile = plainDir + "/server";
mkdirSync(plainDir, { recursive: true });
const quit = (word, code) => process.stdout.write(`${HELLO}${word}\n`, () => process.exit(code));

// 動いているものがあれば、上書きしない。返事の無いソケットは、前の中継やサーバーの残り
const before = where(),
  other = await holder(serverFile);
if (other && !other.relay) guest(other);
// ほかの中継なら譲る。手元の画面で「こちらで使う」を押したとき（take）は、送り先を書き換えて、相手に譲ってもらう
else if (other && process.argv[2] !== "take") quit("busy", 3);
else await relay();

/** 送り先のファイルの中身。初めに見たときから変わっていれば、その間にほかの nrt が動き始めた */
function where() {
  try {
    return readFileSync(serverFile, "utf8");
  } catch {
    return "";
  }
}
function guest({ path, key }) {
  const req = http.request({
    socketPath: path,
    path: "/api/guest",
    headers: { host: "localhost", "x-nrt": key, connection: "Upgrade", upgrade: "nrt" },
  });
  req
    .on("upgrade", (_, socket, head) => {
      const over = () => process.exit(0);
      for (const s of [process.stdin, process.stdout, socket]) s.on("error", over).on("close", over);
      process.stdin.on("end", over);
      socket.on("end", over);
      process.stdout.write(`${HELLO}${VERSION}\n`);
      process.stdout.write(head);
      socket.pipe(process.stdout);
      process.stdin.pipe(socket);
    })
    .on("response", () => quit("old", 3))
    .on("error", () => quit("busy", 3))
    .setTimeout(5000, () => quit("busy", 3))
    .end();
  req.on("upgrade", (_, socket) => socket.setTimeout(0));
}

async function relay() {
  const socketFile = `${base}/relay-${process.pid}.sock`,
    key = randomBytes(24).toString("base64url"),
    pointer = `url = "http://localhost/hook"\nunix-socket = "${socketFile}"\nheader = "x-nrt: ${key}"\n`;
  let mine = null,
    leaving = false;
  /** フックの送り先が、まだ自分か */
  const own = () => {
    try {
      return readFileSync(serverFile, "utf8") === pointer;
    } catch {
      return false;
    }
  };
  const mustOwn = () => {
    if (leaving || !own()) throw new Error("向こうで別の nrt が動き始めました");
  };
  const sessions = new Sessions(base + "/none", plainDir, { guard: mustOwn }); // nrt claude で起動したものは扱わない
  const far = new Far({ out: (m) => send(process.stdout, m), get: (c) => sessions.get(c), guard: mustOwn });

  function leave(code = 0) {
    if (leaving) return;
    leaving = true;
    far.close();
    try {
      if (statSync(socketFile).ino === mine) rmSync(socketFile);
    } catch {
      /* もう無い */
    }
    if (own()) rmSync(serverFile, { force: true });
    setTimeout(() => process.exit(code), 200);
  }
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => leave());
  process.stdin.on("end", () => leave()).on("error", () => leave());
  process.stdout.on("error", () => leave());
  setInterval(() => {
    if (Date.now() - far.beat > 30000) leave();
  }, 1000);
  function scan() {
    if (leaving) return;
    // サーバーが起動したか、ほかの中継に送り先を書き換えられたら、譲る（フックは後のほうに届く）
    if (!own()) {
      far.out({ t: "bye", why: "向こうで別の nrt が動き始めました" });
      return leave(3);
    }
    const { added, removed } = sessions.scan();
    for (const s of removed) far.removed(s);
    for (const s of added) far.added(s);
  }
  lines(
    process.stdin,
    (l) => far.take(l),
    () => leave(1),
  );

  const isKey = (s) => {
    const a = Buffer.from(s ?? ""),
      b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const server = http.createServer(async (req, res) => {
    const end = (code) => res.writeHead(code).end();
    try {
      if (req.method !== "POST" || req.url !== "/hook" || !isKey(req.headers["x-nrt"])) return end(403);
      const parts = [];
      let size = 0;
      for await (const c of req) {
        if ((size += c.length) > 25e6) return end(413);
        parts.push(c);
      }
      const h = JSON.parse(Buffer.concat(parts)),
        c = "p" + req.headers["x-nrt-pid"];
      if (!h.hook_event_name) return end(Date.now() - far.beat < 15000 ? 200 : 503); // 許可の前の、生きているかの確認
      if (!sessions.get(c)) scan();
      const s = sessions.get(c);
      if (!s || leaving) return end(200);
      if (h.agent_id) return end(200); // サブエージェントの分は扱わない
      note(s, h);
      const v = await far.hook(s, h, (cancel) => res.on("close", cancel));
      if (v) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
      else end(200);
    } catch {
      if (!res.headersSent) end(500);
    }
  });
  sweep();
  for (const f of readdirSync(base))
    if (/^relay-\d+\.sock$/.test(f) && !(await answers(`${base}/${f}`))) rmSync(`${base}/${f}`, { force: true });
  server
    .on("error", (e) => {
      console.error(e.message);
      process.exit(1);
    })
    .listen(socketFile, () => {
      mine = statSync(socketFile).ino;
      const now = where();
      if (now && now !== before) {
        rmSync(socketFile, { force: true });
        return quit("busy", 3);
      }
      writeFileSync(serverFile, pointer);
      process.stdout.write(`${HELLO}${VERSION}\n`);
      far.hello();
      scan();
      setInterval(scan, 2000);
    });
}
