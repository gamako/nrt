// 画面に貼った画像・文章・ファイル。置き場所に書き、番号で覚える
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { PASTE, imageType, safeName } from "./text.mjs";

const KIND = { txt: "文章", file: "ファイル" }; // ほかは画像
const WEEK = 7 * 86400e3;

export class Pastes {
  items = new Map(); // 番号 → 場所と種類
  lastId = Date.now();

  /** 7 日過ぎたものは消す */
  constructor(dir, log) {
    this.dir = dir;
    try {
      for (const f of readdirSync(dir))
        if (PASTE.test(f) && Date.now() - statSync(`${dir}/${f}`).mtimeMs > WEEK) rmSync(`${dir}/${f}`);
    } catch (e) {
      log("pastes", e.message);
    }
  }

  /** 置いて、番号を返す。send は、別の機械の相手に同じものを送り、そこでの場所を返す（手元の相手なら無し） */
  async add(bytes, isText, name, send) {
    const type = isText ? "txt" : (imageType(bytes) ?? "file");
    const called = type === "file" ? safeName(name) : undefined;
    const id = ++this.lastId;
    const file = called ? `${id}-${called}` : `${id}.${type}`;
    const path = `${this.dir}/${file}`;
    writeFileSync(path, bytes, { mode: 0o600 });
    const there = send ? await send(file, bytes) : path; // 画面に出すのは、いつも手元のもの
    const text = isText ? bytes.toString("utf8").slice(0, 300) : undefined;
    this.items.set(id, { path, there, type, name: called, text });
    return id;
  }

  remove(id) {
    rmSync(this.items.get(id).path, { force: true });
    this.items.delete(id);
  }

  /** 画面に出す形 */
  listed(ids) {
    return ids.map((id) => ({ id, text: this.items.get(id).text, name: this.items.get(id).name }));
  }

  /** 相手に渡す言葉に付ける、場所の目印 */
  tag(id) {
    const p = this.items.get(id);
    return `[${KIND[p.type] ?? "画像"} ${p.there}]`;
  }

  /** 画像なら、その種類と中身 */
  image(id) {
    const p = this.items.get(id);
    return p && !KIND[p.type] ? { type: "image/" + p.type, bytes: readFileSync(p.path) } : null;
  }

  /** 記録に出てくる貼ったもの。手元の置き場所に残っているものだけ、番号を返す。dir は相手の機械での置き場所で、ファイル名だけを使う */
  known(there, dir) {
    const [file, id, plain, name] = there.startsWith(dir + "/") ? (PASTE.exec(there.slice(dir.length + 1)) ?? []) : [];
    const type = plain ?? "file";
    const path = `${this.dir}/${file}`;
    if (!id || !existsSync(path)) return null;
    if (!this.items.has(+id)) {
      const text = type === "txt" ? readFileSync(path, "utf8").slice(0, 300) : undefined;
      this.items.set(+id, { path, there, type, name, text });
    }
    return +id;
  }
}
