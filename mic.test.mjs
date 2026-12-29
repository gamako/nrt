// マイクの音の切り分け。ブラウザの AudioWorklet だけを偽物にする
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

test("音が途切れなくても、相手を切り替えたところで一区切りにする", () => {
  let Mic; const out = [];
  class AudioWorkletProcessor { port = { postMessage: (m) => out.push(m.type ?? "音") }; }
  vm.runInNewContext(readFileSync(new URL("web/mic.js", import.meta.url), "utf8"), { sampleRate: 16000, AudioWorkletProcessor, registerProcessor: (_, c) => { Mic = c; }, Int16Array, Math });
  const mic = new Mic(), noise = new Float32Array(320).map((_, i) => 0.3 * Math.sin(i / 5));
  const hear = (frames) => { for (let i = 0; i < frames; i++) mic.process([[noise]]); }, marks = () => out.filter((x) => x !== "音");
  hear(50); assert.deepEqual(marks(), ["start"]);
  mic.port.onmessage({ data: { split: true } }); assert.deepEqual(marks(), ["start", "end"]);
  hear(50); assert.deepEqual(marks(), ["start", "end", "start"]);
  mic.port.onmessage({ data: { playing: true } }); assert.deepEqual(marks(), ["start", "end", "start"]); // 読み上げの知らせでは切らない
});
