// 別の機械の nrt に、この機械の claude を使わせる側の役目。中継（relay.mjs）と、客を受けるサーバー（server.mjs）が使う
import { mkdirSync, readFileSync, statSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { PASTE } from "./text.mjs";

export const pasteDir = homedir() + "/.cache/nrt/pastes"; // 相手が貼ったものの置き場所
/** 1 週間より前に貼ったものを消す */
export function sweep() {
  try {
    for (const f of readdirSync(pasteDir))
      if (PASTE.test(f) && Date.now() - statSync(`${pasteDir}/${f}`).mtimeMs > 7 * 86400e3) rmSync(`${pasteDir}/${f}`);
  } catch {
    /* まだ無い */
  }
}

// 頼まれてできること。任意のコマンドは受けない
const DO = {
  prompt: (s, still, text) => s.terminal.prompt(String(text), still),
  keys: (s, still, ...k) => s.terminal.keys(still, ...k.filter((x) => /^(esc|enter|ctrl\+[a-z])$/.test(x))),
  blocked: (s) => s.terminal.blocked(),
  working: (s) => s.terminal.working(),
  past: (s) => s.past(),
  paste: (s, still, name, data) => {
    if (!PASTE.test(name)) throw new Error("ファイル名が違います");
    mkdirSync(pasteDir, { recursive: true });
    writeFileSync(`${pasteDir}/${name}`, Buffer.from(data, "base64"));
    return `${pasteDir}/${name}`;
  },
};
const WRITES = ["prompt", "keys", "paste"];

export class Far {
  beat = Date.now();
  waiting = new Map();
  count = 0;
  /** out: 1 つ送る。get: 番号から相手を探す。guard: 今は触れないなら投げる。
      who: その相手を選んでいるのは誰か（"me"・"other"・""）。select・leave: 選ぶ・離れる。相手を取り合う画面が無ければ要らない */
  constructor({ out, get, guard = () => {}, who = () => "", select = () => true, leave = () => {} }) {
    Object.assign(this, { out, get, guard, who, does: { ...DO, select, leave } });
  }
  hello() {
    this.out({ t: "hello", pasteDir });
  }
  added(s) {
    this.out({
      t: "added",
      c: s.client,
      cwd: s.cwd,
      born: s.born,
      kind: s.terminal.kind,
      name: s.terminal.name,
      who: this.who(s),
    });
  }
  removed(s) {
    this.out({ t: "removed", c: s.client });
  }
  owner(s) {
    this.out({ t: "owner", c: s.client, who: this.who(s) });
  }
  /** 出来事を知らせる。返事の要るものは、返事（無ければ undefined）を待つ。onCancel は、待つのをやめる関数を受け取る */
  hook(s, h, onCancel) {
    const n = ++this.count,
      asks = ["SessionStart", "UserPromptSubmit", "PermissionRequest"].includes(h.hook_event_name);
    const done = asks
      ? new Promise((ok) => {
          this.waiting.set(n, ok);
          onCancel?.(() => {
            if (this.waiting.delete(n)) {
              this.out({ t: "hookClosed", n });
              ok();
            }
          });
        })
      : undefined;
    this.out({ t: "hook", n, c: s.client, h });
    return done;
  }
  async take(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    this.beat = Date.now();
    if (m?.t === "beat") this.out({ t: "beat" });
    if (m?.t === "reply") {
      const ok = this.waiting.get(m.n);
      this.waiting.delete(m.n);
      ok?.(m.v ?? undefined);
    }
    if (m?.t !== "call") return;
    try {
      const s = this.get(m.c);
      if (!s) throw new Error("相手の Claude Code が終わっています");
      this.guard();
      if (!Object.hasOwn(this.does, m.act)) throw new Error("知らない頼みです: " + m.act);
      // 誰も選んでいなければ書ける（話した後で別の相手に切り替えても、その言葉は届けるため）。順番を待つものは、その番でもう一度確かめる
      const still = () => {
        this.guard();
        if (this.who(s) === "other") throw new Error("ほかの画面で使っています");
      };
      const writes = WRITES.includes(m.act);
      if (writes) still();
      this.out({ t: "result", n: m.n, v: await this.does[m.act](s, ...(writes ? [still] : []), ...m.a) });
    } catch (e) {
      this.out({ t: "result", n: m.n, e: e.message });
    }
  }
  /** 待たせているフックを、空の返事で端末の確認画面に戻す */
  close() {
    for (const ok of this.waiting.values()) ok();
    this.waiting.clear();
  }
}
