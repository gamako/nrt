// サーバーを本当に動かして、2 つの Claude Code との間の声と返事の行き先を確かめる。外の API と端末（tmux）は偽物に替える
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import net from "node:net";

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(what, f, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const x = await f(); if (x) return x; }
  assert.fail("来なかった: " + what);
}
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
// 声の 1 バイト目で、聞き取れた言葉を決める。「、」で終わる言葉は、考えている途中と判定する
const WORDS = ["", "一つ目です。", "二つ目です。", "えっと、", "ストップ"];
const FAKE = `const real = fetch; globalThis.fetch = async (url, o) => {
  if (!String(url).startsWith("https://ai-gateway")) return real(url, o);
  const b = JSON.parse(o.body), json = (x) => new Response(JSON.stringify(x));
  if (String(url).includes("transcription")) return json({ text: ${JSON.stringify(WORDS)}[Buffer.from(b.audio, "base64")[44]] });
  const thinking = JSON.parse(b.stateParts[0].text).user_words_so_far.endsWith("、") ? 1 : 0;
  return json({ answers: { finished: { probability: 1 }, addressed: { probability: 1 }, thinking: { probability: thinking } } });
};`;

test("声は話し始めたときに選んでいた相手に届き、選んでいない相手の返事は印だけになる", async (t) => {
  const dir = mkdtempSync(tmpdir() + "/nrt-test-"), port = await freePort(), key = "k".repeat(32), kids = [];
  t.after(() => { for (const k of kids) k.kill(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(dir + "/bin"); mkdirSync(dir + "/sessions"); mkdirSync(dir + "/pastes"); writeFileSync(dir + "/key", "x");
  // 偽物の tmux。貼り付けた文と、押したキーを、送り先のペインと一緒に書き残す
  writeFileSync(dir + "/bin/tmux", `#!/bin/sh
case $1 in load-buffer) cat >"${dir}/buffer";; paste-buffer) printf '%s %s\\n' "$7" "$(cat "${dir}/buffer")" >>"${dir}/typed";; send-keys) echo "$3 <$4>" >>"${dir}/typed";; esac\n`, { mode: 0o755 });
  const typed = () => (existsSync(dir + "/typed") ? readFileSync(dir + "/typed", "utf8") : "");
  const start = () => { const p = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(FAKE), fileURLToPath(new URL("server.mjs", import.meta.url))], { stdio: "inherit", env: { ...process.env, NRT_PORT: port, NRT_STATE: dir, NRT_WEB_KEY: key, NRT_KEY_FILE: dir + "/key", NRT_PASTES: dir + "/pastes" } }); kids.push(p); return p; };
  const claude = (client, pane, name) => { const p = spawn("sleep", ["60"]); kids.push(p); writeFileSync(`${dir}/sessions/${client}.json`, JSON.stringify({ cwd: "/w/" + name, pid: p.pid, terminal: "tmux " + pane, env: { PATH: dir + "/bin:" + process.env.PATH } })); return p; };
  const base = `http://127.0.0.1:${port}`, browser = { "x-nrt": "1", cookie: `nrt_${port}=${key}` };
  const post = (path, body) => fetch(base + path, { method: "POST", headers: browser, body });
  const hook = (client, h) => fetch(base + "/hook", { method: "POST", headers: { "x-nrt": key, "x-nrt-client": client }, body: JSON.stringify(h) });
  const up = () => until("サーバーの返事", () => fetch(base + "/api/ping", { headers: { "x-nrt": key } }).then((r) => r.ok, () => false));
  let got = [], stream;
  const connect = async () => {
    stream = new AbortController(); got = [];
    const r = await fetch(base + "/api/live", { headers: browser, signal: stream.signal });
    (async () => { let rest = ""; for await (const c of r.body.pipeThrough(new TextDecoderStream())) { const parts = (rest + c).split("\n\n"); rest = parts.pop(); for (const x of parts) if (x.startsWith("data: ")) got.push(JSON.parse(x.slice(6))); } })().catch(() => {});
    await until("ready", () => got.find((m) => m.type === "ready"));
  };
  const last = (type) => got.findLast((m) => m.type === type), item = (client) => last("list")?.items.find((x) => x.client === client);
  const say = async (n, between) => { await post("/api/start"); await between?.(); await post("/api/segment", Buffer.alloc(8000, n)); };
  const pick = async (client) => { assert.equal((await post("/api/select?client=" + client)).status, 204); await until("切り替え", () => item(client)?.current); };

  const a = claude("aa", "%1", "app"), b = claude("bb", "%2", "lib");
  let server = start(); await up(); await connect();
  assert.equal((await fetch(base + "/api/ping", { headers: { "x-nrt": "違う".length + "x" } })).status, 401);
  await until("一覧", () => last("list")?.items.length === 2);
  assert.ok(last("list").items.every((x) => !x.current)); // 2 つあれば、勝手に選ばない
  await say(1); await until("相手がいない知らせ", () => last("nobody")); assert.equal(typed(), "");

  await pick("aa"); await say(1, () => pick("bb")); // 話している途中で切り替えても、元の相手に届く
  await until("一つ目", () => /%1 .*一つ目です。[\s\S]*%1 <Enter>/.test(typed())); assert.doesNotMatch(typed(), /%2/);

  await pick("aa"); await say(3); await until("考え中", () => last("waiting")); await pick("bb"); await say(2); // つなげずに、別々に届く
  await until("二つ目", () => /%2 .*二つ目です。/.test(typed())); assert.match(typed(), /%1 .*えっと、\n[\s\S]*%2 .*二つ目です。/);

  got.length = 0; // 選んでいない相手の返事は、画面にも声にも出ない
  await hook("aa", { hook_event_name: "UserPromptSubmit" }); await until("作業中", () => item("aa")?.working);
  await hook("aa", { hook_event_name: "MessageDisplay", message_id: "m", delta: "まだ書いている途中の文です。\n", final: false });
  assert.ok(!got.some((m) => ["text", "say", "show", "message"].includes(m.type)));
  await pick("aa"); await until("途中の文", () => got.some((m) => m.type === "show" && m.text === "まだ書いている途中の文です。")); // 切り替えると見える
  await pick("bb"); await hook("aa", { hook_event_name: "Stop", last_assistant_message: "x" }); await until("返事あり", () => item("aa")?.unread);
  await pick("aa"); assert.equal(item("aa").unread, false);

  await pick("bb"); got.length = 0;
  const asked = hook("aa", { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/w/app" });
  await until("許可待ちの印", () => item("aa")?.ask); assert.ok(!last("ask"));
  await pick("aa"); const ask = await until("確認の欄", () => last("ask"));
  assert.equal((await post(`/api/answer?id=${ask.id}&allow=1`)).status, 204);
  assert.equal((await (await asked).json()).hookSpecificOutput.decision.behavior, "allow");

  stream.abort(); server.kill(); await new Promise((ok) => server.on("exit", ok)); // サーバーだけ起動し直しても、一覧と選んだ相手が戻る
  server = start(); await up(); await connect(); await until("元の一覧", () => last("list")?.items.length === 2 && item("aa")?.current);

  a.kill(); await until("終わりの知らせ", () => last("gone")); await until("一覧から消える", () => last("list").items.length === 1);
  assert.equal(item("bb").current, false); assert.ok(!existsSync(dir + "/sessions/aa.json")); // 残った相手に、勝手に切り替えない
  b.kill(); await until("誰もいない", () => last("list").items.length === 0);
  claude("cc", "%3", "app"); await until("1 つだけなら選ぶ", () => item("cc")?.current);

  assert.equal((await fetch(base + "/api/stop", { method: "POST", headers: browser })).status, 401);
  assert.equal((await fetch(base + "/api/stop", { method: "POST", headers: { "x-nrt": key } })).status, 204);
  await until("止まる", () => server.exitCode === 0);
});
