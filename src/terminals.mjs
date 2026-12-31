// Claude Code が動いている端末へ、文字とキーを送る。端末の道具（herdr・Herdr Core・Rex・tmux）の違いは、ここだけに置く。
// 道具を足すときは KINDS に 1 つ足す。どの道具の中でもないときは、wrap.mjs を挟んで直接差し込む（wrap）
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

/** コマンドを実行して出力を返す。input は標準入力に渡す。env は Claude Code のいる端末のもの（サーバーは別の端末から起動されていることがある） */
const runIn =
  (env) =>
  (file, args, { input, timeout = 10000 } = {}) =>
    new Promise((ok, no) => {
      const p = execFile(file, args, { timeout, env }, (e, out, err) =>
        e ? no(new Error((err || out || e.message).slice(0, 200))) : ok(out),
      );
      p.stdin.on("error", () => {});
      p.stdin.end(input);
    });
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** wrap.mjs に送る（body あり）か、画面の文字をもらう（body なし） */
const ask = (socketPath, body) =>
  new Promise((ok, no) => {
    const q = http.request({ socketPath, method: body == null ? "GET" : "POST", timeout: 5000 }, (r) => {
      let t = "";
      r.setEncoding("utf8")
        .on("data", (c) => {
          t += c;
        })
        .on("end", () => ok(t));
    });
    q.on("timeout", () => q.destroy(new Error("wrap の返事がありません")))
      .on("error", no)
      .end(body);
  });
/** 端末の道具を外から動かすのに要る環境変数だけを残す */
export const terminalEnv = (env) =>
  Object.fromEntries(
    Object.entries(env).filter(([k]) =>
      /^(PATH|HOME|USER|SHELL|LANG|LC_ALL|TMPDIR|XDG_\w+|NRT_HC|TMUX\w*|(HERDR|HC|REX)_\w+)$/.test(k),
    ),
  );
