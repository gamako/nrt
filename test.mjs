import test from "node:test";
import assert from "node:assert/strict";
import {
  Reader,
  answer,
  ending,
  history,
  imageType,
  isCancel,
  isNow,
  isStop,
  operation,
  read,
  readings,
  shown,
  summary,
  typed,
  unspoken,
  voiceTag,
} from "./text.mjs";
import { choose } from "./terminals.mjs";
import { readFileSync } from "node:fs";
test("文に切る。コード・表は画面にだけ出す（表はマークダウンのまま）", () => {
  const r = new Reader();
  assert.deepEqual(r.push("~ はい。**テスト**は全部通りました。\n```sh\nrm x\n", false), [
    "はい。テストは全部通りました。",
    { show: "rm x", code: true },
  ]);
  assert.deepEqual(r.push("```\n| a | b |\n~ 次は `push` しますか？ https://example.com/a", true), [
    { show: "| a | b |", code: false },
    "次は push しますか？",
    "リンク",
  ]);
});
test("「~ 」の行だけを読み、ほかは画面にだけ出す", () => {
  const r = new Reader();
  assert.deepEqual(r.push("~ 直しました。\n> 場所は `a.mjs`\n> https://exam", false), [
    "直しました。",
    { show: "場所は `a.mjs`", code: false },
  ]);
  assert.deepEqual(r.push("ple.com/a\n\n~ 次へ進みます。", true), [
    { show: "https://example.com/a", code: false },
    "次へ進みます。",
  ]);
  assert.deepEqual(new Reader().push("> 了解", true), [{ show: "了解", code: false }]);
  // 紛れやすいもの
  assert.deepEqual(new Reader().push("I fixed it.\n\n~/a を見て\n〜 10 件\n~~古い~~", true), [
    { show: "I fixed it.\n\n~/a を見て\n〜 10 件\n~~古い~~", code: false },
  ]);
  assert.deepEqual(new Reader().push("```\n~ x\n```\n~ - はい、できました。", true), [
    { show: "~ x", code: true },
    "はい、できました。",
  ]);
  for (const x of ["I fixed it.", "直しました。\n```\nx\n```"]) assert.ok(unspoken(x));
  for (const x of ["", "a\n~ はい", "（待っています）", "> （待っています）\n"]) assert.ok(!unspoken(x));
});
test("読み上げなしのときは、全部をマークダウンのまま本文にする", () => {
  const r = new Reader();
  assert.deepEqual(r.push("~ **結論**です。\n\n> 補足\n```sh\n> x\n", false, true), [
    { show: "**結論**です。\n\n補足\n```sh\n> x", code: false, main: true },
  ]);
  assert.deepEqual(r.push("```\n- 終", true, true), [{ show: "```\n- 終", code: false, main: true }]);
});
test("読みがな。画面と声で、部分的に変える", () => {
  const both = (s, words) =>
    new Reader()
      .push(s.replace(/^(?![>|`{]a|[>|`])/gm, "~ "), true)
      .map((x) => (typeof x === "string" ? [shown(x), read(x, words)] : x.show));
  assert.deepEqual(both("これは{nrt|のりと}の**画面**です。"), [["これはnrtの画面です。", "これはのりとの画面です。"]]);
  assert.deepEqual(both("> {nrt|のりと}の場所\n| {nrt|のりと} | b |"), ["nrtの場所\n| nrt | b |"]);
  assert.deepEqual(new Reader().push("{nrt|のりと}です", true, true), [{ show: "nrtです", code: false, main: true }]);
  // 紛れやすいもの。よみがかなだけでなければ変えない。コードの中も変えない
  assert.deepEqual(both("型は {a|b} と {x: 1} です。`{a|あ}` も。"), [
    ["型は {ab} と {x: 1} です。", "型は {ab} と {x: 1} です。"],
    ["{aあ} も。", "{aあ} も。"],
  ]);
  assert.deepEqual(both("```\n{a|あ}\n```"), ["{a|あ}"]);
  assert.equal(
    both("あ".repeat(198) + "{nrt|のりと}です。")
      .map((x) => x[1])
      .join(""),
    "あ".repeat(198) + "のりとです。",
  );
  const words = readings("# 読み\nnrt = のりと\n祝詞=のりと\nC++=しーぷらぷら\n壊れた行\n=x\n");
  assert.deepEqual([...words.keys()], ["nrt", "祝詞", "c++"]);
  assert.equal(
    read("NRTとnrtは祝詞。C++とnrt2とentrntとmy-nrt", words),
    "のりととのりとはのりと。しーぷらぷらとnrt2とentrntとmy-のりと",
  );
  assert.deepEqual(both("{nrt|えぬあーるてぃー}とnrt。", words), [["nrtとnrt。", "えぬあーるてぃーとのりと。"]]);
});
test("許可の確認中の返事", () => {
  for (const s of ["許可する。", "はい", "うん。", "OK"]) assert.equal(answer(s), "allow");
  for (const s of ["許可しますか？", "許可するわけない", "それは許可する前に"]) assert.equal(answer(s), null);
  for (const s of ["やめて。", "許可しない"]) assert.equal(answer(s), "deny");
});
test("止める・入力の形", () => {
  assert.ok(isStop("ストップ。"));
  assert.ok(!isStop("ストップウォッチを作って"));
  for (const s of ["今のなし。", "キャンセル", "取り消して。"]) assert.ok(isCancel(s));
  assert.ok(!isCancel("さっきのコミットを取り消して"));
  for (const s of ["今すぐ。", "すぐ渡して", "今すぐ送って。"]) assert.ok(isNow(s));
  assert.ok(!isNow("今すぐ直して"));
  assert.equal(typed("/clear\nして"), "clear して");
  assert.equal(typed("! rm"), "rm");
});
test("言い終わりを、言葉の終わりの形で見る", () => {
  const all = (e, ...l) => {
    for (const s of l) assert.equal(ending(s), e, s);
  };
  all(
    "end",
    "はい、プッシュしてください。",
    "なるほどね。",
    "個人のほう。",
    "これって変えられるのかな",
    "できますか？",
    "そうかも。",
    "はい",
    "違います。",
  );
  all(
    "more",
    "設定画面の中の文字を",
    "それで、あと",
    "リロードした時に、",
    "上に出てるリストが、うんと、",
    "サーバーを止めてから、設定を変えて、",
  );
  all("maybe", "試したいんだけど。", "リロードしたので。", "ちょっと試してみて。");
  all("hum", "えっと、", "うーん。", "えっと、ちょっと待ってね。");
});
test("同じ操作かどうか。説明文の違いは無視し、ほかの違いは別の操作にする", () => {
  const key = (input, cwd = "/w", tool = "Bash") => operation(tool, input, cwd).key;
  assert.equal(key({ command: "git push", description: "a" }), key({ description: "b", command: "git push" }));
  assert.notEqual(key({ command: "git push" }), key({ command: "git push -f" }));
  assert.notEqual(key({ command: "git push" }), key({ command: "git push" }, "/x"));
  assert.notEqual(key({ command: "a" }), key({ command: "a", dangerouslyDisableSandbox: true }));
  assert.equal(operation("Bash", { command: "ls\npwd", timeout: 5 }).text, "ls\npwd\ntimeout: 5");
  assert.match(operation("mcp__x__send", { description: "本文" }).text, /本文/);
});
test("声の目印。話し始めた後に画面に出た文だけを、読めていないとする", () => {
  const at = (s) => new Date(2026, 0, 1, 12, 0, s).getTime();
  const screen = [
    { time: at(1), text: "先に出た文です。" },
    { time: at(8), text: "後から出た文です。" },
    { time: at(9), text: "その次。" },
  ];
  assert.equal(voiceTag({ from: at(12), to: at(15) }, screen), "[声 12:00:12〜12:00:15]");
  assert.equal(
    voiceTag({ from: at(5), to: at(10) }, screen),
    "[声 12:00:05〜12:00:10・話し始めたとき、「後から出た文です。」から後の文はまだ画面に出ていなかった]",
  );
  assert.equal(voiceTag({ from: at(12), to: at(15) }, screen, true), "[声 12:00:12〜12:00:15・読み上げなし]");
  assert.match(
    voiceTag({ from: at(12), to: at(15), reading: "先に出た文です。" }, screen),
    /・「先に出た文です。」の読み上げ中に話し始めた\]$/,
  );
});
test("費用の集計", () => {
  const t = (d, h) => new Date(2026, 0, d, h).getTime();
  const rows = [
    { time: t(1, 23), usd: 1, kind: "transcription", session: "a" },
    { time: t(2, 1), usd: 2, kind: "decision", session: "b" },
    { time: t(2, 5), usd: 4, kind: "transcription", seconds: 60 },
  ];
  const s = summary(rows, { session: "a", boot: t(2, 4), now: t(2, 6) });
  assert.deepEqual([s.session, s.today, s.last24h, s.total], [5, 6, 7, 7]);
  assert.deepEqual(s.days, [
    { day: "2026-01-02", hear: 4, judge: 2, count: 2, seconds: 60 },
    { day: "2026-01-01", hear: 1, judge: 0, count: 1, seconds: 0 },
  ]);
});
test("画像の種類", () => {
  assert.equal(imageType(Buffer.from("89504e470d0a1a0a0000", "hex")), "png");
  assert.equal(imageType(Buffer.from("ffd8ffe0", "hex")), "jpeg");
  assert.equal(imageType(Buffer.from("RIFF1234WEBPVP8 ")), "webp");
  assert.equal(imageType(Buffer.from("GIF89a..")), "gif");
  assert.equal(imageType(Buffer.from("<svg onload=x>")), null);
  assert.equal(imageType(Buffer.alloc(0)), null);
});
test("会話の記録を、画面に出す発言に直す", () => {
  const j =
    [
      { type: "user", isMeta: true, message: { content: "仕組み" } },
      { type: "user", message: { content: "<command-name>/clear</command-name>" } },
      {
        type: "user",
        message: {
          content:
            "[声 07:00:00〜07:00:01・話し始めたとき、「…」から後の文はまだ画面に出ていなかった] これ見て [画像 /p/1.png]",
        },
      },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "x" }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "x" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "~ 見ました。直せそうです。\n> 補足" }] } },
      {
        type: "attachment",
        attachment: { type: "queued_command", prompt: "[声 07:00:05〜07:00:06・読み上げなし] 続けて" },
      },
      { type: "assistant", message: { content: [{ type: "text", text: "**はい**" }] } },
      { type: "user", message: { content: "打った [画像 a]" } },
      { type: "user", message: { content: "[画像 /p/1798534199390.png]" } },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + '\n{"type":"user",壊れた行';
  assert.deepEqual(history(j), [
    { me: "これ見て", files: ["/p/1.png"] },
    { ai: ["見ました。直せそうです。", { show: "補足", code: false }] },
    { me: "続けて", files: [] },
    { ai: [{ show: "**はい**", code: false, main: true }] },
    { me: "打った [画像 a]", files: [] },
    { me: "", files: ["/p/1798534199390.png"] },
  ]);
  assert.equal(history(j, 2).length, 2);
  const one = (content) => history(JSON.stringify({ type: "user", message: { content } })),
    wrap = (x) => `<pasted_content id="1a">\n${x}\n</pasted_content id="1a">`;
  assert.deepEqual(one("これを見て\n" + wrap("<b>一</b>\n二") + "\nどう？"), [
    { me: "これを見て", files: [] },
    { me: "<b>一</b>\n二", files: [], pasted: true },
    { me: "どう？", files: [] },
  ]);
  assert.deepEqual(one("[声 1〜2] 見て [画像 /p/1700000000000-a.png]\n" + wrap("x")), [
    { me: "見て", files: ["/p/1700000000000-a.png"] },
    { me: "x", files: [], pasted: true },
  ]);
  assert.deepEqual(one(wrap("[声 1〜2] 長い話")), [{ me: "長い話", files: [] }]);
  assert.deepEqual(one("\n\n" + wrap("x")), [{ me: "x", files: [], pasted: true }]);
});
test("送り先は一番内側の道具。環境変数だけでは決めない", () => {
  const env = { HERDR_PANE_ID: "w1:p1", TMUX_PANE: "%3" };
  assert.deepEqual(choose(["bash", "tmux: server", "systemd"], env), { kind: "tmux", id: "%3" });
  assert.deepEqual(choose(["bash", "herdr", "tmux: server"], env), { kind: "herdr", id: "w1:p1" });
  assert.deepEqual(choose(["zsh", "herdr-core"], { ...env, HC_TERMINAL_ID: "t7" }), { kind: "herdr-core", id: "t7" });
  assert.equal(choose(["bash", "rex"], env), null); // 内側が分かっても、場所が分からなければ送らない
  assert.equal(choose(["bash", "systemd"], env), null);
  assert.equal(choose([], env), null); // どれの中でもなければ wrap を使う
});

