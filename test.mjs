import test from "node:test";
import assert from "node:assert/strict";
import { Reader, answer, isNow, isStop, operation, summary, typed, voiceTag } from "./text.mjs";
test("文に切る。コード・表は画面にだけ出す（表はマークダウンのまま）", () => {
  const r = new Reader();
  assert.deepEqual(r.push("はい。**テスト**は全部通りました。\n```sh\nrm x\n", false), ["はい。テストは全部通りました。", { show: "rm x", code: true }]);
  assert.deepEqual(r.push("```\n| a | b |\n次は `push` しますか？ https://example.com/a", true), [{ show: "| a | b |", code: false }, "次は push しますか？", "リンク"]);
});
test("「> 」の行は読まずに画面にだけ出す", () => {
  const r = new Reader();
  assert.deepEqual(r.push("直しました。\n> 場所は `a.mjs`\n> https://exam", false), ["直しました。", { show: "場所は `a.mjs`", code: false }]);
  assert.deepEqual(r.push("ple.com/a\n\n次へ進みます。", true), [{ show: "https://example.com/a", code: false }, "次へ進みます。"]);
  assert.deepEqual(new Reader().push("> 了解", true), [{ show: "了解", code: false }]);
});
test("読み上げなしのときは、全部をマークダウンのまま本文にする", () => {
  const r = new Reader();
  assert.deepEqual(r.push("**結論**です。\n\n> 補足\n```sh\n> x\n", false, true), [{ show: "**結論**です。\n\n補足\n```sh\n> x", code: false, main: true }]);
  assert.deepEqual(r.push("```\n- 終", true, true), [{ show: "```\n- 終", code: false, main: true }]);
});
test("許可の確認中の返事", () => {
  for (const s of ["許可する。", "はい", "うん。", "OK"]) assert.equal(answer(s), "allow");
  for (const s of ["許可しますか？", "許可するわけない", "それは許可する前に"]) assert.equal(answer(s), null);
  for (const s of ["やめて。", "許可しない"]) assert.equal(answer(s), "deny");
});
test("止める・入力の形", () => {
  assert.ok(isStop("ストップ。")); assert.ok(!isStop("ストップウォッチを作って"));
  for (const s of ["今すぐ。", "すぐ渡して", "今すぐ送って。"]) assert.ok(isNow(s)); assert.ok(!isNow("今すぐ直して"));
  assert.equal(typed("/clear\nして"), "clear して"); assert.equal(typed("! rm"), "rm");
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
  const screen = [{ time: at(1), text: "先に出た文です。" }, { time: at(8), text: "後から出た文です。" }, { time: at(9), text: "その次。" }];
  assert.equal(voiceTag({ from: at(12), to: at(15) }, screen), "[声 12:00:12〜12:00:15]");
  assert.equal(voiceTag({ from: at(5), to: at(10) }, screen), "[声 12:00:05〜12:00:10・話し始めたとき、「後から出た文です。」から後の文はまだ画面に出ていなかった]");
  assert.equal(voiceTag({ from: at(12), to: at(15) }, screen, true), "[声 12:00:12〜12:00:15・読み上げなし]");
  assert.match(voiceTag({ from: at(12), to: at(15), reading: "先に出た文です。" }, screen), /・「先に出た文です。」の読み上げ中に話し始めた\]$/);
});
test("費用の集計", () => {
  const t = (d, h) => new Date(2026, 0, d, h).getTime();
  const rows = [{ time: t(1, 23), usd: 1, kind: "transcription", session: "a" }, { time: t(2, 1), usd: 2, kind: "decision", session: "b" }, { time: t(2, 5), usd: 4, kind: "transcription", seconds: 60 }];
  const s = summary(rows, { session: "a", boot: t(2, 4), now: t(2, 6) });
  assert.deepEqual([s.session, s.today, s.last24h, s.total], [5, 6, 7, 7]);
  assert.deepEqual(s.days, [{ day: "2026-01-02", hear: 4, judge: 2, count: 2, seconds: 60 }, { day: "2026-01-01", hear: 1, judge: 0, count: 1, seconds: 0 }]);
});
