// 普段どおり起動した claude を、本物の plugin/hook.sh でつなぐ。端末の道具だけ偽物にする
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ordered } from "../src/sessions.mjs";
import { natural, setup, sleep, until } from "./testkit.mjs";

test("返事の切れ端を順に並べ直し、欠けた分は待ちすぎない", async () => {
  const out = [],
    o = new Ordered((x) => out.push(x), 20);
  o.push(1, "b");
  o.push(0, "a");
  assert.deepEqual(out, ["a", "b"]);
  o.push(4, "e");
  o.push(3, "d");
  assert.equal(out.length, 2);
  await sleep(60);
  assert.deepEqual(out, ["a", "b", "d", "e"]);
});

test("版の番号は、どこも同じ", () => {
  const here = fileURLToPath(new URL("..", import.meta.url)),
    of = (f) => JSON.parse(readFileSync(here + f, "utf8")).version;
  const v = of("package.json");
  assert.match(v, /^\d+\.\d+\.\d+$/);
  assert.equal(of("package-lock.json"), v);
  assert.equal(of("plugin/.claude-plugin/plugin.json"), v);
  assert.equal(execFileSync(here + "nrt", ["--version"], { encoding: "utf8" }), `nrt ${v}\n`);
});

test("普段どおり起動した claude に、後からつなぐ", async (t) => {
  const { dir, port, key, typed, start, base, browser, post, up, got, connect, last, item, say, pick } = await setup(t);
  const { pid, fire } = await natural(t, dir, dir, "%7"),
    me = "p" + pid;
  const context = (r) => r && r.hookSpecificOutput?.additionalContext;

  const plain = dir + "/.local/state/nrt/plain";
  assert.equal(await fire({ hook_event_name: "SessionStart", source: "startup" }, "register"), ""); // サーバーがいなくても、黙って居場所を残す
  const saved = readFileSync(`${plain}/${pid}`, "utf8");
  assert.match(saved, /TMUX_PANE=%7/);
  assert.doesNotMatch(saved, /SECRET/);
  start();
  await up();
  await connect();
  await until("後から見つける", () => item(me));
  assert.equal(item(me).current, false); // 勝手には選ばない

  const ls = {
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    cwd: dir + "/w",
  };
  assert.equal(await fire(ls), ""); // 選んでいなければ、端末の確認に任せる
  await pick(me);
  await say(1);
  await until("声が届く", () => /%7 .*一つ目です。/.test(typed()));

  assert.equal(await fire({ hook_event_name: "UserPromptSubmit", prompt: "端末で打った" }, "register"), "");
  assert.match(
    context(await fire({ hook_event_name: "UserPromptSubmit", prompt: "[声 10:00:00〜10:00:01] やって" }, "register")),
    /声で行われている[\s\S]*AskUserQuestion/,
  );
  assert.equal(
    await fire({ hook_event_name: "UserPromptSubmit", prompt: "[声 10:00:02〜10:00:03] 次" }, "register"),
    "",
  ); // 2 回目は渡さない
  assert.match(
    context(await fire({ hook_event_name: "SessionStart", source: "compact" }, "register")),
    /声で行われている/,
  ); // 要約の後は入れ直す

  // ステータスライン。端末にはそのまま出し、画面には色とリンクを除いた文字を出す
  writeFileSync(
    dir + "/line.txt",
    '\x1b[32m[Opus]\x1b[0m "a\\b" 5h:\t9%\n\x1b]8;;https://example.com\x07二行目\x1b]8;;\x07\n',
  );
  const line = `cat ${dir}/line.txt | { ${fileURLToPath(new URL("../nrt", import.meta.url))} line || cat; }`;
  assert.equal(await fire({}, "sh", line), readFileSync(dir + "/line.txt", "utf8"));
  await until("ステータスライン", () => last("line")?.text === '[Opus] "a\\b" 5h: 9%\n二行目');

  got.length = 0;
  const asked = fire(ls),
    ask = await until("確認の欄", () => last("ask"));
  await post(`/api/answer?id=${ask.id}&allow=1`);
  assert.equal((await asked).hookSpecificOutput.decision.behavior, "allow");
  assert.equal(
    (await fire({ ...ls, tool_name: "Read", tool_input: { file_path: dir + "/pastes/1.png" } })).hookSpecificOutput
      .decision.behavior,
    "allow",
  );
  assert.equal(existsSync(plain + "/server"), true);
  assert.equal((await fetch(base + "/api/status", { headers: { "x-nrt": key } })).status, 200);

  const released = fire({ ...ls, tool_input: { command: "pwd" } });
  await until("許可待ち", () => item(me)?.ask);
  await fetch(base + "/api/live", { headers: browser, signal: AbortSignal.timeout(200) })
    .then((r) => r.body.cancel())
    .catch(() => {}); // 画面が離れたら、端末に戻す
  assert.equal(await released, "");

  process.kill(pid);
  await until("登録も消える", () => !existsSync(`${plain}/${pid}`));
  await fetch(base + "/api/stop", { method: "POST", headers: { "x-nrt": key } });
  await until("送り先も消える", () => !existsSync(plain + "/server"));
  assert.deepEqual(readdirSync(plain), []);
  assert.ok(port);
});
