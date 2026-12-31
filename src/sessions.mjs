// つながっている Claude Code の一覧と、1 つずつの状態。登録ファイルから作るので、サーバーを起動し直しても元に戻る。
// 登録ファイルは、nrt claude で起動したものは nrt が（番号.json）、普段どおり起動したものはプラグインのフックが（claude の PID）書く
import { closeSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { history } from "./text.mjs";
import { bornAt, bornAtSync, choose, open, parents } from "./terminals.mjs";

export class State {
  host = null; // いる機械の名前。この機械なら null
  turn = false; // Claude が作業中か（フックで知る）
  lastReply = ""; // 直前の返事。言い終わりの判定に使う
  transcript = ""; // 会話の記録の場所
  session = undefined; // Claude Code の会話の番号
  pending = null; // 答えを待っている許可の確認
  held = new Map(); // 保留にした操作（番号 → 中身）
  approved = new Map(); // 後から許可した操作（中身の鍵 → 期限）。許可は同じ操作に 1 回だけ、10 分まで
  readers = new Map(); // 書いている途中の返事（番号 → Reader）
  hushed = new Set();
  silent = false; // 読むのを止めた、書いている途中の返事の番号と、いま出している文がその返事のものか
  live = []; // 書いている途中の返事のうち、もう届いた分。途中で切り替えたときに出す
  screen = []; // 画面に出した文と時刻
  dropped = 0; // この相手への、話している途中の言葉を捨てた回数
  attached = []; // 貼ったもののうち、まだ渡していないもの
  said = 0; // 発言が増えるたびに進む数。声を止めている画面が、読み直すかどうかを決める
  missed = false; // 選ばれているのに画面がつながっていない間に、発言があったか
  line = ""; // ステータスラインの文字
  unread = false; // 選んでいない間に返事が終わったか
  elsewhere = false; // ほかの画面で選ばれているか。声を届けられるのは、選んでいる 1 つの画面だけ
  guest = null; // この機械の相手を選んでいる、別の機械の nrt（server.mjs の客）
  sent = []; // この画面から入力した言葉（空白をそろえた形）。端末やほかの画面で入力したものと見分ける
  asked = new Set(); // 答えを待っている許可の確認を、端末に戻す関数（server.mjs の hookAll）
  briefed = undefined; // 声で話すときの説明書を渡した会話の番号（普段どおり起動したものだけ）
}
/** この機械で動いている Claude Code */
export class Session extends State {
  constructor({ client, cwd, pid, born, terminal, env, file, plain = false, transcript = "", guard = () => {} }) {
    super();
    Object.assign(this, { client, cwd, pid, file, plain, transcript, env });
    // 登録したときと起動時刻が違えば、番号が使い回された別のプロセス
    this.born = bornAtSync(pid);
    // 時刻の形（空白が入る）なら、前の版のプラグインが書いたもの
    if (!this.born || (born && born !== (born.includes(" ") ? bornAtSync(pid, true) : this.born)))
      throw new Error("gone");
    const [kind, ...place] = terminal.split(" ");
    this.terminal = open(
      { kind, id: place.join(" ") },
      () => this.turn,
      env,
      async () => {
        guard(); // 中継が、ほかの中継に譲ったときに止める
        if (this.born !== (await bornAt(pid))) throw new Error("相手の Claude Code が終わっています");
      },
    );
  }
  /** 前の会話。始まったばかりなら、記録はまだ無い。mark なら、thoughts はこの続きから読む */
  async past(mark) {
    try {
      const all = readFileSync(this.transcript);
      if (mark) this.#read = { file: this.transcript, to: all.lastIndexOf(10) + 1 };
      return history(all.toString());
    } catch {
      return [];
    }
  }
  #read = {}; // 会話の記録を、どこまで読んだか
  /** 前に読んだ後に増えた、作業の途中のまとめ。初めてなら、今の終わりから */
  thoughts() {
    let fd;
    try {
      const size = statSync(this.transcript).size,
        { file, to } = this.#read;
      if (file !== this.transcript || size < to) this.#read = { file: this.transcript, to: size };
      if (size <= this.#read.to) return [];
      const more = Buffer.alloc(Math.min(size - this.#read.to, 4 << 20));
      fd = openSync(this.transcript, "r");
      const end = more.subarray(0, readSync(fd, more, 0, more.length, this.#read.to)).lastIndexOf(10) + 1;
      this.#read.to += end || (more.length === 4 << 20 ? more.length : 0); // 長すぎる 1 行は飛ばす
      return history(more.toString("utf8", 0, end), Infinity).filter((x) => x.think);
    } catch {
      return [];
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}
/** フックで分かったことを覚える。会話の記録の場所と、作業中か */
export function note(s, h) {
  if (h.transcript_path) s.transcript = h.transcript_path;
  if (h.hook_event_name === "UserPromptSubmit") s.turn = true;
  if (["Stop", "StopFailure", "Interrupt"].includes(h.hook_event_name)) s.turn = false;
}

/** 届いた順が入れ替わることのある、返事の切れ端を並べ直す。欠けた分は少し待って、来なければあきらめる */
export class Ordered {
  next = 0;
  early = new Map();
  constructor(use, wait = 500) {
    this.use = use;
    this.wait = wait;
  }
  push(index, x) {
    if (!(index > this.next)) {
      this.use(x);
      if (index === this.next) this.next++;
    } else this.early.set(index, x);
    while (this.early.has(this.next)) {
      const y = this.early.get(this.next);
      this.early.delete(this.next++);
      this.use(y);
    }
    clearTimeout(this.timer);
    if (this.early.size)
      this.timer = setTimeout(() => {
        this.next = Math.min(...this.early.keys());
        const y = this.early.get(this.next);
        this.early.delete(this.next);
        this.push(this.next, y);
      }, this.wait);
  }
}
/** フックが書いた「名前=値」の行を読む */
function readPlain(file, pid) {
  const env = Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  const { cwd, transcript, born, ...rest } = env,
    t = choose(parents(pid), rest);
  return t && cwd
    ? { client: "p" + pid, cwd, transcript, born, pid, terminal: `${t.kind} ${t.id}`, env: rest, file, plain: true }
    : null; // どの道具の中でもなければ、文字を送れない
}
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
/** 相手の設定を覚えるときの名前。claude を起動し直しても変わらない、機械とフォルダー */
export const placeOf = (s) => `${s.host ?? ""}:${s.cwd}`;
export class Sessions {
  list = new Map();
  off = new Set(); // nrt で使わない相手（placeOf）
  isOff(s) {
    return this.off.has(placeOf(s));
  }
  skipped = new Map(); // 話せないと分かった登録ファイル → 更新時刻
  constructor(dir, plainDir, { alive = running, plain = readPlain, guard } = {}) {
    Object.assign(this, { dir, plainDir, alive, plain, guard });
  }
  /** 登録ファイルを読み直す。終わったものはファイルも消す。増えたものと減ったものを返す */
  scan() {
    const added = [],
      removed = [];
    let names = [];
    try {
      names = readdirSync(this.dir).filter((f) => /^[0-9a-f]+\.json$/.test(f));
    } catch {
      /* まだ無い */
    }
    for (const f of names) {
      const client = f.slice(0, -5);
      if (this.list.has(client)) continue;
      const file = `${this.dir}/${f}`;
      let s;
      try {
        s = new Session({ ...JSON.parse(readFileSync(file, "utf8")), client, file });
      } catch (e) {
        if (e.message === "gone") rmSync(file, { force: true });
        continue;
      }
      this.list.set(client, s);
      added.push(s);
    }
    let pids = [];
    try {
      pids = readdirSync(this.plainDir)
        .filter((f) => /^\d+$/.test(f))
        .map(Number);
    } catch {
      /* プラグインが無い */
    }
    for (const pid of pids) {
      const file = `${this.plainDir}/${pid}`;
      if (!this.alive(pid)) {
        if (!this.list.has("p" + pid)) rmSync(file, { force: true });
        continue;
      }
      try {
        const time = statSync(file).mtimeMs;
        if (this.list.has("p" + pid) || this.skipped.get(file) === time) continue;
        const found = this.plain(file, pid);
        if (!found) {
          this.skipped.set(file, time);
          continue;
        }
        const s = new Session({ ...found, guard: this.guard });
        this.list.set(s.client, s);
        added.push(s);
      } catch (e) {
        if (e.message === "gone") rmSync(file, { force: true });
      }
    }
    for (const s of this.list.values())
      if (!s.host && !this.alive(s.pid)) {
        this.list.delete(s.client);
        removed.push(s);
        rmSync(s.file, { force: true });
        if (!s.plain) rmSync(`${dirname(this.dir)}/input-${s.client}.sock`, { force: true }); // wrap.mjs が消せずに終わったとき
      }
    return { added: added.filter((s) => this.list.has(s.client)), removed };
  }
  get(client) {
    return this.list.get(client) ?? null;
  }
  has(s) {
    return this.list.get(s?.client) === s && s != null;
  }
  /** 許可の確認の番号から、どの相手のものかを探す */
  asking(id) {
    return [...this.list.values()].find((s) => s.pending?.id === id || s.held.has(id)) ?? null;
  }
  /** 画面の一覧。機械と、端末の道具ごとにまとめる。名前はフォルダー名で、同じ名前があれば親のフォルダーも付ける */
  /** 使わない相手。今は動いていないものも、戻せるように出す */
  offView() {
    const here = this.view(null, true),
      seen = new Set(here.map((x) => x.place));
    return [...here, ...[...this.off].filter((x) => !seen.has(x)).map((place) => ({ place, gone: true }))];
  }
  view(current, off = false) {
    const all = [...this.list.values()].filter((s) => this.isOff(s) === off),
      same = (s) => all.filter((x) => x.host === s.host && basename(x.cwd) === basename(s.cwd)).length > 1;
    const tool = (s) =>
      ({ herdr: "Herdr", "herdr-core": "Herdr Core", rex: "Rex", tmux: "tmux", wrap: "直接" })[s.terminal.kind];
    return all
      .sort((a, b) => (a.host ?? "").localeCompare(b.host ?? "") || tool(a).localeCompare(tool(b)))
      .map((s) => ({
        client: s.client,
        place: placeOf(s),
        host: s.host,
        tool: tool(s),
        name: same(s) ? `${basename(dirname(s.cwd))}/${basename(s.cwd)}` : basename(s.cwd) || s.cwd,
        title: `${s.host ? s.host + ": " : ""}${s.cwd}（${s.terminal.name}）`,
        current: s === current,
        elsewhere: s.elsewhere,
        ask: !!s.pending || s.held.size > 0,
        unread: s.unread,
        working: s.turn,
        said: s.said,
      }));
  }
}
