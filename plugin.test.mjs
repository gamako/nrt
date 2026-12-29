// 普段どおり起動した claude を、本物の plugin/hook.sh でつなぐ。端末の道具だけ偽物にする
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ordered } from "./sessions.mjs";
import { setup, sleep, until } from "./testkit.mjs";
const HOOK = fileURLToPath(new URL("plugin/hook.sh", import.meta.url));

test("返事の切れ端を順に並べ直し、欠けた分は待ちすぎない", async () => {
  const out = [], o = new Ordered((x) => out.push(x), 20);
  o.push(1, "b"); o.push(0, "a"); assert.deepEqual(out, ["a", "b"]);
  o.push(4, "e"); o.push(3, "d"); assert.equal(out.length, 2); await sleep(60); assert.deepEqual(out, ["a", "b", "d", "e"]);
});

test("普段どおり起動した claude に、後からつなぐ", async (t) => {
  const { dir, port, key, kids, typed, start, base, browser, post, up, got, connect, last, item, say, pick } = await setup(t);
  // 偽の claude。「tmux」という名前の親の下で動き、頼まれたフックを本物と同じく子として実行する
  symlinkSync(process.execPath, dir + "/tmux"); mkdirSync(dir + "/w");
  writeFileSync(dir + "/claude.mjs", `import { spawn } from "node:child_process"; import { createInterface } from "node:readline";
    console.log(JSON.stringify({ pid: process.pid }));
    createInterface({ input: process.stdin }).on("line", (l) => { const { id, args, h } = JSON.parse(l), p = spawn(${JSON.stringify(HOOK)}, args, { cwd: "${dir}/w" }); let out = ""; p.stdout.on("data", (c) => { out += c; }); p.on("close", (code) => console.log(JSON.stringify({ id, code, out }))); p.stdin.end(JSON.stringify(h)); });`);
  const env = { PATH: dir + "/bin:" + process.env.PATH, HOME: dir, TMUX_PANE: "%7", SECRET_TOKEN: "x" };
  const parent = spawn(dir + "/tmux", ["-e", `require("child_process").spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(dir + "/claude.mjs")}], { stdio: "inherit" })`], { env, stdio: ["pipe", "pipe", "inherit"] }); kids.push(parent);
  const lines = []; let rest = ""; parent.stdout.on("data", (c) => { const p = (rest + c).split("\n"); rest = p.pop(); lines.push(...p.map((x) => JSON.parse(x))); });
  const { pid } = await until("偽の claude", () => lines[0]), me = "p" + pid; let n = 0;
  t.after(() => { try { process.kill(pid); } catch { /* もう終わっている */ } });
  const fire = async (h, ...args) => { const id = ++n; parent.stdin.write(JSON.stringify({ id, args, h: { session_id: "s1", transcript_path: dir + "/t.jsonl", ...h } }) + "\n"); const r = await until("フックの終わり", () => lines.find((x) => x.id === id)); assert.equal(r.code, 0); return r.out && JSON.parse(r.out); };
  const context = (r) => r && r.hookSpecificOutput?.additionalContext;

  const plain = dir + "/.local/state/nrt/plain";
  assert.equal(await fire({ hook_event_name: "SessionStart", source: "startup" }, "register"), ""); // サーバーがいなくても、黙って居場所を残す
  const saved = readFileSync(`${plain}/${pid}`, "utf8"); assert.match(saved, /TMUX_PANE=%7/); assert.doesNotMatch(saved, /SECRET/);
  start(); await up(); await connect(); await until("後から見つける", () => item(me)); assert.equal(item(me).current, false); // 勝手には選ばない

  const ls = { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, cwd: dir + "/w" };
  assert.equal(await fire(ls), ""); // 選んでいなければ、端末の確認に任せる
  await pick(me); await say(1); await until("声が届く", () => /%7 .*一つ目です。/.test(typed()));

  assert.equal(await fire({ hook_event_name: "UserPromptSubmit", prompt: "端末で打った" }, "register"), "");
  assert.match(context(await fire({ hook_event_name: "UserPromptSubmit", prompt: "[声 10:00:00〜10:00:01] やって" }, "register")), /声で行われている[\s\S]*AskUserQuestion/);
  assert.equal(await fire({ hook_event_name: "UserPromptSubmit", prompt: "[声 10:00:02〜10:00:03] 次" }, "register"), ""); // 2 回目は渡さない
  assert.match(context(await fire({ hook_event_name: "SessionStart", source: "compact" }, "register")), /声で行われている/); // 要約の後は入れ直す

  got.length = 0;
  const asked = fire(ls), ask = await until("確認の欄", () => last("ask")); await post(`/api/answer?id=${ask.id}&allow=1`);
  assert.equal((await asked).hookSpecificOutput.decision.behavior, "allow");
  assert.equal((await fire({ ...ls, tool_name: "Read", tool_input: { file_path: dir + "/pastes/1.png" } })).hookSpecificOutput.decision.behavior, "allow");
  assert.equal(existsSync(plain + "/server"), true); assert.equal((await fetch(base + "/api/status", { headers: { "x-nrt": key } })).status, 200);

  const released = fire({ ...ls, tool_input: { command: "pwd" } }); await until("許可待ち", () => item(me)?.ask);
  await fetch(base + "/api/live", { headers: browser, signal: AbortSignal.timeout(200) }).then((r) => r.body.cancel()).catch(() => {}); // 画面が離れたら、端末に戻す
  assert.equal(await released, "");

  process.kill(pid); await until("登録も消える", () => !existsSync(`${plain}/${pid}`));
  await fetch(base + "/api/stop", { method: "POST", headers: { "x-nrt": key } }); await until("送り先も消える", () => !existsSync(plain + "/server"));
  assert.deepEqual(readdirSync(plain), []); assert.ok(port);
});
