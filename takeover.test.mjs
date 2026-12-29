// 1 つの機械の claude を、その機械の nrt と、別の機械の nrt が、ボタンで譲り合う。ssh だけを偽物に替える
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { natural, setup, sleep, until } from "./testkit.mjs";

test("別の機械の nrt と、ボタンで譲り合う", async (t) => {
  const near = await setup(t), far = await setup(t), nrt = fileURLToPath(new URL("nrt", import.meta.url)), { dir } = near;
  symlinkSync(nrt, far.dir + "/bin/nrt"); mkdirSync(dir + "/.config/nrt", { recursive: true }); writeFileSync(dir + "/.config/nrt/remotes.json", '{"box":"far"}');
  writeFileSync(dir + "/ssh", `#!${process.execPath}
    const p = require("child_process").spawn("/bin/sh", ["-c", process.argv.at(-1)], { stdio: ["pipe", "pipe", "inherit"], env: { HOME: "${far.dir}", SHELL: "/bin/sh", PATH: "${far.dir}/bin:${dirname(process.execPath)}:/usr/bin:/bin" } });
    process.stdin.pipe(p.stdin); p.stdout.pipe(process.stdout); p.on("exit", (c) => process.exit(c)); require("fs").writeFileSync("${dir}/link", String(process.pid));`, { mode: 0o755 });
  Object.assign(process.env, { NRT_SSH: dir + "/ssh", NRT_REMOTE_WAIT: "300" });
  const { pid, fire } = await natural(t, far.dir, far.dir, "%9"), me = "p" + pid;
  await fire({ hook_event_name: "SessionStart", source: "startup" }, "register");
  const server = far.start(); await far.up(); await far.connect(); await until("向こうの相手", () => far.item(me)); await far.pick(me);
  near.start(); await near.up(); await near.connect();
  const host = () => near.last("list")?.hosts[0], there = () => near.last("list")?.items.find((x) => x.client.startsWith(`box:${me}.`));

  // 押すまでは取らない
  await until("使用中の印", () => host()?.busy); await sleep(1200); assert.equal(there(), undefined); assert.equal(far.last("list").away, false); assert.ok(far.item(me));
  assert.equal((await near.post("/api/take?host=none")).status, 404);

  // こちらで使う。向こうで答えを待っていた許可の確認は、端末に戻る
  const ls = { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, cwd: far.dir + "/w" };
  const asked = fire(ls, "wait"); await until("向こうの確認の欄", () => far.last("ask"));
  await near.post("/api/take?host=box"); await until("こちらに移る", there); assert.equal(await asked, "");
  await until("向こうは譲る", () => far.last("list").away && !far.item(me)); assert.equal(far.last("gone").cut, "away"); assert.equal(host().busy, false);
  await near.pick(there().client); await near.say(1); await until("こちらの声が届く", () => /%9 .*一つ目です。/.test(far.typed()));
  await fire({ hook_event_name: "MessageDisplay", message_id: "m", index: 0, delta: "こちらへの返事です。\n", final: true }); await until("返事", () => near.got.some((m) => m.text === "こちらへの返事です。"));
  assert.ok(!far.got.some((m) => m.text === "こちらへの返事です。"));

  // 接続が一度切れても、取り返されていなければ、また使う
  process.kill(Number(readFileSync(dir + "/link", "utf8"))); await until("切れる", () => !host().up); await until("またつながる", () => there()?.current, 9000); await until("向こうはまた譲る", () => far.last("list").away);

  // 向こうで取り返す。選んでいた相手に戻り、こちらは自動では取らない
  await far.post("/api/take"); await until("向こうに戻る", () => far.item(me)?.current && !far.last("list").away); await until("こちらは譲る", () => host().busy && !there());
  await sleep(1200); assert.ok(far.item(me)); assert.equal(there(), undefined);
  await far.say(2); await until("向こうの声が届く", () => /%9 .*二つ目です。/.test(far.typed()));

  // 向こうのサーバーが終われば、押さなくてもつながる
  server.kill(); await until("押さなくてもつながる", there, 9000); assert.equal(host().busy, false);
});
