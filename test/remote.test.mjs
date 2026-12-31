// 別の機械の claude と話す。ssh だけを、同じ機械で中継を動かす偽物に替える
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { natural, setup, sleep, until } from "./testkit.mjs";

test("別の機械の claude と話し、切れたら端末に任せ、つなぎ直す", async (t) => {
  const { dir, kids, typed, start, claude, base, browser, post, up, got, connect, last, item, pick, say } =
    await setup(t);
  const far = dir + "/r",
    plain = far + "/.local/state/nrt/plain",
    nrt = fileURLToPath(new URL("../nrt", import.meta.url));
  mkdirSync(far + "/bin", { recursive: true });
  symlinkSync(nrt, far + "/bin/nrt");
  mkdirSync(dir + "/.config/nrt", { recursive: true });
  // 偽の ssh。終わると、向こうの入力が閉じる
  writeFileSync(
    dir + "/ssh",
    `#!${process.execPath}
    const fs = require("fs"), a = process.argv.slice(2);
    if (a.at(-2) === "evil") { // 壊れたものを送ってくる機械
      const o = (m) => console.log(JSON.stringify(m)); console.log("nrt-relay:2"); o(null); o([1]); o({ t: "hello", pasteDir: { toString: 1 } }); o({ t: "added", c: "p1", cwd: null, kind: "tmux" }); o({ t: "added", c: "x:1", kind: "tmux" });
      o({ t: "hook", n: 1, c: "p1", h: { hook_event_name: "MessageDisplay", message_id: "m", index: 5, delta: { a: 1 } } }); o({ t: "hook", n: 2, c: "p1", h: null }); o({ t: "result", n: 99 }); o({ t: "bye", why: { toString: 1 } });
      require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.t === "call") o({ t: "result", n: m.n, v: m.act === "select" || [null, 3, { ai: [null, { show: 1 }] }, { me: {}, files: [null] }] }); }).on("close", () => process.exit()); return;
    } console.log("ようこそ"); fs.appendFileSync("${dir}/calls", JSON.stringify(a.slice(a.indexOf("--"), -1)) + "\\n");
    const p = require("child_process").spawn("/bin/sh", ["-c", a.at(-1)], { stdio: ["pipe", "pipe", "inherit"], env: { HOME: "${far}", SHELL: "/bin/sh", PATH: "${far}/bin:${dirname(process.execPath)}:/usr/bin:/bin" } });
    process.stdin.pipe(p.stdin); p.stdout.pipe(process.stdout); p.on("exit", (c) => process.exit(c)); fs.writeFileSync("${dir}/link", process.pid + " " + p.pid);`,
    { mode: 0o755 },
  );
  Object.assign(process.env, { NRT_SSH: dir + "/ssh", NRT_REMOTE_WAIT: "300" });
  const remote = (...a) => spawnSync(nrt, ["remote", ...a], { env: { ...process.env, HOME: dir }, encoding: "utf8" });
  assert.equal(remote("add", "box", "-oProxyCommand=x").status, 1);
  assert.equal(remote("add", "box", "me@far").status, 0);
  const link = () =>
    readFileSync(dir + "/link", "utf8")
      .split(" ")
      .map(Number);
  const host = () => last("list")?.hosts.find((h) => h.name === "box");

  const { pid, fire } = await natural(t, dir, far, "%9");
  let me;
  assert.equal(await fire({ hook_event_name: "SessionStart", source: "startup" }, "register"), "");
  claude("aa", "%1", "app");
  const server = start();
  await up();
  await connect();
  const find = (head) => last("list")?.items.find((x) => x.client.startsWith(head))?.client;
  me = await until("別の機械の相手", () => find(`box:p${pid}.`));
  assert.equal(host().up, true);
  assert.equal(readFileSync(dir + "/calls", "utf8"), '["--","me@far"]\n');

  await pick(me);
  await say(1);
  await until("声が届く", () => /%9 .*一つ目です。[\s\S]*%9 <Enter>/.test(typed()));
  assert.doesNotMatch(typed(), /%1 /);
  assert.match(
    (await fire({ hook_event_name: "UserPromptSubmit", prompt: "[声 10:00:00〜10:00:01] やって" }, "register"))
      .hookSpecificOutput.additionalContext,
    /声で行われている/,
  );
  await until("作業中", () => item(me).working);
  await fire({
    hook_event_name: "MessageDisplay",
    message_id: "m",
    index: 0,
    delta: "~ 向こうの返事です。\n",
    final: true,
  });
  await until("返事", () => got.some((m) => m.type === "text" && m.text === "向こうの返事です。"));

  assert.equal(await fire({}, "sh", `echo "向こうの行" | ${nrt} line`), "向こうの行\n");
  await until("向こうのステータスライン", () => last("line")?.text === "向こうの行");
  await pick("aa");
  await until("相手を替えると消える", () => last("line").text === "");
  await pick(me);
  await until("戻すと出る", () => last("line").text === "向こうの行");

  const ls = {
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    cwd: far + "/w",
  };
  const asked = fire(ls, "wait"),
    ask = await until("確認の欄", () => last("ask"));
  await post(`/api/answer?id=${ask.id}&allow=1`);
  assert.equal((await asked).hookSpecificOutput.decision.behavior, "allow");

  // 貼ったものは向こうにも置き、向こうの場所を渡す。履歴の画像は、手元のものを出す
  assert.equal((await post("/api/attach?client=" + me, Buffer.from("89504e470d0a1a0a0000", "hex"))).status, 204);
  const { id } = await until("貼ったもの", () => last("pastes")?.items[0]),
    there = `${far}/.cache/nrt/pastes/${id}.png`;
  assert.ok(existsSync(there));
  await say(2);
  await until("場所が届く", () => typed().includes(`二つ目です。 [画像 ${there}]`));
  assert.equal(
    (await post(`/api/attach?client=${me}&name=${encodeURIComponent("../見積 [1].pdf")}`, Buffer.from("%PDF-"))).status,
    204,
  );
  await until("渡したファイル", () => last("pastes")?.items[0]?.name === ".._見積_1_.pdf");
  const sent = `${far}/.cache/nrt/pastes/${last("pastes").items[0].id}-.._見積_1_.pdf`;
  assert.equal(readFileSync(sent, "utf8"), "%PDF-");
  await say(2);
  await until("ファイルの場所が届く", () => typed().includes(`[ファイル ${sent}]`));
  assert.equal(
    (await fire({ ...ls, tool_name: "Read", tool_input: { file_path: there } }, "wait")).hookSpecificOutput.decision
      .behavior,
    "allow",
  );
  writeFileSync(
    far + "/t.jsonl",
    [`[声 1] 見て [画像 ${there}]`, `[声 1] これも [画像 ${dir}/pastes/${id}.png]`]
      .map((content) => JSON.stringify({ type: "user", message: { content } }))
      .join("\n"),
  );
  await fire({ hook_event_name: "Notification", transcript_path: far + "/t.jsonl" });
  const { items } = await (await fetch(base + "/api/history?client=" + me, { headers: browser })).json();
  assert.deepEqual(
    items.map((x) => x.pastes.map((p) => p.id)),
    [[id], []],
  );

  // 許可の確認中に切れたら、向こうの端末に戻す。つなぎ直したら、同じ相手を選び直す
  got.length = 0;
  const cut = fire(ls, "wait");
  await until("確認の欄", () => last("ask"));
  process.kill(link()[0]);
  assert.equal(await cut, "");
  await until("切れた知らせ", () => last("gone")?.cut);
  await until("切れた印", () => host()?.up === false);
  assert.equal(item(me), undefined);
  await until("向こうの片付け", () => !existsSync(plain + "/server"));
  await until("選び直す", () => item(me)?.current, 9000);
  assert.equal(typed().match(/一つ目です。/g).length, 1);

  // 中継が強制終了しても、残ったものを片付けてつなぎ直す。別の相手を選んでいたら、そのまま
  got.length = 0;
  const relay = Number(spawnSync("pgrep", ["-P", String(link()[0])], { encoding: "utf8" }).stdout.trim());
  process.kill(relay, "SIGKILL");
  await until("切れた知らせ", () => last("gone")?.cut);
  assert.ok(existsSync(plain + "/server"));
  await pick("aa");
  await until("つなぎ直す", () => item(me), 9000);
  assert.equal(item(me).current, false);
  assert.equal(item("aa").current, true);
  // 送り先を別の中継に取られたら譲り、その後つなぎ直す
  writeFileSync(plain + "/server", "");
  await until("譲る", () => host()?.up === false);
  await until("つなぎ直す", () => item(me), 9000);
  const second = spawnSync(nrt, ["relay"], { env: { ...process.env, HOME: far }, encoding: "utf8", input: "" });
  assert.match(second.stdout, /^nrt-relay:busy/); // 動いているものは上書きしない

  // 壊れたものが届いても、サーバーは落ちず、ほかの相手と話せる
  assert.equal(remote("add", "a&b", "x").status, 1);
  assert.equal(remote("add", "evil", "evil").status, 0);
  await pick(await until("壊れた機械の相手", () => find("evil:p1.")));
  await sleep(700);
  await pick("aa");
  await say(2);
  await until("ほかの相手に届く", () => /%1 .*二つ目です。/.test(typed()));
  assert.equal(remote("remove", "evil").status, 0);

  assert.equal(remote("remove", "box").status, 0);
  await until("一覧から消える", () => !host() && !item(me));
  await until("向こうの片付け", () => !existsSync(plain + "/server"));
  assert.deepEqual(readdirSync(plain), [String(pid)]);
  server.kill();
  assert.ok(kids.length);
});
