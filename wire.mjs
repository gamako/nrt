// 手元のサーバーと、別の機械の中継（relay.mjs）が話す形。1 行に JSON を 1 つ
import { readFileSync } from "node:fs";
import net from "node:net";
export const VERSION = 1, HELLO = "nrt-relay:"; // 中継が最初に出す目印。ログインの設定が出す文字と見分ける
const MAX = 30e6;
/** 1 行ずつ渡す。長すぎる行が来たら tooLong を呼ぶ */
export function lines(stream, use, tooLong) {
  let parts = [], size = 0;
  stream.on("data", (c) => {
    for (let at; (at = c.indexOf(10)) >= 0; c = c.subarray(at + 1)) { if (size + at > MAX) { parts = []; size = 0; return tooLong(); } const line = Buffer.concat([...parts, c.subarray(0, at)]).toString("utf8"); parts = []; size = 0; use(line); }
    parts.push(c); size += c.length;
    if (size > MAX) { parts = []; size = 0; tooLong(); }
  });
}
export const send = (stream, m) => { if (stream.writable) stream.write(JSON.stringify(m) + "\n"); };

/** つないでみて、誰かが答えるか */
export const answers = (path) => new Promise((ok) => { const c = net.connect(path).on("connect", () => { c.destroy(); ok(true); }).on("error", () => ok(false)); });
/** フックの送り先（file）に書いてある、ほかの nrt のソケット。動いていなければ "" */
export async function holder(file) {
  let path = ""; try { path = /^unix-socket = "(.*)"$/m.exec(readFileSync(file, "utf8"))?.[1] ?? ""; } catch { /* 無い */ }
  return path && await answers(path) ? path : "";
}