let buffers = 0; // tmux の貼り付けの置き場所は共有なので、送るたびに別の名前にする
/** プロセスが始まった時刻。番号が使い回されても見分けられる。いなければ空 */
const byPs = (pid) => [
  "ps",
  ["-o", "lstart=", "-p", String(pid)],
  { env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" }, encoding: "utf8" },
];
/** Linux では、起動してからの長さで表す。ps の時刻は、時計を合わせ直すとずれる（WSL では数分で変わる）。plugin/hook.sh と同じ形 */
function byBoot(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8"),
      boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${boot}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`; // 名前には空白や括弧が入りうる
  } catch {
    return "";
  }
}
const linux = process.platform === "linux";
export const bornAt = async (pid) =>
  linux ? byBoot(pid) : new Promise((ok) => execFile(...byPs(pid), (e, out) => ok(e ? "" : out.trim())));
export const bornAtSync = (pid, old = !linux) => {
  if (!old) return byBoot(pid);
  try {
    return execFileSync(...byPs(pid)).trim();
  } catch {
    return "";
  }
};
const BYTES = { esc: "\x1b", enter: "\r" };

/** env: 自分の場所が入る環境変数。process: 親をたどって見分けるための、道具のサーバーの名前。
    paste は貼り付けだけ（Enter は keys で押す）。submit があれば、貼り付けと Enter をまとめて行う。
    keys の名前は esc・enter・ctrl+x の形。status があれば working・blocked などを返す。無ければ screen とフックで判断する */
export const KINDS = {
  herdr: {
    env: "HERDR_PANE_ID",
    process: /^herdr$/,
    make: (id, run, { HERDR_BIN_PATH: bin = "herdr" }) => ({
      submit: (text) => run(bin, ["agent", "prompt", id, text]),
      keys: (...k) => run(bin, ["agent", "send-keys", id, ...k]),
      status: async () => JSON.parse(await run(bin, ["agent", "get", id])).result.agent.agent_status,
    }),
  },
  "herdr-core": {
    env: "HC_TERMINAL_ID",
    process: /^(herdr-core|hc)$/,
    make: (id, run, { NRT_HC: bin = "hc" }) => ({
      submit: (text) => run(bin, ["send", id, text], { timeout: 70000 }), // 人が打ちかけの文を、最長 60 秒待つ
      keys: (...k) => run(bin, ["keys", id, ...k]),
      screen: () => run(bin, ["read", id]),
    }),
  },
  rex: {
    env: "REX_BLOCK",
    process: /^rex$/,
    make: (id, run) => ({
      paste: (text) => run("rex", ["send", "-b", id], { input: `\x1b[200~${text}\x1b[201~` }),
      keys: (...k) => run("rex", ["send-key", "-b", id, ...k.map((x) => (x === "esc" ? "escape" : x))]),
      screen: () => run("rex", ["capture", "-b", id, "--trim"]),
    }),
  },
  tmux: {
    env: "TMUX_PANE",
    process: /^tmux(: server)?$/,
    make: (id, run) => ({
      paste: async (text) => {
        const b = `nrt-${process.pid}-${++buffers}`;
        await run("tmux", ["load-buffer", "-b", b, "-"], { input: text });
        await run("tmux", ["paste-buffer", "-p", "-d", "-b", b, "-t", id]);
      },
      keys: (...k) =>
        run("tmux", [
          "send-keys",
          "-t",
          id,
          ...k.map((x) => ({ esc: "Escape", enter: "Enter" })[x] ?? x.replace("ctrl+", "C-")),
        ]),
      screen: () => run("tmux", ["capture-pane", "-p", "-t", id]),
    }),
  },
  wrap: {
    make: (socket) => ({
      paste: (text) => ask(socket, `\x1b[200~${text}\x1b[201~`),
      keys: async (...k) => {
        for (const x of k) await ask(socket, BYTES[x] ?? String.fromCharCode(x.at(-1).charCodeAt(0) & 31));
      }, // ctrl+x の形
      screen: () => ask(socket),
    }),
  },
};

/** 入れ子のときは、一番内側（親をたどって最初に会う道具）に送る。環境変数は外側の分も引き継がれるので、それだけでは決めない。
    names は親のプログラムの名前（近い順）。どれの中でもないか、場所が分からなければ null */
export function choose(names, env) {
  for (const n of names)
    for (const [kind, k] of Object.entries(KINDS))
      if (k.process?.test(n)) return env[k.env] ? { kind, id: env[k.env] } : null;
  return null;
}
export function parents(pid) {
  const names = [];
  for (let i = 0; pid > 1 && i < 50; i++) {
    let line;
    try {
      line = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" });
    } catch {
      break;
    }
    const [, up, name] = /^\s*(\d+)\s+(.*?)\s*$/.exec(line) ?? [];
    if (!up) break;
    names.push(name.replace(/^-|^.*\//g, ""));
    pid = Number(up);
  }
  return names;
}

/** 確認の画面が出ているか。出ている間に文字や Enter を送ると、答えたことになってしまう */
export const isDialog = (screen) =>
  /^\s*[│|]?\s*❯\s*\d+\.\s|Esc to cancel|Enter to (confirm|select)/im.test(
    screen.trimEnd().split("\n").slice(-25).join("\n"),
  );

/** 送り先。busy は、道具が作業中かどうかを教えてくれないときに使う（フックで知ったもの）。
    check は、そこにいるのがまだ同じ claude かを確かめる（終わった後のシェルや、次の claude に打ち込まないため）。違えば失敗させる */
export function open({ kind, id }, busy, env = process.env, check = async () => {}) {
  const t = KINDS[kind].make(id, runIn(env), env);
  let line = Promise.resolve(); // 貼り付けと Enter の間に、ほかの入力を挟まない
  const inTurn = (f) => {
    const p = line.then(f);
    line = p.catch(() => {});
    return p;
  };
  const blocked = async () => (t.status ? (await t.status()) === "blocked" : isDialog(await t.screen()));
  return {
    name: `${kind} ${id}`,
    kind,
    blocked,
    /** キーを押す。初めに関数を渡すと、順番が来たときに呼び、投げれば押さない */
    keys: (...k) =>
      inTurn(async () => {
        await check();
        if (typeof k[0] === "function") k.shift()();
        await t.keys(...k);
      }),
    working: () =>
      t.status
        ? t.status().then(
            (s) => s === "working",
            () => false,
          )
        : Promise.resolve(busy()),
    /** 言葉を渡す。確認の画面が出ているときは渡さず、agent_blocked で失敗する */
    prompt: (text, still) =>
      inTurn(async () => {
        await check();
        still?.(); // 順番を待つ間に、ほかの画面に移っていれば投げる
        text = text.replace(/[\p{Cc}]+/gu, " ");
        if (!t.status && (await blocked())) throw new Error("agent_blocked");
        if (t.submit) return void (await t.submit(text));
        await t.paste(text);
        await sleep(200); // 貼り付けの処理が終わってから Enter を押す
        if (await blocked())
          throw new Error("確認の画面が出たので、Enter を押しませんでした。端末に言葉が残っています");
        await check();
        await t.keys("enter");
      }),
  };
}

// nrt から: 自分を登録するファイルを書いて、送り先を「道具 番号」の形で出す。引数は、登録ファイルの場所、どの道具の中でもないときに使うソケットの場所、nrt の番号
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const t = choose(parents(process.ppid), process.env) ?? { kind: "wrap", id: process.argv[3] };
  const file = process.argv[2]; // nrt は後で claude（か wrap.mjs）になる（exec）ので、その番号で終わりを見張れる
  writeFileSync(
    file + ".new",
    JSON.stringify({
      cwd: process.cwd(),
      pid: Number(process.argv[4]),
      born: bornAtSync(process.argv[4]),
      terminal: `${t.kind} ${t.id}`,
      env: terminalEnv(process.env),
    }),
    { mode: 0o600 },
  );
  renameSync(file + ".new", file);
  console.log(`${t.kind} ${t.id}`);
}
