// tmux などの外で起動したときに、端末と claude の間に挟まる。打ち込みと画面はそのまま流し、server.mjs から来た文字を入力に足す。
// 使い方: node wrap.mjs ソケットの場所 claude 引数…
import http from "node:http";
import { rmSync } from "node:fs";
import pty from "@lydell/node-pty";
import xterm from "@xterm/headless";

const [socket, file, ...args] = process.argv.slice(2),
  { stdin, stdout } = process;
const size = { cols: stdout.columns || 80, rows: stdout.rows || 24 };
const { env } = process;
const child = pty.spawn(file, args, {
  ...size,
  name: process.env.TERM || "xterm-256color",
  cwd: process.cwd(),
  env,
  encoding: null,
});
// 同じ画面を手元にも作る。確認の画面が出ているかを、文字で見分けるため
const mirror = new xterm.Terminal({ ...size, scrollback: 0, allowProposedApi: true });
const screen = () =>
  new Promise((ok) =>
    mirror.write("", () => {
      // 書き終わりを待つ
      const b = mirror.buffer.active;
      ok(
        Array.from({ length: mirror.rows }, (_, y) => b.getLine(b.baseY + y)?.translateToString(true) ?? "").join("\n"),
      );
    }),
  );

if (stdin.isTTY) stdin.setRawMode(true);
// Ctrl+Z で claude だけが止まると、戻す方法が無くなるので渡さない
stdin.on("data", (d) => {
  if (!/^(\x1a|\x1b\[122;5u)$/.test(d.toString("latin1"))) child.write(d);
});
child.onData((d) => {
  stdout.write(d);
  mirror.write(d);
});
stdout.on("resize", () => {
  child.resize(stdout.columns, stdout.rows);
  mirror.resize(stdout.columns, stdout.rows);
});
child.onExit(({ exitCode, signal }) => {
  if (stdin.isTTY) stdin.setRawMode(false);
  rmSync(socket, { force: true });
  stdout.write("", () => process.exit(signal ? 128 + signal : exitCode));
});
for (const s of ["SIGHUP", "SIGTERM"])
  process.on(s, () => {
    child.kill(s);
    setTimeout(() => process.exit(1), 3000).unref();
  });

rmSync(socket, { force: true });
process.umask(0o077); // ソケットは自分だけが使える
http
  .createServer(async (req, res) => {
    if (req.method === "GET") return res.end(await screen());
    const parts = [];
    for await (const c of req) parts.push(c);
    child.write(Buffer.concat(parts));
    res.end();
  })
  .listen(socket);
