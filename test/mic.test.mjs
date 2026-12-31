// マイクの音の切り分け。ブラウザの AudioWorklet だけを偽物にし、声は同梱の kome-tts で作る
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Ear, weights } from "../web/ear.js";
import { load } from "../web/kome/index.js";

const here = (f) => new URL("../web/" + f, import.meta.url);
const w = weights(Uint8Array.from(readFileSync(here("silero/vad.safetensors"))).buffer);
const kome = await load({ voice: new Uint8Array(readFileSync(here("kome/voice.lzma"))) });
/** mic.js と ear.js をつなぐ。音はブラウザと同じ 48 kHz・128 個ずつで入れる */
function open() {
  let Mic;
  const out = [],
    ear = new Ear(w, (x) => out.push(typeof x === "string" ? x : x.length));
  class AudioWorkletProcessor {
    port = {};
  }
  vm.runInNewContext(readFileSync(here("mic.js"), "utf8"), {
    sampleRate: 48000,
    AudioWorkletProcessor,
    registerProcessor: (_, c) => {
      Mic = c;
    },
    Int16Array,
    Math,
  });
  const mic = new Mic();
  mic.port.onmessage({ data: { to: { postMessage: (f) => ear.push(f) } } });
  return {
    ear,
    marks: () => out.filter((x) => typeof x === "string"),
    sound: () => out.filter((x) => typeof x === "number").reduce((a, b) => a + b, 0) / 16000,
    hear: (x) => {
      for (let i = 0; i + 128 <= x.length; i += 128) mic.process([[x.subarray(i, i + 128)]]);
    },
  };
}
let seed = 1;
const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const make = (seconds, f) => Float32Array.from({ length: seconds * 48000 }, (_, i) => f(i / 48000, i));
const voice = (text, loud = 0.3) => {
  const { pcm } = kome.say(text),
    top = pcm.reduce((a, b) => Math.max(a, Math.abs(b)), 0);
  return Float32Array.from({ length: pcm.length * 2 }, (_, i) => (pcm[i >> 1] / top) * loud);
};
const quiet = (s) => make(s, () => random() * 0.001),
  click = (t) => random() * 0.5 * Math.exp(-(t % 0.15) * 200);

test("声で始まり、声が途切れたら終わる。話し始めも欠けない", () => {
  const m = open(),
    v = voice("テストを全部流してください。");
  m.hear(quiet(2));
  assert.deepEqual(m.marks(), []);
  m.hear(v);
  m.hear(quiet(1));
  assert.deepEqual(m.marks(), ["start", "end"]);
  assert.ok(m.sound() > v.length / 48000 + 0.3, "前後の余白も入る");
});
test("大きな物音では始まらず、物音の中でも話し終わりに気づく", () => {
  const m = open();
  m.hear(make(3, click));
  m.hear(make(2, () => random() * 0.2));
  m.hear(make(2, (t) => 0.3 * Math.sin(t * 5500) * Math.exp(-(t % 1) * 5)));
  assert.deepEqual(m.marks(), []);
  const v = voice("マスターに取り込んでください。");
  m.hear(v.map((x, i) => x + click(i / 48000) * 0.2));
  m.hear(make(1.5, (t) => click(t) * 0.2));
  assert.deepEqual(m.marks(), ["start", "end"]);
});
test("話している途中で相手を切り替えたら、そこで一区切りにする", () => {
  const m = open(),
    v = voice("ここまでは前の相手に話していて、ここからは次の相手に話しています。");
  m.hear(quiet(1));
  m.hear(v.subarray(0, v.length >> 1));
  m.ear.split();
  assert.deepEqual(m.marks(), ["start", "end"]);
  m.hear(v.subarray(v.length >> 1));
  m.hear(quiet(1));
  assert.deepEqual(m.marks(), ["start", "end", "start", "end"]);
});
test("読み上げ中は、小さな回り込みの声では始まらない", () => {
  const m = open();
  m.ear.playing = true;
  m.hear(quiet(1));
  m.hear(voice("読み上げの声が回り込んでいます。", 0.05));
  m.hear(quiet(1));
  assert.deepEqual(m.marks(), []);
  m.hear(voice("それは違うので、もう一度やり直してください。", 0.6));
  m.hear(quiet(1));
  assert.deepEqual(m.marks(), ["maybe", "start", "end"]);
});
test("読み上げ中の短い音は、止めずに聞き取りへ回す。音は欠けない", () => {
  const m = open(),
    v = voice("違うので、やり直して。", 0.6).subarray(0, 48000 * 0.35);
  m.ear.playing = true;
  m.hear(quiet(1));
  m.hear(v);
  m.hear(quiet(1));
  assert.deepEqual(m.marks(), ["maybe", "brief", "end"]);
  assert.ok(m.sound() > 0.35 + 0.3);
  m.hear(v);
  m.ear.playing = false;
  m.hear(quiet(1));
  assert.deepEqual(m.marks().slice(3), ["maybe", "start", "end"]); // 読み上げが終わったら、待たずに始める
});

