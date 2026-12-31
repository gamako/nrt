// 読み上げの列。文を順に声にして画面に送る。利用者が話している間は待ち、割り込まれたら残りを捨てる
import { readFileSync } from "node:fs";
import { read, readings } from "./text.mjs";

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms).unref()); // この列だけのために、動き続けない

/** この機械で動いている VOICEVOX */
export class Voicevox {
  constructor({ url, speaker, speed }) {
    Object.assign(this, { url, speaker, speed });
  }
  /** 動いているか */
  up() {
    return fetch(this.url + "/version", { signal: AbortSignal.timeout(1500) }).then(
      (r) => r.ok,
      () => false,
    );
  }
  async make(text) {
    const q = await (await this.post(`/audio_query?speaker=${this.speaker}&text=${encodeURIComponent(text)}`)).json();
    q.speedScale = this.speed;
    const r = await this.post(`/synthesis?speaker=${this.speaker}`, JSON.stringify(q));
    return Buffer.from(await r.arrayBuffer());
  }
  async post(path, body) {
    const r = await fetch(this.url + path, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", connection: "close" },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error("voicevox " + r.status);
    return r;
  }
}

export class Talk {
  queue = [];
  making = null; // 声にしている途中の文の番号
  epoch = 0; // 読み残しを捨てるたびに変わる。声にしている間に捨てられたことを知るため
  holdUntil = 0; // 物音で止めた文を、画面が頼み直すまで、後の文を待たせる
  maker = "kome"; // 声を作るところ。kome はブラウザの中、voicevox はこの機械の VOICEVOX
  texts = new Map(); // 番号 → 読み上げた文（読み直しと、どこまで読んだかを知るため）
  audios = new Map(); // 番号 → VOICEVOX で作った声
  lastId = Date.now();

  /** tell: 画面に送る。busy: 利用者の話が続いているか。yomi: 読みの辞書の場所 */
  constructor({ tell, busy, fail, log, voicevox, speed, yomi }) {
    Object.assign(this, { tell, busy, fail, log, voicevox, speed, yomi });
    this.run();
  }

  /** 文に番号を付けて覚える。読み上げるのは push してから */
  number(text) {
    this.texts.set(++this.lastId, text);
    if (this.texts.size > 1000) this.texts.delete(this.texts.keys().next().value);
    return this.lastId;
  }
  push(...items) {
    this.queue.push(...items);
  }
  /** 物音で止めた文を、先に読み直す */
  unshift(...items) {
    this.queue.unshift(...items);
    this.holdUntil = 0;
  }

  /** 読み残しを、画面に知らせずに捨てる */
  clear() {
    this.epoch++;
    this.queue = [];
    this.making = null;
  }
  /** 読み残しを捨てて、どれを捨てたかを画面に知らせる（「続きを読む」で読み直せる） */
  drop() {
    const ids = [...(this.making ? [this.making] : []), ...this.queue.map((q) => q.id)];
    this.clear();
    if (ids.length) this.tell({ type: "cut", ids });
  }

  /** 読みの辞書。Claude や利用者が書き足したら、次の文から効くように、毎回読む */
  readings() {
    try {
      return readings(readFileSync(this.yomi, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") this.log("yomi", e.message);
      return new Map();
    }
  }

  async run() {
    for (;;) {
      if (!this.queue.length || this.busy() || Date.now() < this.holdUntil) {
        await sleep(30);
        continue;
      }
      const { id, text: raw } = this.queue.shift();
      const text = read(raw, this.readings());
      if (this.maker === "kome") this.tell({ type: "say", id, text, speed: this.speed });
      else await this.make(id, text);
    }
  }
  async make(id, text) {
    const mine = this.epoch;
    this.making = id;
    try {
      const bytes = await this.voicevox.make(text);
      while (mine === this.epoch && this.busy()) await sleep(30);
      if (mine !== this.epoch) return;
      this.audios.set(id, bytes);
      if (this.audios.size > 40) this.audios.delete(this.audios.keys().next().value);
      this.tell({ type: "say", id, text });
    } catch (e) {
      this.fail("声にできませんでした", e);
    }
    if (mine === this.epoch) this.making = null;
  }
}
