// 2 つの Claude Code との間の、声と返事の行き先を確かめる
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setup, sleep, until } from "./testkit.mjs";

test("声は話し始めたときに選んでいた相手に届き、選んでいない相手の返事は印だけになる", async (t) => {
  const {
    dir,
    key,
    port,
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
    disconnect,
    last,
    item,
    say,
    pick,
  } = await setup(t);
  const a = claude("aa", "%1", "app"),
    b = claude("bb", "%2", "lib");
  let server = start();
  await up();
  await connect();
  assert.equal((await fetch(base + "/api/ping", { headers: { "x-nrt": "違う".length + "x" } })).status, 401);
  await until("一覧", () => last("list")?.items.length === 2);
  assert.ok(last("list").items.every((x) => !x.current)); // 2 つあれば、勝手に選ばない
  await say(1);
  await until("相手がいない知らせ", () => last("nobody"));
  assert.equal(typed(), "");

  await pick("aa");
  await say(1, () => pick("bb")); // 話している途中で切り替えても、元の相手に届く
  await until("一つ目", () => /%1 .*一つ目です。[\s\S]*%1 <Enter>/.test(typed()));
  assert.doesNotMatch(typed(), /%2/);

  // 2 つの話が重なっても、それぞれの相手に届く。始まりを知らない声は、誰にも渡さない
  await post("/api/start?u=x&client=aa");
  await post("/api/start?u=y&client=bb");
  await post("/api/segment?u=x", Buffer.alloc(8000, 5));
  await post("/api/segment?u=y", Buffer.alloc(8000, 6));
  await until("重なった話", () => /%1 .*重なりの一。/.test(typed()) && /%2 .*重なりの二。/.test(typed()));
  assert.equal((await post("/api/segment?u=x", Buffer.alloc(8000, 5))).status, 409);
  assert.equal(
    (await fetch(base + "/hook", { method: "POST", headers: { "x-nrt": browser.cookie.split("=")[1] }, body: "{}" }))
      .status,
    401,
  ); // 画面用の Cookie では、フックになれない

  await pick("aa");
  await say(3);
  await until("考え中", () => last("waiting"));
  await pick("bb");
  await say(2); // つなげずに、別々に届く
  await until("二つ目", () => /%2 .*二つ目です。/.test(typed()));
  assert.match(typed(), /%1 .*えっと、\n[\s\S]*%2 .*二つ目です。/);

  got.length = 0; // 選んでいない相手の返事は、画面にも声にも出ない
  await hook("aa", { hook_event_name: "UserPromptSubmit" });
  await until("作業中", () => item("aa")?.working);
  await hook("aa", {
    hook_event_name: "MessageDisplay",
    message_id: "m",
    delta: "~ まだ書いている途中の文です。\n",
    final: false,
  });
  assert.ok(!got.some((m) => ["text", "say", "show", "message"].includes(m.type)));
  await pick("aa");
  await until("途中の文", () => got.some((m) => m.type === "show" && m.text === "まだ書いている途中の文です。")); // 切り替えると見える
  await pick("bb");
  await hook("aa", { hook_event_name: "Stop", last_assistant_message: "x" });
  await until("返事あり", () => item("aa")?.unread);
  await pick("aa");
  assert.equal(item("aa").unread, false);

  // 文字で打ったものは、目印を付けずに渡す。声なら止める言葉も、そのまま渡す
  assert.equal((await post("/api/type?client=aa", "/compact 短く\n二行目")).status, 204);
  await until("打った文字", () => typed().includes("%1 /compact 短く 二行目\n"));
  assert.equal((await post("/api/type?client=aa", "ストップ")).status, 204);
  await until("打った言葉", () => typed().includes("%1 ストップ\n"));
  assert.equal((await post("/api/type?client=zz", "x")).status, 409);
  assert.equal((await post("/api/type?client=aa", " ")).status, 502); // 文字も添付も無い
  await post("/api/attach?client=aa&name=a.csv", "1,2");
  assert.equal((await post("/api/type?client=aa", "")).status, 204);
  await until("添付だけ", () => /%1 \[ファイル \S+-a\.csv\]\n/.test(typed()));
  await until(
    "添付だけの表示",
    () => last("sent")?.text === "" && last("sent").pastes[0].name === "a.csv" && last("pastes").items.length === 0,
  );

  // 渡す前の言葉は、声でも、画面のボタンでも捨てられる。後の言葉にはつながらない
  const count = (type) => got.filter((m) => m.type === type).length,
    more = (what, type, n) => until(what, () => count(type) === n + 1);
  const before = typed().length,
    waits = count("waiting"),
    sents = count("sent");
  await say(3);
  await more("考え中", "waiting", waits);
  await say(7);
  await more("声で取り消し", "cancelled", 0);
  await say(3);
  await more("もう一度考え中", "waiting", waits + 1);
  assert.equal((await post("/api/cancel")).status, 204);
  await more("ボタンで取り消し", "cancelled", 1);
  await say(1);
  await more("次の言葉", "sent", sents);
  assert.equal(last("sent").text, "一つ目です。");
  assert.ok(!/えっと|今のなし/.test(typed().slice(before)));

  // 息つぎで分かれた言葉は、つなげて全体を聞き直す。話している途中の声は、画面に出すだけで渡さない
  const plain = count("sent");
  await say(3);
  await more("続きを待つ", "waiting", waits + 2);
  await say(1);
  await more("つなげただけの言葉", "sent", plain);
  assert.equal(last("sent").text, "えっと、一つ目です。"); // 「節約」では聞き直さない
  await post("/api/careful?on=1");
  const sents2 = count("sent");
  await say(3);
  await more("続きを待つ", "waiting", waits + 3);
  await say(1);
  await more("聞き直した言葉", "sent", sents2);
  assert.equal(last("sent").text, "えっと、一つ目です。（聞き直し）");
  await post("/api/start?u=long&client=aa");
  await post("/api/partial?u=long", Buffer.alloc(40000, 2));
  await until("途中の言葉", () => last("heard").text === "二つ目です。");
  await post("/api/partial?u=nobody", Buffer.alloc(40000, 1));
  await post("/api/cancel");
  await more("途中で取り消し", "cancelled", 2);
  assert.equal(count("sent"), sents2 + 1);
  assert.equal(last("heard").text, "二つ目です。");

  // 「この Mac で」は、手元のプログラムだけで文字にする。失敗しても外には送らず、次の声からまた使える
  await post("/api/careful?on=mac");
  let mac = count("sent");
  await say(1);
  await more("手元の言葉", "sent", mac);
  assert.equal(last("sent").text, "手元の1。");
  for (const bad of [9, 8]) {
    const errors = count("error");
    mac = count("sent");
    await say(bad);
    await more("失敗の知らせ", "error", errors);
    await say(2);
    await more("次の言葉", "sent", mac);
    assert.equal(last("sent").text, "手元の2。");
  }
  // 判定も手元でするなら、外には何も送らない（鍵が無いときも同じ）
  await post("/api/judge?by=shape");
  const free = readFileSync(dir + "/spend.jsonl", "utf8");
  mac = count("sent");
  await say(1);
  await more("手元だけ", "sent", mac);
  await post("/api/judge?by=jev");
  rmSync(dir + "/key");
  await post("/api/careful?on=0");
  mac = count("sent");
  await say(2);
  await more("鍵なし", "sent", mac);
  assert.equal(last("sent").text, "手元の2。");
  assert.equal(readFileSync(dir + "/spend.jsonl", "utf8"), free);
  writeFileSync(dir + "/key", "x");
  await post("/api/careful?on=0");
  mac = count("sent");
  await say(1);
  await more("外で聞き取る", "sent", mac);
  assert.equal(last("sent").text, "一つ目です。");

  // 読みがなと読みの辞書は、声にだけ効く。辞書は、書き足した次の文から効く
  const reads = count("say");
  mkdirSync(dir + "/.config/nrt", { recursive: true });
  writeFileSync(dir + "/.config/nrt/yomi.txt", "nrt=のりと\n");
  await hook("aa", {
    hook_event_name: "MessageDisplay",
    message_id: "y1",
    index: 0,
    delta: "~ これは nrt と{東雲|しののめ}さんの話です。\n",
    final: true,
  });
  await more("読みを変えた声", "say", reads);
  assert.equal(last("text").text, "これは nrt と東雲さんの話です。");
  assert.equal(last("say").text, "これは のりと としののめさんの話です。");
  await post("/api/read", JSON.stringify([last("say").id]));
  await more("読み直し", "say", reads + 1);
  assert.equal(last("say").text, "これは のりと としののめさんの話です。");

  // 聞き取りの失敗は、原因で言い分ける。次の声は普通に届く
  for (const [n, re] of [
    [90, /返事がありません/],
    [91, /つながりません/],
    [92, /一時的に使えません/],
    [93, /聞き取れませんでした（transcription 401/],
  ]) {
    const errors = count("error");
    await say(n);
    await until("失敗の知らせ " + n, () => count("error") > errors);
    assert.match(last("error").text, re);
  }
  const afterErrors = count("sent");
  await say(1);
  await more("失敗の後の声", "sent", afterErrors);

  // 読み上げの出来事を、専用の合言葉を持つほかのアプリに知らせる。聞いている相手がいることは、画面にも伝わる
  const speechKey = readFileSync(dir + "/speech-header", "utf8")
      .trim()
      .slice(7),
    ear = (path, k = speechKey) =>
      new Promise((ok, no) =>
        http
          .get({ socketPath: dir + "/server.sock", path, headers: { host: "localhost", "x-nrt": k } }, ok)
          .on("error", no),
      );
  const code = async (path, k) => {
      const r = await ear(path, k);
      r.destroy();
      return r.statusCode;
    },
    listen = async () => {
      const r = await ear("/api/speech-events"),
        l = { all: "", stop: () => r.destroy() };
      r.on("error", () => {})
        .setEncoding("utf8")
        .on("data", (c) => {
          l.all += c;
        });
      await until("hello", () => l.all === 'event: hello\ndata: {"v":1}\n\n');
      l.all = "";
      return l;
    };
  assert.equal(await code("/api/speech-events", key), 401);
  assert.equal(await code("/api/audio?play=1", key), 401);
  assert.equal(await code("/api/list"), 401);
  assert.equal(await code("/api/ping"), 401);

  // ほかの端末からは、nrt tailscale で決めた名前で来たものだけを受ける。合言葉も要る
  const from = (host, path = "/", cookie) =>
    new Promise((ok, no) =>
      http
        .get({ port, host: "127.0.0.1", path, headers: { host, ...(cookie && { cookie }) } }, (r) => {
          r.destroy();
          ok(r);
        })
        .on("error", no),
    );
  const away = "mac.example.ts.net:8790";
  assert.equal((await from(away, "/?key=" + key)).statusCode, 403);
  writeFileSync(dir + "/tailscale-host", away + "\n");
  assert.equal((await from(away)).statusCode, 401);
  assert.equal((await from("other.example.ts.net:8790", "/?key=" + key)).statusCode, 403);
  const opened = await from(away, "/?key=" + key);
  assert.equal(opened.statusCode, 303);
  assert.match(opened.headers["set-cookie"][0], /; Secure$/);
  assert.equal((await from(away, "/", browser.cookie)).statusCode, 200);
  assert.doesNotMatch((await from("localhost:" + port, "/?key=" + key)).headers["set-cookie"][0], /Secure/);
  rmSync(dir + "/tailscale-host");
  assert.equal((await from(away, "/", browser.cookie)).statusCode, 403);

  const tellIt = (m) => post("/api/speech", JSON.stringify({ turn: last("listeners")?.turn, ...m })),
    sound = (p, id, turn = last("listeners")?.turn) =>
      post(`/api/speech-sound?play=${p}&id=${id}&turn=${turn}`, Buffer.from("RIFF" + p)),
    happened = (l) =>
      l.all
        .trim()
        .split("\n\n")
        .filter(Boolean)
        .map((x) => {
          const [, n, d] = /^event: speech\.(\w+)\ndata: (.*)$/.exec(x);
          return [n, JSON.parse(d)];
        });
  await sound(1, 5);
  const one = await listen();
  await until("いる知らせ", () => last("listeners")?.on);
  await sound(11, 5);
  for (let i = 0; i < 2; i++) await tellIt({ t: "scheduled", play: 11, id: 5, at: 1000.5 });
  await tellIt({ t: "ended", play: 11 });
  await tellIt({ t: "cut", plays: [11], at: 1 });
  await tellIt({ t: "scheduled", play: 12, id: 5, at: 2000 });
  await sound(12, 5);
  const late = await listen();
  await sound(13, 6);
  await tellIt({ t: "cut", plays: [12, 13, 14], at: 3000 });
  await sound(14, 7);
  await tellIt({ t: "scheduled", play: 12, id: 5, at: 1 });
  await until("出来事", () => happened(one).length === 7);
  await sleep(50);
  assert.deepEqual(happened(one), [
    ["ready", { id: 5, play: 11 }],
    ["scheduled", { id: 5, play: 11, at: 1000.5 }],
    ["ended", { id: 5, play: 11 }],
    ["scheduled", { id: 5, play: 12, at: 2000 }],
    ["ready", { id: 5, play: 12 }],
    ["ready", { id: 6, play: 13 }],
    ["cut", { plays: [12, 13], at: 3000 }],
  ]);
  assert.deepEqual(happened(late), [
    ["ready", { id: 6, play: 13 }],
    ["cut", { plays: [13], at: 3000 }],
  ]); // 途中からの相手には、次の再生から
  assert.equal(await code("/api/audio?play=13"), 200);
  assert.equal(await code("/api/audio?play=14"), 404);
  assert.equal((await post("/api/speech-sound?play=15&id=1", "x")).status, 415);
  for (const m of [
    { t: "cut", plays: 3 },
    { t: "scheduled", play: "x", id: 1, at: 1 },
    { t: "made", play: 16, id: 1 },
    {},
  ])
    assert.equal((await tellIt(m)).status, 204);
  // 画面が閉じたら、終わっていないものを代わりに止める
  const oldTurn = last("listeners").turn;
  one.all = "";
  await sound(17, 8);
  await tellIt({ t: "scheduled", play: 17, id: 8, at: 1 });
  disconnect();
  await until("代わりの中断", () => happened(one).at(-1)?.[0] === "cut");
  assert.deepEqual(happened(one).at(-1)[1].plays, [17]);
  await connect();
  await until("つなぎ直した画面にも伝わる", () => last("listeners")?.on && last("listeners").turn !== oldTurn);
  await sound(18, 9, oldTurn);
  await tellIt({ t: "scheduled", play: 18, id: 9, at: 1, turn: oldTurn });
  await sound(19, 9);
  await until("新しい画面の分", () => happened(one).at(-1)[1].play === 19);
  assert.ok(!one.all.includes('"play":18')); // 前の画面から遅れて届いたものは捨てる
  one.stop();
  late.stop();
  await until("いなくなった知らせ", () => last("listeners").on === false);
  assert.equal(await code("/api/audio?play=17"), 404);

  // 端末で入力した言葉も出す。画面から渡した言葉は、二重に出さない。仕組みの知らせは出さない
  const typedIn = (prompt) => hook("aa", { hook_event_name: "UserPromptSubmit", prompt }),
    others = count("other");
  await post("/api/type?client=aa", "画面で打った\n言葉");
  await typedIn("画面で打った 言葉");
  await typedIn("<task-notification>x</task-notification>");
  await typedIn('\n\n<pasted_content id="a1">\n貼り付けた\n<b>文</b>\n</pasted_content id="a1">');
  await until("端末の言葉", () => last("other")?.text === "貼り付けた\n<b>文</b>");
  assert.equal(last("other").pasted, true);
  await typedIn("画面で打った 言葉");
  await until("同じ言葉を端末で", () => last("other").text === "画面で打った 言葉");
  assert.equal(count("other"), others + 2);
  await post("/api/type?client=aa", "確認して");
  await typedIn("ログも確認して");
  await until("似た言葉を端末で", () => last("other").text === "ログも確認して");
  await typedIn("確認して");
  await sleep(50);
  assert.equal(count("other"), others + 3);
  await post("/api/type?client=aa", "まとめて一");
  await typedIn("まとめて一\n端末の二");
  await until("まとめて届いた分", () => last("other").text === "端末の二"); // 出してある行は、くり返さない

  // 印の無い返事は、画面にだけ出し、何も読まない
  const quietly = count("say");
  await hook("aa", {
    hook_event_name: "MessageDisplay",
    message_id: "e1",
    index: 0,
    delta: "I fixed it.\n",
    final: true,
  });
  await until("画面に出る", () => last("show")?.text === "I fixed it.");
  await hook("aa", { hook_event_name: "Stop", last_assistant_message: "I fixed it." });
  await sleep(200);
  assert.equal(count("say"), quietly);

  // 読むのを止めると、書いている途中の返事は続きも読まない。画面には出て、「続きを読む」で聞ける。次の返事はまた読む
  const says = count("say"),
    part = (id, index, delta, final = false) =>
      hook("aa", { hook_event_name: "MessageDisplay", message_id: id, index, delta: "~ " + delta + "\n", final });
  await part("h1", 0, "これは長い返事の一つ目です。");
  await more("止める前の声", "say", says);
  await post("/api/hush");
  await until("止めた知らせ", () => last("hushed"));
  await part("h1", 1, "これは長い返事の二つ目です。", true);
  const cutId = await until(
    "読まない続き",
    () =>
      last("text").text === "これは長い返事の二つ目です。" && last("cut").ids[0] === last("text").id && last("text").id,
  );
  await part("h2", 0, "これは次の返事の文です。", true);
  await more("次の返事の声", "say", says + 1);
  assert.equal(last("say").text, "これは次の返事の文です。");
  await post("/api/read", JSON.stringify([cutId]));
  await more("続きを読む", "say", says + 2);
  assert.equal(last("say").text, "これは長い返事の二つ目です。");

  // 読み上げ中の短い音は、言葉が聞き取れたときだけ読み上げを止める
  const short = async (u, n) => {
    await post("/api/start?brief&client=aa&u=" + u);
    await post("/api/segment?u=" + u, Buffer.alloc(8000, n));
  };
  const noises = count("noise"),
    sents3 = count("sent");
  await short("b0", 0);
  await more("短い物音", "noise", noises);
  assert.equal(count("hush"), 0);
  await short("b1", 1);
  await more("短い言葉で止まる", "hush", 0);
  await more("短い言葉が届く", "sent", sents3);

  // 物音で止めた文は、後から来た文より先に読み直す
  await hook("aa", {
    hook_event_name: "MessageDisplay",
    message_id: "n1",
    index: 0,
    delta: "~ 止められる文です。\n",
    final: true,
  });
  const halted = await until("読み上げ", () =>
    got.findLast((m) => m.type === "say" && m.text === "止められる文です。"),
  );
  await say(0, () =>
    hook("aa", {
      hook_event_name: "MessageDisplay",
      message_id: "n2",
      index: 0,
      delta: "~ 後から来た文です。\n",
      final: true,
    }),
  );
  await until("物音の知らせ", () => last("noise"));
  got.length = 0;
  assert.equal((await post("/api/read?first", JSON.stringify([halted.id]))).status, 204);
  await until("後の文", () => got.some((m) => m.type === "say" && m.text === "後から来た文です。"));
  assert.deepEqual(
    got.filter((m) => m.type === "say").map((m) => m.text),
    ["止められる文です。", "後から来た文です。"],
  );

  await pick("bb");
  got.length = 0;
  // 画面を見ていないときは、許可の確認を端末に任せる
  await post("/api/watch?on=0");
  assert.equal(
    await (
      await hook("aa", {
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        tool_input: { command: "ls" },
        cwd: "/w/app",
      })
    ).text(),
    "",
  );
  await post("/api/watch?on=1");
  const asked = hook("aa", {
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    cwd: "/w/app",
  });
  await until("許可待ちの印", () => item("aa")?.ask);
  assert.ok(!last("ask"));
  await pick("aa");
  const ask = await until("確認の欄", () => last("ask"));
  assert.equal((await post(`/api/answer?id=${ask.id}&allow=1`)).status, 204);
  assert.equal((await (await asked).json()).hookSpecificOutput.decision.behavior, "allow");

  // 会話が変わったら、前の会話で保留にした許可は使えない
  await hook("aa", { hook_event_name: "Notification", session_id: "one" });
  const old = hook("aa", {
    hook_event_name: "PermissionRequest",
    session_id: "one",
    tool_name: "Bash",
    tool_input: { command: "rm x" },
    cwd: "/w/app",
  });
  const stale = await until("古い確認", () => got.findLast((m) => m.type === "ask" && m.text === "rm x"));
  await hook("aa", { hook_event_name: "Notification", session_id: "two" });
  assert.equal(await (await old).text(), "");
  assert.equal((await post(`/api/answer?id=${stale.id}&allow=1`)).status, 404);

  // 画面を止めている間の発言は、つないだときに文字だけで出し直す
  writeFileSync(
    dir + "/talk",
    JSON.stringify({ type: "assistant", message: { content: "止めている間の返事です。" } }) + "\n",
  );
  await connect();
  assert.equal(last("ready").items, undefined);
  disconnect();
  await sleep(200);
  await hook("aa", {
    hook_event_name: "MessageDisplay",
    session_id: "two",
    transcript_path: dir + "/talk",
    message_id: "z",
    index: 0,
    delta: "~ 止めている間の返事です。\n",
    final: true,
  });
  await connect();
  assert.match(JSON.stringify(last("ready").items), /止めている間の返事です。/);
  assert.ok(!last("say"));
  disconnect();
  await sleep(200);
  await connect();
  assert.equal(last("ready").items, undefined);

  // 作業の途中のまとめは、会話の記録に増えた分だけを出す。書きかけの行は、書き終わってから
  const think = (thinking) =>
    JSON.stringify({
      type: "assistant",
      thinkingDisplay: "updates",
      message: { content: [{ type: "thinking", thinking }] },
    }) + "\n";
  const [half, rest] = [think("二つ目").slice(0, 30), think("二つ目").slice(30)];
  appendFileSync(dir + "/talk", think("一つ目") + half);
  await until("途中のまとめ", () => last("think")?.text === "一つ目");
  appendFileSync(dir + "/talk", rest);
  await until("続きのまとめ", () => last("think")?.text === "二つ目");
  assert.equal(got.filter((m) => m.type === "think").length, 2);
  // ほかの画面が会話を読んでも、こちらの分は抜けない。返事より先に出す
  appendFileSync(dir + "/talk", think("三つ目"));
  await fetch(base + "/api/history?client=aa", { headers: browser });
  await hook("aa", {
    hook_event_name: "MessageDisplay",
    session_id: "two",
    message_id: "y",
    index: 0,
    delta: "~ 返事です。\n",
    final: true,
  });
  await until("まとめの後の返事", () => last("text"));
  const at = got.findIndex((m) => m.text === "三つ目");
  assert.ok(at > 0 && at < got.findLastIndex((m) => m.type === "message"));

  disconnect();
  server.kill();
  await new Promise((ok) => server.on("exit", ok)); // サーバーだけ起動し直しても、一覧と選んだ相手が戻る
  server = start();
  await up();
  await connect();
  await until("元の一覧", () => last("list")?.items.length === 2 && item("aa")?.current);

  // 使わないことにした相手は、一覧から外れ、選べず、許可の確認も端末に任せる。起動し直しても続く
  const place = encodeURIComponent(item("aa").place);
  assert.equal((await post("/api/use?on=0&place=nowhere")).status, 404);
  await pick("aa");
  // 別の相手を外しても、いま話している相手への言葉は消えない
  const spokenTo = count("sent"),
    other = encodeURIComponent(item("bb").place);
  await say(1);
  await post("/api/use?on=0&place=" + other);
  await more("話している相手に届く", "sent", spokenTo);
  assert.equal((await post("/api/use?on=1&place=" + other)).status, 204);
  await post("/api/start?client=aa&u=off");
  const typedBefore = typed();
  assert.equal((await post("/api/use?on=0&place=" + place)).status, 204);
  await post("/api/segment?u=off", Buffer.alloc(8000, 1)); // 話している途中の言葉も、届かない
  await until("離れた知らせ", () => last("gone")?.off);
  assert.ok(!item("aa"));
  assert.deepEqual(
    last("list").off.map((x) => x.client),
    ["aa"],
  );
  assert.equal((await post("/api/select?client=aa")).status, 404);
  assert.equal(
    await (
      await hook("aa", { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } })
    ).text(),
    "",
  );
  await sleep(700);
  assert.equal(typed(), typedBefore);
  disconnect();
  server.kill();
  await new Promise((ok) => server.on("exit", ok));
  server = start();
  await up();
  await connect();
  await until("外れたままの一覧", () => last("list")?.off.length === 1 && last("list").items.length === 1);
  // 覚えられないときは、何も変えない
  rmSync(dir + "/unused.json");
  mkdirSync(dir + "/unused.json");
  assert.equal((await post("/api/use?on=1&place=" + place)).status, 500);
  assert.equal(last("list").items.length, 1);
  rmSync(dir + "/unused.json", { recursive: true });
  assert.equal((await post("/api/use?on=1&place=" + place)).status, 204);
  await until("戻る", () => item("aa"));
  assert.equal(item("aa").current, false); // 戻しても、勝手には選ばない
  await pick("aa");
  got.length = 0;

  a.kill();
  await until("終わりの知らせ", () => last("gone"));
  await until("一覧から消える", () => last("list").items.length === 1);
  assert.equal(item("bb").current, false);
  assert.ok(!existsSync(dir + "/sessions/aa.json")); // 残った相手に、勝手に切り替えない
  b.kill();
  await until("誰もいない", () => last("list").items.length === 0);
  claude("cc", "%3", "app");
  await until("1 つだけなら選ぶ", () => item("cc")?.current);

  assert.equal((await fetch(base + "/api/stop", { method: "POST", headers: browser })).status, 401);
  assert.equal((await fetch(base + "/api/stop", { method: "POST", headers: { "x-nrt": key } })).status, 204);
  await until("止まる", () => server.exitCode === 0);
});
