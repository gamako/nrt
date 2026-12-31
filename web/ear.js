// 声の始まりと終わりを見分ける。声かどうかは Silero VAD（silero/）で決め、音の大きさだけでは始めない。
// 画面とは別のスレッドで動かす。計算の部品はテストからも使う
const FRAME = 512,
  sigmoid = (x) => 1 / (1 + Math.exp(-x));
/** 重みのファイル（safetensors）を読む */
export function weights(buffer) {
  const n = Number(new DataView(buffer).getBigUint64(0, true)),
    head = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, n))),
    w = {};
  for (const [k, v] of Object.entries(head))
    if (k !== "__metadata__")
      w[k] = new Float32Array(buffer.slice(8 + n + v.data_offsets[0], 8 + n + v.data_offsets[1]));
  return w;
}
/** 幅 3 の畳み込みと ReLU。x は [入力の数][時間] を平らに並べたもの */
function conv(x, inputs, time, W, B, outputs, stride) {
  const steps = Math.floor((time - 1) / stride) + 1,
    y = new Float32Array(outputs * steps);
  for (let o = 0; o < outputs; o++)
    for (let t = 0; t < steps; t++) {
      let sum = B[o];
      const c = t * stride;
      for (let i = 0; i < inputs; i++) {
        const p = (o * inputs + i) * 3,
          r = i * time + c;
        if (c > 0) sum += W[p] * x[r - 1];
        sum += W[p + 1] * x[r];
        if (c + 1 < time) sum += W[p + 2] * x[r + 1];
      }
      if (sum > 0) y[o * steps + t] = sum;
    }
  return [y, steps];
}
export class Vad {
  constructor(w) {
    this.w = w;
    this.h = new Float32Array(128);
    this.c = new Float32Array(128);
    this.last = new Float32Array(64);
  }
  /** 32 ms の音（-1〜1 の 512 個）が声である確率 */
  push(x) {
    const w = this.w,
      a = new Float32Array(640);
    a.set(this.last);
    a.set(x, 64);
    this.last = x.slice(FRAME - 64);
    for (let i = 0; i < 64; i++) a[576 + i] = a[574 - i];
    let m = new Float32Array(129 * 4),
      time = 4;
    const F = w["stft_conv.weight"];
    for (let t = 0; t < 4; t++)
      for (let k = 0; k < 129; k++) {
        let re = 0,
          im = 0;
        const p = k * 256,
          q = (k + 129) * 256,
          s = t * 128;
        for (let j = 0; j < 256; j++) {
          re += F[p + j] * a[s + j];
          im += F[q + j] * a[s + j];
        }
        m[k * 4 + t] = Math.sqrt(re * re + im * im);
      }
    for (const [n, i, o, stride] of [
      [1, 129, 128, 1],
      [2, 128, 64, 2],
      [3, 64, 64, 2],
      [4, 64, 128, 1],
    ])
      [m, time] = conv(m, i, time, w[`conv${n}.weight`], w[`conv${n}.bias`], o, stride);
    // LSTM。順に、入力・忘却・中身・出力の 4 つの門
    const g = new Float32Array(512),
      I = w["lstm_cell.weight_ih"],
      H = w["lstm_cell.weight_hh"],
      bi = w["lstm_cell.bias_ih"],
      bh = w["lstm_cell.bias_hh"],
      { h, c } = this;
    for (let o = 0; o < 512; o++) {
      let s = bi[o] + bh[o];
      for (let j = 0, p = o * 128; j < 128; j++, p++) s += I[p] * m[j] + H[p] * h[j];
      g[o] = s;
    }
    let out = w["final_conv.bias"][0];
    for (let j = 0; j < 128; j++) {
      c[j] = sigmoid(g[128 + j]) * c[j] + sigmoid(g[j]) * Math.tanh(g[256 + j]);
      h[j] = sigmoid(g[384 + j]) * Math.tanh(c[j]);
      if (h[j] > 0) out += w["final_conv.weight"][j] * h[j];
    }
    return sigmoid(out);
  }
}
/** 音を受け取り、声の始まり（start）・声の音（Int16Array）・終わり（end）を tell に渡す。
    返事を鳴らしている間は、通知音で止まらないように、まず maybe（声かもしれない）を渡し、声が続いたら start にする。
    短く終わったら、start の代わりに brief を渡す（「ストップ」か通知音かは、聞き取るまで分からない） */