test("声の種類を変えると音が変わり、標準は元の声のまま", async () => {
  const { how } = await import("../web/voices.js"),
    text = "直しました。",
    loud = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length),
    plain = kome.say(text, { speed: 1.3 }).pcm;
  assert.deepEqual(kome.say(text, { ...how("kome"), speed: 1.3 }).pcm, plain);
  kome.openVoice(new Uint8Array(readFileSync(here("kome/mame-voice.bin"))));
  const male = kome.say(text, { ...how("male"), speed: 1.3 }).pcm;
  assert.ok(male.every(Number.isFinite) && loud(male) > 0.005);
  kome.openVoice(new Uint8Array(readFileSync(here("kome/voice.lzma"))));
  assert.deepEqual(kome.say(text, { speed: 1.3 }).pcm, plain); // 入れ替えて戻しても同じ
  for (const name of ["calm", "child", "whisper"]) {
    const { pcm } = kome.say(text, { ...how(name), speed: 1.3 });
    assert.ok(pcm.every(Number.isFinite) && loud(pcm) > 0.005, name);
    assert.ok(Math.abs(pcm.length / plain.length - 1) < 0.1, name + " の長さ"); // 速さは変えない
    assert.notDeepEqual(pcm.slice(0, 9000), plain.slice(0, 9000));
  }
});

test("相手だけの声を決めて、ほかの相手とは別に変えて、やめられる", async () => {
  const kept = new Map();
  globalThis.localStorage = {
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => kept.set(k, v),
    removeItem: (k) => kept.delete(k),
  };
  const v = await import("../web/voices.js");
  try {
    v.choose("calm");
    v.aimAt(":/w/a");
    v.tune("calm", { pitch: 50 });
    v.setApart(true); // 今の声から始める
    assert.deepEqual([v.isApart(), v.chosen(), v.how("calm").pitch], [true, "calm", -12]);
    v.choose("male");
    v.tune("male", { pitch: 200 / 2 / 2 });
    v.aimAt("far:/w/a"); // 同じフォルダーでも、機械が違えば別
    assert.deepEqual([v.isApart(), v.chosen(), v.how("male").pitch], [false, "calm", 0]);
    assert.equal(v.how("calm").pitch, -12); // 全員の声の、保存していない分は残る
    v.aimAt(":/w/a");
    assert.deepEqual([v.chosen(), v.how("male").pitch], ["male", -12]);
    v.setApart(false);
    assert.deepEqual([v.isApart(), v.chosen()], [false, "calm"]);
    for (const bad of ["{", "3", '{":/w/a":3}', '{":/w/a":{"voice":3}}']) {
      kept.set("places", bad);
      assert.equal(v.chosen(), "calm");
      v.how("calm");
    }
  } finally {
    v.aimAt("");
    delete globalThis.localStorage;
  }
});
test("つまみで変えた声を、保存して、戻して、消せる。壊れた値は直す", async () => {
  const kept = new Map();
  globalThis.localStorage = {
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => kept.set(k, v),
    removeItem: (k) => kept.delete(k),
  };
  try {
    const { add, find, how, isTuned, nameFor, overwrite, remove, tune, untune, voices } =
        await import("../web/voices.js"),
      n = voices().length;
    tune("male", { pitch: 50 });
    assert.deepEqual([how("male").pitch, how("male").who, how("kome").pitch, isTuned("male")], [-12, 0, 0, true]);
    untune();
    assert.deepEqual([how("male").pitch, isTuned("male"), nameFor("male")], [0, false, "男性の声 2"]);
    tune("male", { pitch: 50 });
    const id = add("male", "低い声");
    assert.deepEqual([find(id).name, how(id).pitch, how("male").pitch, voices().length], ["低い声", -12, 0, n + 1]);
    tune(id, { pitch: 100 });
    overwrite(id);
    assert.deepEqual([how(id).pitch, voices().length], [0, n + 1]);
    const two = add("kome", "標準");
    assert.deepEqual([find(two).name, nameFor(two)], ["標準 2", "標準 3"]); // 同じ名前は重ねない
    // 同じ名前の声があっても、選んでいるほうだけを上書きする
    kept.set("voices", JSON.stringify([...JSON.parse(kept.get("voices")), { id: "own-same", name: "低い声" }]));
    tune("own-same", { pitch: 150 });
    overwrite("own-same");
    assert.deepEqual([how("own-same").pitch > 0, how(id).pitch, voices().length], [true, 0, n + 3]);
    overwrite("male"); // 初めからある声は変わらない
    assert.equal(voices().length, n + 3);
    remove("own-same");
    remove(id);
    assert.equal(voices().length, n + 1);
    assert.equal(find(id).id, "kome"); // 消した声を選んだままでも、標準で読む
    const bad = { toString: null };
    kept.set(
      "voices",
      JSON.stringify([
        null,
        { id: "kome" },
        { id: "own-y", name: bad },
        { id: "own-x", name: "x", pitch: "a", accent: 9999, base: bad },
      ]),
    );
    assert.equal(voices().length, n + 1);
    assert.deepEqual([how("own-x").pitch, how("own-x").accent, how("own-x").from], [0, 2, "kome"]);
    kept.set("voices", "{");
    kept.set("tuned", "{");
    assert.equal(voices().length, n);
    assert.equal(how("male").pitch, 0);
  } finally {
    delete globalThis.localStorage;
  }
});
