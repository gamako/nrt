// 1 つの機械の claude を、その機械の nrt と、別の機械の nrt が、1 つずつ選んで一緒に使う。ssh だけを偽物に替える
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { natural, setup, sleep, until } from "./testkit.mjs";

test("別の機械の nrt と、claude を 1 つずつ選んで使う", async (t) => {
  const near = await setup(t),
    far = await setup(t),
    nrt = fileURLToPath(new URL("../nrt", import.meta.url)),
    { dir } = near;
  symlinkSync(nrt, far.dir + "/bin/nrt");
  mkdirSync(dir + "/.config/nrt", { recursive: true });
  writeFileSync(dir + "/.config/nrt/remotes.json", '{"box":"far"}');
  writeFileSync(
    dir + "/ssh",
    `#!${process.execPath}
    const p = require("child_process").spawn("/bin/sh", ["-c", process.argv.at(-1)], { stdio: ["pipe", "pipe", "inherit"], env: { HOME: "${far.dir}", SHELL: "/bin/sh", PATH: "${far.dir}/bin:${dirname(process.execPath)}:/usr/bin:/bin" } });
    process.stdin.pipe(p.stdin); p.stdout.pipe(process.stdout); p.on("exit", (c) => process.exit(c)); require("fs").writeFileSync("${dir}/link", String(process.pid));`,
    { mode: 0o755 },
  );
  Object.assign(process.env, { NRT_SSH: dir + "/ssh", NRT_REMOTE_WAIT: "300" });
  const { pid, fire } = await natural(t, far.dir, far.dir, "%9"),
    me = "p" + pid,
    second = await natural(t, far.dir, far.dir, "%8"),
    two = "p" + second.pid;
  await Promise.all(
    [fire, second.fire].map((f) => f({ hook_event_name: "SessionStart", source: "startup" }, "register")),
  );
  far.claude("aa", "%1", "own"); // nrt claude で起動したものは、向こうだけのもの
  const server = far.start();
  await far.up();
  await far.connect();
  await until("向こうの相手", () => far.item(me));
  await far.pick(me);
  near.start();
  await near.up();
  await near.connect();
  const host = () => near.last("list")?.hosts[0],
    there = (c = me) => near.last("list")?.items.find((x) => x.client.startsWith(`box:${c}.`));
  const has = (w, x) => !!x?.current && !w.last("list").look; // 見ているだけではなく、使っている
  const take = (w, client) => w.post(`/api/select?take=1&client=${client}`),
    relayed = () => {
      try {
        return readFileSync(far.dir + "/.local/state/nrt/plain/server", "utf8").includes("/relay-");
      } catch {
        return false;
      }
    };

  // どちらの一覧にも全部が並ぶ。向こうが選んでいる相手は、押しただけでは移らない
  await until("こちらにも並ぶ", () => there()?.elsewhere && there(two));
  assert.equal(there(two).elsewhere, false);
  assert.equal(near.last("list").items.length, 2);
  assert.equal(host().busy, false);
  // 押すと、見るだけになる。文字は更新され、声・許可・言葉は届かない
  await near.pick(there().client);
  assert.ok(near.last("list").look && has(far, far.item(me)));
  near.got.splice(0, near.got.length - 1);
  await fire({ hook_event_name: "UserPromptSubmit", prompt: "[声 10:00:00〜10:00:01] 向こうの言葉" }, "register");
  await fire({ hook_event_name: "MessageDisplay", message_id: "v", index: 0, delta: "~ 見えるだけ。\n", final: true });
  await until(
    "言葉と返事が見える",
    () =>
      near.got.some((m) => m.type === "other" && m.text === "向こうの言葉") &&
      near.got.some((m) => m.type === "show" && m.text.trim() === "見えるだけ。"),
  );
  await sleep(100);
  assert.ok(!near.got.some((m) => m.type === "say" || m.type === "text"));
  assert.ok(far.got.some((m) => m.type === "text" && m.text === "見えるだけ。"));
  await near.say(1);
  await until("話せない知らせ", () => near.last("nobody"));
  assert.equal((await near.post("/api/type?client=" + there().client, "だめ")).status, 502);
  assert.equal((await near.post("/api/attach?client=" + there().client, "x")).status, 409);
  assert.equal(far.typed(), "");

  // 1 つだけ選ぶ。もう 1 つは向こうのまま。声と返事は、選んだ画面だけに届く
  await near.pick(there(two).client);
  await until("向こうの印", () => far.item(two).elsewhere);
  assert.ok(has(near, there(two)) && has(far, far.item(me)));
  await near.say(1);
  await until("こちらの声が届く", () => /一つ目です。/.test(far.typed()));
  await far.say(2);
  await until("それぞれに届く", () => /%8 .*一つ目です。/.test(far.typed()) && /%9 .*二つ目です。/.test(far.typed()));
  assert.doesNotMatch(far.typed(), /%8 .*二つ目|%9 .*一つ目/);
  const says = (f, id, delta) =>
      f({ hook_event_name: "MessageDisplay", message_id: id, index: 0, delta: "~ " + delta + "\n", final: true }),
    heard = (w, x) => w.got.some((m) => m.text === x);
  await Promise.all([says(second.fire, "m", "こちらへの返事です。"), says(fire, "n", "向こうへの返事です。")]);
  await until("返事", () => heard(near, "こちらへの返事です。") && heard(far, "向こうへの返事です。"));
  assert.ok(!heard(far, "こちらへの返事です。") && !heard(near, "向こうへの返事です。"));
  const spoke = { hook_event_name: "UserPromptSubmit", prompt: "[声 10:00:00〜10:00:01] やって" };
  assert.match(
    (await second.fire(spoke, "register")).hookSpecificOutput.additionalContext,
    /読みの辞書は利用者の手元の機械/,
  );

  // 許可の確認も、選んだ画面だけに出る
  const ls = {
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    cwd: far.dir + "/w",
  };
  let asked = second.fire(ls, "wait"),
    card = await until("こちらの確認の欄", () => near.last("ask"));
  assert.equal(far.last("ask"), undefined);
  await near.post(`/api/answer?id=${card.id}&allow=1`);
  assert.equal((await asked).hookSpecificOutput.decision.behavior, "allow");
  asked = fire(ls, "wait");
  card = await until("向こうの確認の欄", () => far.last("ask"));

  // 待っている間に移ると、端末の確認画面に戻る。前の相手は離れて空く
  assert.equal((await take(near, there().client)).status, 204);
  assert.equal(await asked, "");
  await until(
    "移る",
    () => has(near, there()) && far.item(me).elsewhere && far.item(me).current && far.last("list").look,
  );
  assert.ok(far.last("away"));
  assert.equal(far.last("gone"), undefined);
  await until("前の相手は空く", () => !far.item(two).elsewhere);
  await far.pick(two);
  // 話している途中で移ったら、その声は捨てる。すぐ取り返しても、後から届かない。見るだけの間は、読み直しも断る
  await take(far, me);
  await far.say(3, async () => {
    await take(near, there().client);
    await until("移る", () => far.last("list").look);
  });
  await take(far, me);
  await sleep(400);
  assert.doesNotMatch(far.typed(), /えっと/);
  await take(near, there().client);
  await until("移る", () => far.last("list").look);
  assert.equal((await far.post("/api/read", "[1]")).status, 409);
  await far.pick(two);
  // 取られた側が渡しそこねた言葉は、届かない
  assert.equal((await far.post("/api/type?client=" + me, "だめ")).status, 502);
  assert.doesNotMatch(far.typed(), /だめ/);

  // 保留にした許可は、保留にした画面に残る。ほかの画面に移っている間は、押しても渡らない。選び直せば渡せる
  near.got.splice(0, near.got.length - 1);
  asked = fire(ls, "wait");
  card = await until("こちらの確認の欄", () => near.last("ask"));
  assert.equal((await near.post("/api/type?client=" + there().client, "別の話")).status, 204);
  assert.equal((await asked).hookSpecificOutput.decision.behavior, "deny");
  await take(far, me);
  await until("向こうに移る", () => there().elsewhere);
  await near.post(`/api/answer?id=${card.id}&allow=1`);
  assert.doesNotMatch(far.typed(), /保留にしていた操作/);
  await take(near, there().client);
  await near.post(`/api/answer?id=${card.id}&allow=1`);
  await until("許可が渡る", () => /%9 \[画面\] 保留にしていた操作/.test(far.typed()));
  assert.equal((await fire(ls, "wait")).hookSpecificOutput.decision.behavior, "allow");

  // 許可を押すのと、移るのが重なったら、許可は使わずに端末に戻すか、先に押したほうが勝つ。どちらでも、移った後の答えは使わない
  near.got.splice(0, near.got.length - 1);
  asked = fire(ls, "wait");
  card = await until("こちらの確認の欄", () => near.last("ask"));
  await take(far, me);
  const late = near.post(`/api/answer?id=${card.id}&allow=1`);
  assert.equal(await asked, "");
  await late;
  await take(near, there().client);

  // こちらの許可待ちの間に、向こうが取り返す
  near.got.splice(0, near.got.length - 1);
  asked = fire(ls, "wait");
  await until("こちらの確認の欄", () => near.last("ask"));
  await take(far, me);
  assert.equal(await asked, "");
  await until("向こうに戻る", () => has(far, far.item(me)) && there().elsewhere && near.last("list").look);
  assert.equal((await near.post("/api/type?client=" + there().client, "だめ")).status, 502);

  // ほぼ同時に選んでも、1 つに決まり、両方の見え方が合う
  for (let i = 0; i < 12; i++) {
    await Promise.all(
      i % 2 ? [take(near, there().client), take(far, me)] : [take(far, me), take(near, there().client)],
    );
    await until(
      "1 つに決まる",
      () =>
        has(near, there()) !== has(far, far.item(me)) &&
        !!there().elsewhere === has(far, far.item(me)) &&
        !!far.item(me).elsewhere === has(near, there()),
    );
    await take(far, two);
    await until("いったん離れる", () => has(far, far.item(two)));
  }
  // 続けて別の相手を選んでも、最後のものだけを持つ
  await take(far, "aa");
  await Promise.all([take(near, there().client), take(near, there(two).client)]);
  await until(
    "最後の相手",
    () => has(near, there(two)) && !there().current && far.item(two).elsewhere && !far.item(me).elsewhere,
  );

  // 選べるかの返事を待つ間に、元の相手を押し直したら、元の相手のまま
  const [, again] = await Promise.all([
    take(near, there().client),
    near.post("/api/select?client=" + there(two).client),
  ]);
  assert.equal(again.status, 204);
  await sleep(300);
  assert.ok(has(near, there(two)) && !far.item(me).elsewhere && far.item(two).elsewhere);

  // いる機械で使わないことにしたら、別の機械の画面からも外れ、許可の確認も端末だけになる。戻せば、また並ぶ
  near.got.splice(0, near.got.length - 1);
  await take(near, there().client);
  await until("こちらで使う", () => has(near, there()));
  const place = encodeURIComponent(far.item(me).place);
  assert.equal((await far.post("/api/use?on=0&place=" + place)).status, 204);
  await until("こちらからも外れる", () => near.last("gone") && !there());
  assert.equal(await fire(ls, "wait"), "");
  assert.equal((await far.post("/api/use?on=1&place=" + place)).status, 204);
  await until("また並ぶ", () => there() && !there().elsewhere && far.item(me));
  await take(near, there(two).client);
  await until("選び直す", () => has(near, there(two)));

  // 切れたら空く。向こうは自動では選ばず、こちらはつなぎ直して選び直す
  const cut = () => process.kill(Number(readFileSync(dir + "/link", "utf8")));
  cut();
  await until("切れて空く", () => !far.item(two).elsewhere && !host().up);
  assert.equal(far.item(two).current, false);
  await until("選び直す", () => has(near, there(two)), 9000);
  // 切れている間に向こうが選んだら、取り返さない
  cut();
  await until("切れて空く", () => !far.item(two).elsewhere && !host().up);
  await far.pick(two);
  await until("見るだけになる", () => there(two)?.elsewhere && there(two).current && near.last("list").look, 9000);
  assert.ok(has(far, far.item(two)));
  // 見ている相手が空いても、押すまでは使わない
  await far.pick("aa");
  await until("空く", () => !there(two).elsewhere);
  await sleep(200);
  assert.ok(near.last("list").look && !far.item(two).elsewhere);
  await near.pick(there(two).client);
  await until("使う", () => has(near, there(two)) && far.item(two).elsewhere);
  await take(far, two);
  await until("向こうに戻る", () => near.last("list").look);

  // 客が黙り込んでも、普段の claude を長く待たせない
  const [, inner] = [
    0,
    spawnSync("pgrep", ["-P", readFileSync(dir + "/link", "utf8")], { encoding: "utf8" }).stdout.trim(),
  ];
  process.kill(Number(inner), "SIGSTOP");
  const from = Date.now();
  await fire({ hook_event_name: "UserPromptSubmit", prompt: "端末から" }, "register");
  assert.equal(await fire(ls, "wait"), "");
  assert.ok(Date.now() - from < 6000);
  process.kill(Number(inner), "SIGCONT");

  // 向こうのサーバーが終われば、中継が直接受ける。また起動すれば、客に戻る
  server.kill();
  await until("直接つながる", () => there()?.elsewhere === false && relayed(), 9000);
  await near.pick(there().client);
  await says(fire, "o", "直接の返事です。");
  await until("返事", () => heard(near, "直接の返事です。"));
  far.disconnect();
  far.start();
  await far.up();
  await far.connect();
  await until("客に戻って、選び直す", () => has(near, there()) && far.item(me)?.elsewhere, 9000);
  assert.ok(!relayed());

  assert.equal((await near.post("/api/take?host=none")).status, 404);
});

