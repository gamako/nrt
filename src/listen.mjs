// 聞き取り → 言い終わりの判定 → 渡す。声は一区切りずつ届き、言い終わったと判断するまで言葉をためる
import { whyNotHeard } from "./gateway.mjs";
import { answer, ending, isCancel, isStop } from "./text.mjs";

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const LONG = 20 * 32000; // 聞き直しに使う音の長さの上限（20 秒）

/** 形だけで決めるときの、待つ長さ。話しかけた声かどうかは見分けられないので、全部渡す。長く話した後の間は、短めに切り上げる */
function judgeByShape(text) {
  const e = ending(text);
  const more = text.length > 60 ? 2000 : 3500;
  return { addressed: 1, thinking: e === "hum" ? 1 : 0, wait: { end: 500, maybe: 1500, more }[e] };
}

export class Listen {
  // 画面で選ぶもの
  onMac = false; // この Mac の中で文字にするか。失敗しても、声を外に送って代わりにすることはしない
  byShape = false; // 言い終わりを、言葉の終わりの形と間の長さだけで決めるか（外に送らない）
  careful = false; // 途中の文字と聞き直しを使うか。使わなければ、料金は 4 分の 1 ほど

  // 届いた声
  speaking = 0; // 話し始めた時刻。話していなければ 0
  uttering = new Map(); // 話している一区切り（画面が付けた番号 → 始まりと相手）。終わりが届いたら 1 回だけ使う
  segments = []; // 文字にするのを待っている声
  hearing = false;
  peeking = false;
  cancels = 0; // 取り消した回数。文字にしている間に取り消されたことを知るため

  // 渡す前の言葉
  words = "";
  to = null; // 渡す相手。話し始めたときに選んでいた相手で、後から切り替えても変わらない
  spoken = null; // 話した時刻
  addressed = true; // Claude に話しかけた言葉か
  deadline = 0; // 続きが来なければ渡す時刻
  // 渡す前の言葉は、音も取っておく。息つぎの後の声が来たら、前の音とつなげて全体を聞き直す（前後が分かるほうが正確になるため）。
  // 長くなったら（料金を抑えるため）、それまでの文字は決まりにして（fixed）、そこからの音だけをつなげる
  sound = [];
  fixed = "";

  /** submit・ignore: 言葉を渡す・渡さなかったことにする。isCurrent: 画面で選んでいる相手か。ほかは server.mjs のもの */
  constructor({ gateway, macEar, talk, tell, tellTo, say, submit, ignore, isCurrent, fail, log }) {
    Object.assign(this, { gateway, macEar, talk, tell, tellTo, say, submit, ignore, isCurrent, fail, log });
    this.run();
  }

  get isSpeaking() {
    return this.speaking && Date.now() - this.speaking < 60000;
  }
  /** 利用者の話が続いているか。息つぎの間や、渡す前の言葉があるときも含む。この間は読み上げを待たせる */
  get talking() {
    return this.isSpeaking || this.hearing || this.segments.length > 0 || this.words !== "";
  }

  // ---- 画面から
  /** 話し始めた。brief は、読み上げ中の短い音。通知音かもしれないので、言葉が聞き取れるまで読み上げを止めない */
  start(u, { brief, s, reading }) {
    if (!brief) {
      if (!this.talking) this.talk.drop(); // 読み残しは捨てる。話の途中（息つぎの後）なら、待たせている文なので残す
      this.speaking = Date.now();
    }
    this.uttering.set(u, { brief, from: Date.now(), s, reading });
  }
  /** 一区切りの始まりを取り出す。知らない声なら undefined */
  take(u) {
    const began = this.uttering.get(u);
    this.uttering.delete(u);
    return began;
  }
  add(pcm, began) {
    this.segments.push({ pcm, ...began, to: Date.now() });
  }
  /** まだ渡していない言葉と、話している途中の声を捨てる */
  cancel() {
    this.cancels++;
    this.forget();
    this.segments = [];
    this.uttering.clear();
    this.speaking = 0;
    this.tell({ type: "cancelled" });
  }
  /** この相手と話せなくなった。話している途中の声や、渡す前の言葉は捨てる。移った後の分まで、あとで届かないように */
  abandon(s) {
    s.dropped++;
    if (this.to === s) this.forget();
    this.segments = this.segments.filter((x) => x.s !== s);
    for (const x of this.uttering.values()) if (x.s === s) x.s = null;
  }
  /** 言葉を捨てたら変わる印。相手ごとに捨てた分は、ほかの相手への言葉には響かない */
  mark(s) {
    return `${this.cancels}.${s?.dropped}`;
  }
  forget() {
    this.words = this.fixed = "";
    this.sound = [];
    this.to = null;
  }