export class Ear {
  constructor(w, tell) {
    this.vad = new Vad(w);
    this.tell = tell;
    this.before = [];
    this.levels = [];
    this.floor = 0.005;
    this.run = 0;
    this.silent = 0;
    this.length = 0;
    this.on = false;
    this.playing = false;
    this.held = null;
    this.voiced = 0;
  }
  push(frame) {
    const x = Float32Array.from(frame, (v) => v / 32768),
      level = Math.sqrt(x.reduce((n, v) => n + v * v, 0) / FRAME),
      p = this.vad.push(x);
    if (this.held) {
      this.held.push(frame);
      const loud = level >= this.need / 2; // 回り込みの声は、続きに数えない
      if (p >= 0.7 && loud) this.voiced++;
      this.silent = p < 0.55 || !loud ? this.silent + 1 : 0;
      if (this.voiced >= 12 || !this.playing) this.begin("start");
      else if (this.silent >= 10) {
        this.begin("brief");
        this.split();
      }
      return;
    }
    if (!this.on) {
      this.floor += (level - this.floor) * (level < this.floor ? 0.3 : 0.016);
      this.before.push(frame);
      if (this.before.length > 22) this.before.shift(); // 0.7 秒さかのぼって送る
      this.run = p >= 0.7 ? this.run + 1 : 0;
      this.levels.push(level);
      if (this.levels.length > 4) this.levels.shift();
      // 返事を鳴らしている間は、その回り込みも声なので、大きさでも確かめる。それ以外は、遠くのかすかな声だけを外す
      this.need = this.playing ? Math.max(this.floor * 8, 0.03) : 0.006;
      if (this.run < 4 || Math.max(...this.levels) < this.need) return;
      this.held = this.before.splice(0);
      this.silent = 0;
      this.voiced = this.run;
      if (this.playing) this.tell("maybe");
      else this.begin("start");
      return;
    }
    this.tell(frame);
    this.length++;
    this.silent = p < 0.55 ? this.silent + 1 : 0;
    if (this.silent >= 16 || this.length > 1560) this.split(); // 0.5 秒、声がなければ途切れ。50 秒続いたら、いったん切る
  }
  begin(how) {
    const frames = this.held;
    this.held = null;
    this.on = true;
    this.silent = this.length = 0;
    this.tell(how);
    for (const f of frames) this.tell(f);
  }
  /** ここまでの音を一区切りにする。話す相手が替わったときにも使う */
  split() {
    if (this.held) this.begin("brief");
    this.before = [];
    this.run = 0;
    if (this.on) {
      this.on = false;
      this.tell("end");
    }
  }
}
if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  const ready = fetch("/silero/vad.safetensors").then(async (r) => {
    if (!r.ok) throw new Error("声を見分けるデータ " + r.status);
    return weights(await r.arrayBuffer());
  });
  ready.then(
    () => postMessage({ type: "ready" }),
    (e) => postMessage({ type: "error", text: e.message }),
  );
  let ear = null,
    port = null;
  onmessage = async ({ data }) => {
    if (data.from) {
      // マイクを入れた。n は、どのマイクの音かを画面が見分けるための番号
      const w = await ready.catch(() => null),
        { n } = data;
      if (!w) return;
      port?.close();
      port = data.from;
      const mine = (ear = new Ear(w, (x) =>
        typeof x === "string"
          ? postMessage({ type: x, n })
          : postMessage({ type: "sound", n, pcm: x.buffer }, [x.buffer]),
      ));
      port.onmessage = (e) => {
        if (mine === ear) mine.push(e.data);
      };
    }
    if (data.stop) {
      port?.close();
      ear = port = null;
    }
    if (!ear) return;
    if ("playing" in data) ear.playing = data.playing;
    if (data.split) ear.split();
  };
}
