// 読み上げの出来事を、ほかのアプリ（声に合わせて口を動かすマスコットなど）に知らせる。鳴らすのは画面で、ここは画面から聞いたことを配るだけ。
// 流れは SSE。hello {v:1} の後、1 回の再生（play）ごとに speech.ready・scheduled と、終わりに ended か cut のどちらか 1 つを送る。
// 種類や項目を足すだけなら v は変えない。今あるものの意味や形を変えるときに上げる
const KEEP = 40; // 置いておく音の数
const isNumber = (n) => Number.isSafeInteger(n) && n > 0;

export class Speech {
  listeners = new Set();
  plays = new Map();
  sounds = new Map();
  forgotten = 0;
  /** changed: 聞いている相手が、いるようになった・いなくなったときに呼ぶ */
  constructor(changed) {
    this.changed = changed;
    setInterval(() => {
      for (const l of this.listeners) l.write(": alive\n\n");
    }, 15000).unref();
  }
  get on() {
    return this.listeners.size > 0;
  }
  listen(res) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.write('event: hello\ndata: {"v":1}\n\n');
    this.listeners.add(res);
    if (this.listeners.size === 1) this.changed();
    res.on("close", () => {
      this.listeners.delete(res);
      if (!this.on) {
        this.sounds.clear();
        this.plays.clear();
        this.changed();
      }
    });
  }
  /** 1 回の再生。知らせる先は、始まったときに聞いていた相手だけ（途中からの相手には、次の再生から） */
  play(play, id) {
    let p = this.plays.get(play);
    if (!p && this.on && play > this.forgotten) {
      this.plays.set(play, (p = { id, to: [...this.listeners], told: false, over: false, did: new Set() }));
      this.tidy();
    }
    return p?.over ? null : p;
  }
  /** 終わったものだけ、古い順に忘れる（番号は増えるだけなので、そこまでの知らない番号は、もう終わったもの）。鳴り終わっていないものは残す */
  tidy() {
    if (this.plays.size > 500)
      for (const [n, p] of this.plays)
        if (p.over) {
          this.plays.delete(n);
          this.forgotten = Math.max(this.forgotten, n);
          if (this.plays.size <= 500) break;
        }
  }
  /** 送り直しで同じ知らせが 2 度来ても、1 度だけ送る */
  send(p, name, data) {
    if (p.did.has(name)) return;
    p.did.add(name);
    p.told = true;
    for (const l of p.to)
      if (this.listeners.has(l)) l.write(`event: speech.${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  /** 音が取れるようになった。もう終わった再生の分は捨てる */
  ready(play, id, sound) {
    if (!isNumber(play) || !isNumber(id) || !sound) return;
    const p = this.play(play, id);
    if (!p) return;
    this.sounds.set(play, sound);
    if (this.sounds.size > KEEP) this.sounds.delete(this.sounds.keys().next().value);
    this.send(p, "ready", { id, play });
  }
  scheduled(play, id, at) {
    if (!isNumber(play) || !isNumber(id) || !Number.isFinite(at)) return;
    const p = this.play(play, id);
    if (p) this.send(p, "scheduled", { id, play, at });
  }
  ended(play) {
    const p = this.plays.get(play);
    if (!p || p.over) return;
    p.over = true;
    if (p.told) this.send(p, "ended", { id: p.id, play });
  }
  /** plays が無ければ、終わっていないものすべて（画面が閉じたときなど、画面からは知らせが来ないとき） */
  cut(plays = [...this.plays.keys()], at = Date.now()) {
    if (!Array.isArray(plays) || !Number.isFinite(at)) return;
    const gone = new Map(); // 相手ごとに 1 つにまとめる
    for (const n of new Set(plays)) {
      const p = this.plays.get(n);
      if (!p) {
        if (isNumber(n) && this.on) {
          this.plays.set(n, { over: true });
          this.tidy();
        }
        continue;
      } // 音が後から届いても、知らせない
      if (p.over) continue;
      p.over = true;
      if (p.told) for (const l of p.to) if (this.listeners.has(l)) gone.set(l, [...(gone.get(l) ?? []), n]);
    }
    for (const [l, list] of gone) l.write(`event: speech.cut\ndata: ${JSON.stringify({ plays: list, at })}\n\n`);
  }
}
