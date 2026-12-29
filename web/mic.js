"use strict";
// 声の音の処理（AudioWorklet）。16 kHz の PCM にして、声が始まった・途切れたを大きさで見分ける
const RATE = 16000, FRAME = 320; // 20 ms
class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / RATE; this.pos = 0; this.sum = 0; this.count = 0;
    this.frame = new Int16Array(FRAME); this.n = 0;
    this.before = []; this.floor = 0.005; this.loud = 0; this.quiet = 0; this.length = 0; this.on = false; this.playing = false;
    this.port.onmessage = ({ data }) => {
      if ("playing" in data) this.playing = data.playing;
      if (data.split) this.split();
    };
  }
  process(inputs) {
    const input = inputs[0][0];
    if (!input) return true;
    for (const x of input) {
      // 間引く前に平均する（高い音が混ざらないように）
      this.sum += x; this.count++; this.pos++;
      if (this.pos < this.step) continue;
      this.pos -= this.step;
      this.frame[this.n++] = Math.max(-1, Math.min(1, this.sum / this.count)) * 32767;
      this.sum = this.count = 0;
      if (this.n === FRAME) { this.take(); this.frame = new Int16Array(FRAME); this.n = 0; }
    }
    return true;
  }
  /** 話す相手が替わった。ここまでの音を一区切りにして、続きは次の一区切りにする */
  split() {
    this.before = []; this.loud = 0; this.frame = new Int16Array(FRAME); this.n = 0;
    if (this.on) { this.on = false; this.port.postMessage({ type: "end" }); }
  }
  take() {
    let sum = 0;
    for (const v of this.frame) sum += v * v;
    const level = Math.sqrt(sum / FRAME) / 32768;
    // 返事を鳴らしている間は、その回り込みで始まらないように厳しくする
    const start = Math.max(this.floor * 3.5, 0.012) * (this.playing ? 2.5 : 1), stay = Math.max(this.floor * 2, 0.007);
    if (!this.on) {
      this.floor += (level - this.floor) * (level < this.floor ? 0.2 : 0.01);
      this.before.push(this.frame);
      if (this.before.length > 20) this.before.shift();
      this.loud = level > start ? this.loud + 1 : 0;
      if (this.loud < 4) return;
      this.on = true; this.quiet = 0; this.length = 0;
      this.port.postMessage({ type: "start" });
      for (const f of this.before) this.port.postMessage(f.buffer, [f.buffer]);
      this.before = [];
      return;
    }
    this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
    this.length++;
    this.quiet = level < stay ? this.quiet + 1 : 0;
    // 0.5 秒の静けさで途切れ。50 秒続いたら、いったん切る
    if (this.quiet >= 25 || this.length > 2500) {
      this.on = false; this.loud = 0;
      this.port.postMessage({ type: "end" });
    }
  }
}
registerProcessor("mic", Mic);
