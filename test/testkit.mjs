// サーバーを本当に動かすテストの共通部分。外の API と端末（tmux）は偽物に替える
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import net from "node:net";

export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
export async function until(what, f, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
    const x = await f();
    if (x) return x;
  }
  assert.fail("来なかった: " + what);
}
const freePort = () =>
  new Promise((ok) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
// 声の 1 バイト目で、聞き取れた言葉を決める。「、」で終わる言葉は、考えている途中と判定する
const WORDS = [
  "",
  "一つ目です。",
  "二つ目です。",
  "えっと、",
  "ストップ",
  "重なりの一。",
  "重なりの二。",
  "今のなし。",
];
const FAKE = `const real = fetch; globalThis.fetch = async (url, o) => {
  if (!String(url).startsWith("https://ai-gateway")) return real(url, o);
  const b = JSON.parse(o.body), json = (x) => new Response(JSON.stringify(x));
  if (String(url).includes("transcription")) { const c = Buffer.from(b.audio, "base64")[44]; if (c === 90) throw new DOMException("timed out", "TimeoutError"); if (c === 91) throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); if (c === 92) return new Response("busy", { status: 503 }); if (c === 93) return new Response("bad key", { status: 401 }); } // 失敗のまね
  if (String(url).includes("transcription")) { const ids = [...Buffer.from(b.audio, "base64").subarray(44)].filter((x, i, a) => x !== a[i - 1]); return json({ text: ids.map((x) => ${JSON.stringify(WORDS)}[x]).join("") + (ids.length > 1 ? "（聞き直し）" : "") }); }
  const thinking = JSON.parse(b.stateParts[0].text).user_words_so_far.endsWith("、") ? 1 : 0;
  return json({ answers: { finished: { probability: 1 }, addressed: { probability: 1 }, thinking: { probability: thinking } } });
};`;

/** 偽物に囲まれたサーバーと、その操作 */
export async function setup(t) {
  const dir = mkdtempSync(tmpdir() + "/nrt-"),
    port = await freePort(),
    key = "k".repeat(32),
    kids = [];
  t.after(() => {
    stream?.abort();
    for (const k of kids) k.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(dir + "/bin");
  mkdirSync(dir + "/sessions");
  mkdirSync(dir + "/pastes");
  writeFileSync(dir + "/key", "x");
  // 偽物の tmux。貼り付けた文と、押したキーを、送り先のペインと一緒に書き残す
  writeFileSync(
    dir + "/bin/tmux",
    `#!/bin/sh
case $1 in load-buffer) cat >"${dir}/buffer";; paste-buffer) printf '%s %s\\n' "$7" "$(cat "${dir}/buffer")" >>"${dir}/typed";; send-keys) echo "$3 <$4>" >>"${dir}/typed";; esac\n`,
    { mode: 0o755 },
  );
  // 偽物の、Mac の文字起こし。言葉の代わりに、声の 1 バイト目を返す。9 なら失敗し、8 なら途中で止まる
  writeFileSync(
    dir + "/hear",
    `#!${process.execPath}
let b = Buffer.alloc(0); const out = (x) => console.log(JSON.stringify(x)); out({ ready: true });
process.stdin.on("data", (c) => { b = Buffer.concat([b, c]); while (b.length >= 4 && b.length >= 4 + b.readUInt32LE()) { const n = b.readUInt32LE(), x = b[4]; b = b.subarray(4 + n); if (x === 8) process.exit(1); out(x === 9 ? { error: "だめ" } : { text: "手元の" + x + "。" }); } });\n`,
    { mode: 0o755 },
  );
  const typed = () => (existsSync(dir + "/typed") ? readFileSync(dir + "/typed", "utf8") : "");
  const start = () => {
    const p = spawn(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(FAKE),
        fileURLToPath(new URL("../src/server.mjs", import.meta.url)),
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          NRT_PORT: port,
          NRT_STATE: dir,
          NRT_WEB_KEY: key,
          HOME: dir,
          NRT_KEY_FILE: dir + "/key",
          NRT_PASTES: dir + "/pastes",
          NRT_HEAR: dir + "/hear",
        },
      },
    );
    kids.push(p);
    return p;
  };
  const claude = (client, pane, name) => {
    const p = spawn("sleep", ["60"]);
    kids.push(p);
    writeFileSync(
      `${dir}/sessions/${client}.json`,
      JSON.stringify({
        cwd: "/w/" + name,
        pid: p.pid,
        terminal: "tmux " + pane,
        env: { PATH: dir + "/bin:" + process.env.PATH },
      }),
    );
    return p;
  };
  const base = `http://127.0.0.1:${port}`,
    browser = {
      "x-nrt": "1",
      cookie: `nrt_${port}=${createHash("sha256")
        .update("browser " + key)
        .digest("base64url")}`,
    };
  const post = (path, body) => fetch(base + path, { method: "POST", headers: browser, body });
  const hook = (client, h) =>
    fetch(base + "/hook", {
      method: "POST",
      headers: { "x-nrt": key, "x-nrt-client": client },
      body: JSON.stringify(h),
    });
  const up = () =>
    until("サーバーの返事", () =>
      fetch(base + "/api/ping", { headers: { "x-nrt": key } }).then(
        (r) => r.ok,
        () => false,
      ),
    );
  let stream;
  const got = [];
  const connect = async () => {
    stream = new AbortController();
    got.length = 0;
    const r = await fetch(base + "/api/live", { headers: browser, signal: stream.signal });
    (async () => {
      let rest = "";
      for await (const c of r.body.pipeThrough(new TextDecoderStream())) {
        const parts = (rest + c).split("\n\n");
        rest = parts.pop();
        for (const x of parts) if (x.startsWith("data: ")) got.push(JSON.parse(x.slice(6)));
      }
    })().catch(() => {});
    await until("ready", () => got.find((m) => m.type === "ready"));
  };
  const last = (type) => got.findLast((m) => m.type === type),
    item = (client) => last("list")?.items.find((x) => x.client === client);
  let u = 0;
  const say = async (n, between) => {
    const id = ++u,
      shown = last("list")?.items.find((x) => x.current)?.client;
    await post(`/api/start?u=${id}&client=${shown}`);
    await between?.();
    await post("/api/segment?u=" + id, Buffer.alloc(8000, n));
  };
  const pick = async (client) => {
    assert.equal((await post("/api/select?client=" + client)).status, 204);
    await until("切り替え", () => item(client)?.current);
  };
  return {
    dir,
    port,
    key,
    kids,
    typed,
    start,
    claude,
    base,
    browser,
    post,
    hook,
    up,
    got,
    connect,
    disconnect: () => stream.abort(),
    last,
    item,
    say,
    pick,
  };
}

const HOOK = fileURLToPath(new URL("../plugin/hook.sh", import.meta.url));
/** 普段どおり起動した claude の偽物。「tmux」という名前の親の下で動き、頼まれたフックを本物と同じく子として実行する */
export async function natural(t, dir, home, pane) {
  mkdirSync(home + "/w", { recursive: true });
  if (!existsSync(home + "/tmux")) symlinkSync(process.execPath, home + "/tmux");
  writeFileSync(
    home + "/claude.mjs",
    `import { spawn } from "node:child_process"; import { createInterface } from "node:readline";
    console.log(JSON.stringify({ pid: process.pid }));
    createInterface({ input: process.stdin }).on("line", (l) => { const { id, args, h } = JSON.parse(l), p = spawn(...(args[0] === "sh" ? ["/bin/sh", ["-c", args[1]]] : [${JSON.stringify(HOOK)}, args]), { cwd: "${home}/w" }); let out = ""; p.stdout.on("data", (c) => { out += c; }); p.on("close", (code) => console.log(JSON.stringify({ id, code, out }))); p.stdin.end(JSON.stringify(h)); });`,
  );
  const env = { PATH: dir + "/bin:" + process.env.PATH, HOME: home, TMUX_PANE: pane, SECRET_TOKEN: "x" };
  const parent = spawn(
    home + "/tmux",
    [
      "-e",
      `require("child_process").spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(home + "/claude.mjs")}], { stdio: "inherit" })`,
    ],
    { env, stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = [];
  let rest = "",
    n = 0;
  parent.stdout.on("data", (c) => {
    const p = (rest + c).split("\n");
    rest = p.pop();
    lines.push(...p.map((x) => JSON.parse(x)));
  });
  const { pid } = await until("偽の claude", () => lines[0]);
  t.after(() => {
    for (const x of [pid, parent.pid])
      try {
        process.kill(x);
      } catch {
        /* もう終わっている */
      }
  });
  const fire = async (h, ...args) => {
    const id = ++n;
    parent.stdin.write(
      JSON.stringify({ id, args, h: { session_id: "s1", transcript_path: dir + "/t.jsonl", ...h } }) + "\n",
    );
    const r = await until("フックの終わり", () => lines.find((x) => x.id === id));
    assert.equal(r.code, 0);
    return args[0] === "sh" ? r.out : r.out && JSON.parse(r.out);
  };
  return { pid, fire };
}