test("使うプログラムが、すべて配布物に入っている", () => {
  const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8"),
    { files } = JSON.parse(read("package.json"));
  for (const f of files.filter((x) => x.endsWith(".mjs")))
    for (const [, x] of read(f).matchAll(/from "\.\/([^"]+)"/g)) assert.ok(files.includes(x), `${f} が使う ${x}`);
});

test("読み上げの知らせは、たくさん溜まっても、終わっていない再生を忘れない", async () => {
  const { Speech } = await import("./speech.mjs"),
    s = new Speech(() => {}),
    got = [];
  s.listen({ writeHead() {}, write: (x) => got.push(x), on() {} });
  for (let i = 1; i <= 700; i++) s.scheduled(i, i, 1);
  s.ended(1);
  assert.match(got.at(-1), /speech\.ended\ndata: \{"id":1,"play":1\}/);
  for (let i = 2; i <= 700; i++) s.ended(i);
  s.scheduled(701, 1, 1);
  assert.ok(s.plays.size <= 501);
  const n = got.length;
  s.ready(1, 1, Buffer.from("x"));
  s.scheduled(1, 1, 1);
  assert.equal(got.length, n); // 忘れた後に遅れて届いても、もう一度は始めない
});

test("配るファイルの一覧に、読み込むファイルがすべて入っている", async () => {
  const { readFileSync } = await import("node:fs");
  const { files } = JSON.parse(readFileSync("package.json", "utf8"));
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    assert.ok(files.includes(f), f + " が package.json の files に無い");
    for (const [, next] of readFileSync(f, "utf8").matchAll(/from "\.\/([\w-]+\.mjs)"/g)) visit(next);
  };
  for (const f of ["server.mjs", "relay.mjs", "wrap.mjs"]) visit(f);
  assert.ok(seen.size > 8);
});

