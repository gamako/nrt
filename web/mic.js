"use strict";
// マイクの音を 16 kHz・32 ms ごとの PCM にして、声を見分ける別スレッド（ear.js）へ送る
const RATE = 16000,
  FRAME = 512;
class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / RATE;
    this.pos = 0;
    this.sum = 0;
    this.count = 0;
    this.frame = new Int16Array(FRAME);
    this.n = 0;
    this.port.onmessage = ({ data }) => {
      this.to = data.to;
    };
  }
  process(inputs) {
    const input = inputs[0][0];
    if (!input) return true;
    for (const x of input) {
      // 間引く前に平均する（高い音が混ざらないように）
      this.sum += x;
      this.count++;
      this.pos++;
      if (this.pos < this.step) continue;
      this.pos -= this.step;
      this.frame[this.n++] = Math.max(-1, Math.min(1, this.sum / this.count)) * 32767;
      this.sum = this.count = 0;
      if (this.n === FRAME) {
        this.to?.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Int16Array(FRAME);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor("mic", Mic);
