// 話す相手。誰と話しているか、会話を見ているだけか、を決めるのはここだけ。ほかは読むだけにする
import { readFileSync, writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export class Choice {
  current = null;
  /** current を見ているだけで、話せないか。相手が空いても、利用者が選ぶまではこのまま（誰もいない画面で読み上げないため） */
  looking = false;
  /** 選んだ相手の会話を読み終わって、画面に出したか。読んでいる間は、その相手の分をまだ出さない（読み終わったら、まとめて出す） */
  settled = true;
  #settling = 0; // 読み始めた回数
  #choosing = null; // 使えるかの返事を待っている相手
  #picks = 0; // 選んだ回数
  #lost = null; // 選んでいたのに、機械との接続が切れた相手。つなぎ直したら選び直す

  /** file: 選んだ相手を覚えておく場所。past: 会話を読む。
      on: 変わったときに呼ぶもの。clear（読み残しを捨てる）、abandon（話している途中の言葉を捨てる）、unask（許可の確認を端末に戻す）、
      owner（使っている画面が替わったことを客に知らせる）、list（一覧を出す）、show（選んでいる相手の分を出す） */
  constructor({ file, sessions, tell, past, on, log }) {
    Object.assign(this, { file, sessions, tell, past, on, log });
  }

  /** ほかの画面が使っていて、話せない相手か */
  barred(s) {
    return s.elsewhere || (this.looking && s === this.current);
  }
  /** この画面で話している相手か */
  has(s) {
    return s === this.current && !this.looking;
  }

  /** 話す相手を選ぶ。1 つの相手と話せる画面は 1 つだけなので、ほかの画面が使っていれば、会話を見るだけにする。
      take なら、こちらに移してもらう。選べたら true */
  async choose(s, take) {
    const mine = ++this.#picks;
    this.#choosing = null;
    if (this.has(s)) return true;
    if (s.elsewhere && !take) {
      this.select(s, true);
      return true;
    }
    if (s.host) {
      this.#choosing = s;
      let ok = false;
      try {
        ok = await s.claim(take);
      } catch (e) {
        this.log("claim", e.message);
      }
      // 待っている間に、選び直した
      if (mine !== this.#picks) {
        if (ok && s !== this.#choosing && !this.has(s)) s.leave();
        return s === this.#choosing || s === this.current;
      }
      this.#choosing = null;
      if (!this.sessions.has(s) || (!ok && !s.elsewhere)) return false;
    } else if (s.guest) {
      s.guest = null;
      s.elsewhere = false;
      this.on.unask(s);
    }
    this.select(s, s.elsewhere); // elsewhere は、選んだすぐ後に、ほかの画面に取られたとき
    return true;
  }

  /** 選んだことにする。look なら、見るだけ */
  select(s, look = false) {
    if (s === this.current && look === this.looking) return;
    if (s === this.current && look) return this.lose();
    const before = this.current;
    const held = !this.looking;
    this.looking = look;
    this.#lost = null;
    // 見ていた相手と話せるようになった
    if (s === before) {
      this.#remember();
      this.on.owner(s);
      if (this.settled) this.on.show(true);
      return;
    }
    this.release(before);
    this.current = s;
    if (held) before?.leave?.();
    this.on.owner(before);
    this.on.owner(s);
    s.unread = s.missed = false;
    this.#remember();
    this.on.clear(); // 前の相手の読み残しは捨てる
    this.settle({ type: "switch", client: s.client });
  }

  /** ほかの画面に移った。会話は見られるままにする */
  lose() {
    this.release(this.current);
    this.looking = true;
    this.on.clear();
    this.#remember();
    this.tell({ type: "away" });
    this.on.list();
    this.on.abandon(this.current);
  }

  /** 普段どおり起動したものの許可の確認は、画面で選んでいる間だけ受ける。離れたら、端末の確認画面に任せる */
  release(s = this.current) {
    if (s?.plain) s.pending?.done("closed");
  }

  /** 選んでいる相手の会話を読んでから、画面に出す */
  async settle(message, read = true) {
    const s = this.current;
    const mine = ++this.#settling;
    this.settled = false;
    let items;
    const until = Date.now() + 5000; // 読むのが遅くても、許可の確認などを待たせない
    for (let i = 0, n; s && Date.now() < until && read && i < 10 && n !== s.said; i++) {
      // 読んでいる間に発言が終わったら、それも入るように読み直す
      n = s.said;
      items = await Promise.race([
        this.past(s),
        sleep(until - Date.now()).then(() => items ?? [{ note: "前の会話を読むのに時間がかかっています" }]),
      ]);
      if (mine !== this.#settling) return; // 読んでいる間に、相手か画面が替わった
    }
    this.settled = true;
    this.tell({ ...message, items });
    this.on.show();
  }

  /** 選んでいた相手が一覧から消えていたら、誰も選んでいないことにする。ほかの相手には切り替えない（言葉が別のところに届くため）。
      cut は、終わったのではなく、機械との接続が切れたとき。消えていたら true */
  ended(cut) {
    const s = this.current;
    if (!s || this.sessions.has(s)) return false;
    if (cut) this.#lost = { client: s.client, born: s.born, look: this.looking };
    this.#none({ cut });
    return true;
  }
  /** 使わないことにした相手から離れる */
  leave(s) {
    if (this.#choosing === s) {
      this.#choosing = null;
      this.#picks++; // 使えると返ってきても、選ばない
    }
    if (s !== this.current) return;
    this.release(s);
    if (!this.looking) s.leave?.();
    this.#none({ off: true });
    this.#remember();
    this.on.owner(s);
  }
  #none(why) {
    this.current = null;
    this.looking = false;
    this.settled = true;
    this.#settling++;
    this.on.clear();
    this.tell({ type: "gone", ...why });
  }
  /** 増えた相手の中に、接続が切れるまで選んでいたものがあれば、選び直す */
  resume(added) {
    const lost = this.#lost;
    const back =
      lost &&
      !this.current &&
      added.find((s) => s.client === lost.client && s.born === lost.born && !this.sessions.isOff(s));
    if (back && lost.look) this.select(back, true);
    else if (back && !this.#choosing) this.choose(back); // 返事の前にまた切れたら、覚えておいて次に選び直す
  }

  /** 見ているだけのものは覚えない（起動し直したときに、取り返さない） */
  #remember() {
    const { client, host, born } = this.current ?? {};
    try {
      writeFileSync(this.file, this.looking || !client ? "" : client + (host ? "\n" + born : ""), { mode: 0o600 });
    } catch (e) {
      this.log("current", e.message);
    }
  }
  /** サーバーだけを起動し直したとき。前に選んでいた相手を選び直す */
  recall() {
    let client = "";
    let born;
    try {
      [client, born] = readFileSync(this.file, "utf8").split("\n");
    } catch {
      /* まだ選んでいない */
    }
    if (born) this.#lost = { client, born }; // 別の機械の相手は、つながってから選ぶ
    const s = this.sessions.get(client);
    if (s && !this.sessions.isOff(s)) this.select(s);
  }
}
