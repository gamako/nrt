// この Mac の中だけで、声を文字にする。hear.swift を初めて使うときに組み立て、起動したままにして、1 つずつ頼む
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { release } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("hear.swift", import.meta.url));
/** 使えるのは、macOS 26 以降で、Swift のコンパイラがあるときだけ（swiftc を直接試すと、無い Mac では導入の画面が出る） */
export function canHear() {
  if (process.env.NRT_HEAR) return true; // テスト用の偽物
  if (process.platform !== "darwin" || parseInt(release()) < 25) return false;
  try {
    execFileSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export class MacEar {
  #dir;
  #log;
  #child = null;
  constructor(dir, log) {
    this.#dir = dir;
    this.#log = log;
  }
  async #build() {
    if (process.env.NRT_HEAR) return process.env.NRT_HEAR;
    const out = `${this.#dir}/hear-${createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 12)}`;
    if (existsSync(out)) return out;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const part = `${out}.${process.pid}`;
    await new Promise((ok, no) =>
      execFile(
        "/usr/bin/xcrun",
        ["swiftc", "-O", "-parse-as-library", source, "-o", part],
        { timeout: 120000 },
        (e, _, err) => (e ? no(new Error("組み立てられませんでした: " + (err || e.message).slice(0, 200))) : ok()),
      ),
    );
    renameSync(part, out);
    return out;
  }
  /** 起動して、使えるようになるまで待つ。日本語のモデルがまだ無ければ、受け取りが済むまで */
  start() {
    if (this.#child) return this.#child;
    const mine = (this.#child = (async () => {
      const p = spawn(await this.#build(), [], { stdio: ["pipe", "pipe", "ignore"] }),
        waiting = (p.waiting = []);
      const lost = (e) => {
        if (this.#child === mine) this.#child = null;
        for (const w of waiting.splice(0)) w.no(e);
      };
      p.on("error", lost);
      p.on("close", () => lost(new Error("Mac の文字起こしが止まりました")));
      p.stdin.on("error", () => {});
      createInterface({ input: p.stdout }).on("line", (l) => {
        const w = waiting.shift(),
          m = JSON.parse(l);
        if (m.error) w?.no(new Error(m.error));
        else w?.ok(m);
      });
      await this.#ask(p, null, 600000);
      return p;
    })());
    mine.catch((e) => {
      this.#log("mac ear", e.message);
      if (this.#child === mine) this.#child = null;
    });
    return mine;
  }
  #ask(p, data, ms) {
    return new Promise((ok, no) => {
      const timer = setTimeout(() => p.kill(), ms),
        end = (f) => (x) => {
          clearTimeout(timer);
          f(x);
        }; // 答えの順番がずれないように、遅れたら止めて、次に起動し直す
      p.waiting.push({ ok: end(ok), no: end(no) });
      if (data) p.stdin.write(data);
    });
  }
  async hear(pcm) {
    const p = await this.start(),
      head = Buffer.alloc(4);
    head.writeUInt32LE(pcm.length);
    return (await this.#ask(p, Buffer.concat([head, pcm]), 15000)).text;
  }
  stop() {
    const c = this.#child;
    this.#child = null;
    c?.then(
      (p) => p.stdin.end(),
      () => {},
    );
  }
}