test("VOICEVOX の声は 1 文ずつ作り、作っている間に捨てたら鳴らさない", async () => {
  const { Talk } = await import("./talk.mjs");
  const told = [];
  let made;
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const voicevox = { make: (text) => new Promise((ok) => (made = () => ok(Buffer.from(text)))) };
  const talk = new Talk({
    tell: (m) => told.push(m),
    busy: () => false,
    fail() {},
    log() {},
    voicevox,
    speed: 1,
    yomi: "/無い",
  });
  talk.maker = "voicevox";
  const put = (text) => talk.push({ id: talk.number(text), text });
  put("一つ目。");
  put("二つ目。");
  await wait(80);
  made();
  await wait(80);
  assert.deepEqual(
    told.map((m) => [m.type, m.text]),
    [["say", "一つ目。"]],
  );
  assert.equal(talk.audios.get(told[0].id).toString(), "一つ目。");
  talk.drop();
  made();
  await wait(80);
  assert.deepEqual(told.at(-1), { type: "cut", ids: [told[0].id + 1] });
});

test("画面のファイルから読み込むものは、すべてサーバーが配る", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const served = readFileSync("http.mjs", "utf8");
  for (const f of readdirSync("web").filter((f) => /\.js$/.test(f) || f === "index.html")) {
    const at = readFileSync("web/" + f, "utf8").matchAll(/(?:from "\.?|src="|href="|Worker\("|addModule\(")(\/[\w./-]+)"/g);
    for (const [, path] of at) assert.ok(served.includes(`"${path}": [`), `${f} が読む ${path} を配っていない`);
  }
});