  // ---- 文字にする
  async hear(pcm, s) {
    if (this.onMac || !this.gateway.key()) return (await this.macEar.hear(pcm)).trim();
    return this.gateway.transcribe(pcm, s.session);
  }
  /** 続きの声を聞き取る。声が無ければ ""。alone はその声だけの言葉、all は渡す前の言葉の全体 */
  async hearMore(pcm, s) {
    const joined = [...this.sound, pcm];
    const again = this.careful && this.sound.length > 0 && joined.reduce((n, x) => n + x.length, 0) <= LONG;
    const rehear = () =>
      this.hear(Buffer.concat(joined), s).catch((e) => {
        this.log("rehear", e.message);
        return "";
      });
    const [alone, whole] = await Promise.all([this.hear(pcm, s), again ? rehear() : ""]);
    if (!alone) return { alone };
    const before = this.words.slice(this.fixed.length);
    // 聞き直しで大きく減ったときは、言葉が抜けたとみて、つなげただけのものを使う
    if (again && whole.length >= (before.length + alone.length) * 0.6)
      return { alone, all: this.fixed + whole, keep: () => (this.sound = joined) };
    const keep = () => {
      this.fixed = this.words;
      this.sound = [pcm];
    };
    return { alone, all: this.words + alone, keep };
  }
  /** 話している途中の声を、画面に出すためだけに聞き取る。渡す言葉は、途切れてから聞き直す */
  async peek(u, pcm) {
    const began = this.uttering.get(u);
    if (!this.careful || this.peeking || !began?.s || pcm.length < 32000) return;
    const mine = this.mark(began.s);
    this.peeking = true;
    try {
      const text = await this.hear(pcm, began.s);
      if (text && mine === this.mark(began.s) && this.uttering.has(u) && (!this.to || this.to === began.s))
        this.tellTo(began.s, { type: "heard", text: this.words + text });
    } catch (e) {
      this.log("peek", e.message);
    } finally {
      this.peeking = false;
    }
  }

  // ---- 言い終わりを決めて渡す
  async judge(text, s) {
    if (this.byShape || !this.gateway.key()) return judgeByShape(text);
    return this.gateway.judge(text, s.lastReply, s.session);
  }
  /** たまっている言葉を、話していた相手に渡す */
  async flush() {
    const { to, words, spoken } = this;
    this.forget();
    if (this.addressed) await this.submit(to, words, spoken);
    else this.ignore(to, words, spoken);
  }
  async run() {
    for (;;) {
      await sleep(30);
      if (this.segments.length) await this.next(this.segments.shift());
      else if (this.words && !this.isSpeaking && Date.now() >= this.deadline) await this.flush();
    }
  }
  async next({ pcm, s, ...when }) {
    if (this.words && this.to !== s) await this.flush(); // 別の相手への言葉とは、つなげない
    this.hearing = true;
    const mine = this.mark(s);
    let more;
    try {
      more = await this.hearMore(pcm, s);
    } catch (e) {
      return this.notHeard(e);
    } finally {
      this.hearing = false;
    }
    if (mine !== this.mark(s)) return;
    const text = more.alone;
    if (!text) return this.noise(s);
    if (when.brief && this.isCurrent(s)) {
      this.tell({ type: "hush" });
      this.talk.drop();
    }
    if (s.pending && this.answered(s, text)) return;
    if (this.words && isCancel(text)) return this.cancel(); // 話しかけの言葉としての「取り消して」は、相手に渡す
    this.spoken = this.words ? { ...this.spoken, to: when.to } : when;
    more.keep();
    this.words = more.all;
    this.to = s;
    this.tellTo(s, { type: "heard", text: this.words });
    if (!this.isSpeaking) await this.decide(s, mine);
  }
  notHeard(e) {
    const why = whyNotHeard(e);
    if (!why) return this.fail("聞き取れませんでした", e);
    this.log("聞き取れませんでした", e.message, e.cause?.code ?? "");
    this.tell({ type: "error", text: why });
  }
  /** 通知音などの物音だった。話の途中でなければ、止めた文を読み直させる */
  noise(s) {
    if (this.words || this.segments.length || this.isSpeaking || !this.isCurrent(s)) return;
    this.talk.holdUntil = Date.now() + 700;
    this.tell({ type: "noise" });
  }
  /** 許可の確認を待っているときの、はい・いいえ。返事として扱ったら true */
  answered(s, text) {
    const a = answer(text) ?? (isStop(text) ? "deny" : null);
    if (!a) return false;
    this.tellTo(s, { type: "heard", text });
    if (a === "deny") s.pending.done("deny");
    else this.say(s, "許可は、画面のボタンでお願いします。");
    return true;
  }
  /** いつ渡すかを決める */
  async decide(s, mine) {
    if (isStop(this.words)) {
      this.addressed = true;
      this.deadline = 0;
      return;
    }
    try {
      const j = await this.judge(this.words, s);
      if (mine !== this.mark(s)) return;
      this.addressed = j.addressed >= 0.35;
      // 考えているだけなら渡さずに待ち、続きの言葉とつなげる
      const think = this.addressed && j.thinking >= 0.6;
      if (think) this.tellTo(s, { type: "waiting", text: this.words });
      const wait = j.wait ?? (j.finished >= 0.5 ? 0 : j.finished >= 0.2 ? 1500 : 3500);
      this.deadline = Date.now() + (think ? 5000 : wait);
    } catch (e) {
      this.log("judge", e.message);
      this.addressed = true;
      this.deadline = Date.now() + 1500;
    }
  }
}
