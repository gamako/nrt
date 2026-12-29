// つながっている Claude Code の一覧と、1 つずつの状態。nrt が書いた登録ファイル（番号.json）から作るので、サーバーを起動し直しても元に戻る
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { open } from "./terminals.mjs";

export class Session {
  turn = false;        // Claude が作業中か（フックで知る）
  lastReply = "";      // 直前の返事。言い終わりの判定に使う
  transcript = "";     // 会話の記録の場所
  session = undefined; // Claude Code の会話の番号
  pending = null;      // 答えを待っている許可の確認
  held = new Map();    // 保留にした操作（番号 → 中身）
  approved = new Map(); // 後から許可した操作（中身の鍵 → 期限）。許可は同じ操作に 1 回だけ、10 分まで
  readers = new Map(); // 書いている途中の返事（番号 → Reader）
  live = [];           // 書いている途中の返事のうち、もう届いた分。途中で切り替えたときに出す
  screen = [];         // 画面に出した文と時刻
  attached = [];       // 貼ったもののうち、まだ渡していないもの
  unread = false;      // 選んでいない間に返事が終わったか
  constructor({ client, cwd, pid, terminal, env }) {
    Object.assign(this, { client, cwd, pid });
    const [kind, ...place] = terminal.split(" ");
    this.terminal = open({ kind, id: place.join(" ") }, () => this.turn, env);
  }
}

const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
export class Sessions {
  list = new Map();
  constructor(dir, alive = running) { this.dir = dir; this.alive = alive; }
  /** 登録ファイルを読み直す。終わったものはファイルも消す。増えたものと減ったものを返す */
  scan() {
    const added = [], removed = [];
    let names = []; try { names = readdirSync(this.dir).filter((f) => /^[0-9a-f]+\.json$/.test(f)); } catch { /* まだ無い */ }
    for (const f of names) {
      const client = f.slice(0, -5);
      if (this.list.has(client)) continue;
      let s; try { s = new Session({ ...JSON.parse(readFileSync(`${this.dir}/${f}`, "utf8")), client }); } catch { continue; } // 書いている途中か、壊れている
      this.list.set(client, s); added.push(s);
    }
    for (const s of this.list.values()) if (!this.alive(s.pid)) {
      this.list.delete(s.client); rmSync(`${this.dir}/${s.client}.json`, { force: true }); removed.push(s);
    }
    return { added: added.filter((s) => this.list.has(s.client)), removed };
  }
  get(client) { return this.list.get(client) ?? null; }
  has(s) { return this.list.get(s?.client) === s && s != null; }
  /** 許可の確認の番号から、どの相手のものかを探す */
  asking(id) { return [...this.list.values()].find((s) => s.pending?.id === id || s.held.has(id)) ?? null; }
  /** 画面の一覧。名前はフォルダー名で、同じ名前があれば親のフォルダーも付ける */
  view(current) {
    const all = [...this.list.values()], same = (s) => all.filter((x) => basename(x.cwd) === basename(s.cwd)).length > 1;
    return all.map((s) => ({
      client: s.client, name: same(s) ? `${basename(dirname(s.cwd))}/${basename(s.cwd)}` : basename(s.cwd) || s.cwd, title: `${s.cwd}（${s.terminal.name}）`,
      current: s === current, ask: !!s.pending || s.held.size > 0, unread: s.unread, working: s.turn,
    }));
  }
}