test("中継同士は、ボタンでまとめて譲り合う", async (t) => {
  const { dir } = await setup(t),
    relay = (...a) => {
      const p = spawn(process.execPath, [fileURLToPath(new URL("../src/relay.mjs", import.meta.url)), ...a], {
        env: { ...process.env, HOME: dir },
        stdio: ["pipe", "pipe", "inherit"],
      });
      p.out = "";
      p.stdout.on("data", (c) => {
        p.out += c;
      });
      t.after(() => p.kill());
      return p;
    };
  const first = relay();
  await until("つながる", () => first.out.includes('"hello"'));
  const second = relay();
  await until("使用中", () => second.out === "nrt-relay:busy\n");
  const third = relay("take");
  await until("取る", () => third.out.includes('"hello"'));
  await until("譲る", () => first.out.includes('"bye"'));
  await until("終わる", () => first.exitCode === 3);
  // 客を受けられない古いサーバーには、つながない
  third.kill();
  await until("片付け", () => !existsSync(dir + "/.local/state/nrt/plain/server"));
  const old = http.createServer((q, r) => r.writeHead(403).end()).listen(dir + "/old.sock");
  t.after(() => old.close());
  writeFileSync(dir + "/.local/state/nrt/plain/server", `unix-socket = "${dir}/old.sock"\nheader = "x-nrt: k"\n`);
  const fourth = relay("take");
  await until("版が合わない", () => fourth.out === "nrt-relay:old\n");
});
