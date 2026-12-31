// 登録した別の機械につなぐ。ssh を 1 本張って向こうで中継（relay.mjs）を動かし、そこの claude を、この機械のものと同じように扱えるようにする
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { State } from "./sessions.mjs";
import { KINDS } from "./terminals.mjs";
import { HELLO, VERSION, lines, send } from "./wire.mjs";

const file = process.env.NRT_REMOTES || homedir() + "/.config/nrt/remotes.json";
const FIRST = Number(process.env.NRT_REMOTE_WAIT || 5000); // 切れてから、つなぎ直すまでの初めの間隔（ミリ秒）
const read = () => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return {};
    throw e;
  }
};
const okName = (s) => /^[\p{L}\p{N}._-]{1,30}$/u.test(s),
  okPlace = (s) => /^[^-\s]\S*$/.test(s); // 「-」で始まると、ssh のオプションとして読まれる
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
// ssh で直接実行すると PATH が短いので、ログインシェルを通す。シェルの種類によらないように、中身は sh に渡す
const start = (take) =>
  `exec sh -c ${quote(`exec "\${SHELL:-/bin/sh}" -lc ${quote(`exec sh -c ${quote(`PATH="$PATH:$HOME/.local/bin"; for x in nrt node ps curl; do command -v $x >/dev/null 2>&1 || { echo "${HELLO}missing $x"; exit 127; }; done; exec nrt relay${take ? " take" : ""}`)}`)}`)}`;
const UNSURE = "機械との接続が切れました。届いたか分かりません。端末を確かめてください";

// 向こうから届くものは信用しない。形の違うものは捨てる（手元のサーバーごと落ちないように）
const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const text = (x) => (typeof x === "string" ? x : "");
const TEXTS = [
  "hook_event_name",
  "session_id",
  "transcript_path",
  "agent_id",
  "message_id",
  "delta",
  "last_assistant_message",
  "prompt",
  "source",
  "notification_type",
  "tool_name",
  "cwd",
  "permission_mode",
  "line",
];
function cleanHook(h) {
  const out = { final: h.final === true, tool_input: isObject(h.tool_input) ? h.tool_input : {} };
  for (const k of TEXTS) if (typeof h[k] === "string") out[k] = h[k];
  if (out.delta) out.delta = out.delta.slice(0, 50000); // 本物は数行ずつ届く
  if (Number.isInteger(h.index)) out.index = h.index;
  return out;
}
function cleanPast(list) {
  return (Array.isArray(list) ? list : []).filter(isObject).map((x) => {
    if (typeof x.note === "string") return { note: x.note };
    if (typeof x.think === "string") return { think: x.think, id: text(x.id) };
    if (Array.isArray(x.ai))
      return {
        ai: x.ai
          .filter((y) => typeof y === "string" || (isObject(y) && typeof y.show === "string"))
          .map((y) => (typeof y === "string" ? y : { show: y.show, code: !!y.code, main: !!y.main })),
      };
    return {
      me: text(x.me),
      ...(x.pasted === true && { pasted: true }),
      files: (Array.isArray(x.files) ? x.files : []).filter((f) => typeof f === "string"),
    };
  });
}

/** 別の機械で動いている Claude Code。端末と会話の記録は、中継に頼んで触る */
class Remote extends State {
  plain = true;
  constructor(host, m) {
    super();
    const ask = (act, ...a) => host.call(m.c, act, a);
    Object.assign(this, {
      host: host.name,
      client: `${host.name}:${m.c}.${createHash("sha256").update(text(m.born)).digest("hex").slice(0, 8)}`,
      cwd: text(m.cwd),
      born: text(m.born), // 番号が使い回されても、別の相手になる
      pasteDir: host.pasteDir,
      elsewhere: m.who === "other",
    });
    this.terminal = {
      kind: m.kind,
      name: text(m.name),
      blocked: () => ask("blocked"),
      working: () => ask("working").catch(() => false),
      prompt: (text) => ask("prompt", text),
      keys: (...k) => ask("keys", ...k.filter((x) => typeof x === "string")),
    };
    this.claim = async (take) => (await ask("select", !!take)) === true; // 選べたら true。take は、ほかの画面が選んでいても移してもらう
    this.leave = () => {
      ask("leave").catch(() => {});
    };
    this.past = async () => cleanPast(await ask("past"));
    this.paste = async (name, bytes) => text(await ask("paste", name, bytes.toString("base64")));
  }
}

class Host {
  list = new Map();
  calls = new Map();
  hooks = new Map();
  up = false;
  why = "つないでいます";
  wait = FIRST;
  count = 0;
  closed = false;
  busy = false; // 向こうの claude を、ほかの機械の中継が使っているか
  taking = false; // 画面で「こちらで使う」を押した。接続が切れても、相手に取り返されるまでは、つなぎ直すときも譲ってもらう
  constructor(name, place, use) {
    Object.assign(this, { name, place, use });
    this.connect();
  }
  connect() {
    if (this.closed) return;
    let ready = false,
      taken = false,
      told = "",
      why = "";
    this.seen = Date.now();
    const p = (this.ssh = spawn(
      process.env.NRT_SSH || "ssh",
      [
        "-T",
        "-a",
        "-x",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=10",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ClearAllForwardings=yes",
        "--",
        this.place,
        start(this.taking),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    ));
    p.stdin.on("error", () => {});
    p.stderr.on("data", (c) => {
      told = (told + c).slice(-2000);
    });
    const beat = setInterval(() => {
      if (ready) send(p.stdin, { t: "beat" });
      if (Date.now() - this.seen > 35000) p.kill("SIGKILL");
    }, 10000);
    lines(
      p.stdout,
      (l) => {
        this.seen = Date.now();
        if (ready) {
          let m;
          try {
            m = JSON.parse(l);
          } catch {
            return;
          }
          if (m?.t === "bye") {
            why = text(m.why).slice(0, 200);
            taken = this.soon = true;
            this.taking = false;
          }
          if (this.ssh === p && isObject(m))
            try {
              this.take(m);
            } catch (e) {
              this.use.log("remote", this.name, e.message);
            }
          return;
        }
        if (!l.startsWith(HELLO)) return;
        const x = l.slice(HELLO.length).trim();
        if (x === String(VERSION)) {
          ready = true;
          return;
        }
        taken = x === "busy";
        why = taken
          ? "向こうの claude を、ほかの機械の nrt が使っています"
          : x.startsWith("missing ")
            ? `向こうに ${x.slice(8)} が見つかりません`
            : "向こうの nrt と版が合いません。両方を新しくしてください";
        p.kill();
      },
      () => {
        why = "届いたものが大きすぎます";
        p.kill();
      },
    );
    let over = false;
    const end = (e) => {
      if (over) return;
      over = true;
      clearInterval(beat);
      why ||= e ? e.message : told.trim().split("\n").pop().slice(0, 200) || "接続が切れました";
      this.busy = taken;
      this.down(why);
      if (this.closed) return;
      this.timer = setTimeout(
        () => {
          this.timer = null;
          this.connect();
        },
        this.soon ? 0 : this.wait,
      );
      this.wait = Math.min(this.wait * 2, 60000);
      this.soon = false;
    };
    p.on("error", end).on("close", () => end());
  }
  down(why) {
    const gone = [...this.list.values()];
    this.list.clear();
    this.up = false;
    this.why = why;
    for (const c of this.calls.values()) c.no(new Error(UNSURE));
    this.calls.clear();
    for (const f of this.hooks.values()) f?.();
    this.hooks.clear();
    this.use.log("remote", this.name, why);
    this.use.removed(gone, true);
    this.use.state();
  }
  /** ほかの機械の中継に譲ってもらって、つなぐ */
  grab() {
    if (this.up) return;
    this.taking = true;
    this.wait = FIRST;
    this.busy = false;
    this.why = "つないでいます";
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.connect();
    } else this.soon = true; // つないでいる途中なら、その結果が出たらすぐ
    this.use.state();
  }
  call(c, act, a) {
    if (!this.up) return Promise.reject(new Error("機械とつながっていません"));
    return new Promise((ok, no) => {
      const n = ++this.count,
        timer = setTimeout(
          () => {
            this.calls.delete(n);
            no(new Error("機械の返事がありません。届いたか分かりません。端末を確かめてください"));
          },
          act === "prompt" ? 80000 : 20000,
        );
      this.calls.set(n, {
        ok: (v) => {
          clearTimeout(timer);
          ok(v);
        },
        no: (e) => {
          clearTimeout(timer);
          no(e);
        },
      });
      send(this.ssh.stdin, { t: "call", n, c, act, a });
    });
  }
  take(m) {
    if (m.t === "hello") {
      this.pasteDir = text(m.pasteDir);
      this.up = true;
      this.busy = this.soon = false;
      this.why = "";
      this.wait = FIRST;
      this.use.log("remote", this.name, "つながりました");
      this.use.state();
    }
    if (!this.up) return;
    if (m.t === "added" && /^p\d+$/.test(m.c) && Object.hasOwn(KINDS, m.kind) && !this.list.has(m.c)) {
      const s = new Remote(this, m);
      this.list.set(m.c, s);
      this.use.added(s);
    }
    if (m.t === "owner") {
      const s = this.list.get(m.c);
      if (s) {
        s.elsewhere = m.who === "other";
        this.use.owner(s);
      }
    }
    if (m.t === "removed") {
      const s = this.list.get(m.c);
      this.list.delete(m.c);
      if (s) this.use.removed([s], false);
    }
    if (m.t === "result") {
      const c = this.calls.get(m.n);
      this.calls.delete(m.n);
      if (m.e != null) c?.no(new Error(text(m.e)));
      else c?.ok(m.v);
    }
    if (m.t === "hookClosed") {
      this.hooks.get(m.n)?.();
      this.hooks.delete(m.n);
    }
    if (m.t === "hook" && this.list.has(m.c) && isObject(m.h)) {
      const p = this.ssh;
      this.hooks.set(m.n, null);
      this.use
        .hook(cleanHook(m.h), this.list.get(m.c).client, (f) => {
          this.hooks.set(m.n, f);
        })
        .catch((e) => {
          this.use.log("remote hook", e.message);
        })
        .then((v) => {
          this.hooks.delete(m.n);
          send(p.stdin, { t: "reply", n: m.n, v });
        });
    }
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.ssh.stdin.end();
    this.ssh.kill();
  }
}

/** 登録した機械の一覧。登録のファイルが変わったら、つなぐ・切るを合わせる */
export class Hosts {
  map = new Map();
  time = -1;
  constructor(use) {
    this.use = use;
  }
  sync() {
    let time = 0;
    try {
      time = statSync(file).mtimeMs;
    } catch {
      /* 登録が無い */
    }
    if (time === this.time) return;
    this.time = time;
    let want;
    try {
      want = read();
    } catch (e) {
      return this.use.log("remotes", e.message);
    }
    for (const [name, h] of this.map)
      if (want[name] !== h.place) {
        this.map.delete(name);
        h.close();
        h.down("登録を外しました");
      }
    for (const [name, place] of Object.entries(want))
      if (!this.map.has(name) && okName(name) && typeof place === "string" && okPlace(place))
        this.map.set(name, new Host(name, place, this.use));
    this.use.state();
  }
  view() {
    return [...this.map.values()].map(({ name, up, why, busy }) => ({ name, up, why, busy }));
  }
  grab(name) {
    const h = this.map.get(name);
    h?.grab();
    return !!h;
  }
  close() {
    for (const h of this.map.values()) h.close();
  }
}

// nrt remote add|list|remove
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , what = "list", name, place] = process.argv,
    all = read();
  const save = () => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file + ".new", JSON.stringify(all, null, 1) + "\n", { mode: 0o600 });
    renameSync(file + ".new", file);
  };
  const stop = (t) => {
    console.error(t);
    process.exit(1);
  };
  if (what === "add") {
    if (!okName(name ?? "") || !okPlace(place ?? ""))
      stop(
        "使い方: nrt remote add 名前 接続先（名前に使えるのは、文字・数字と「.」「_」「-」。接続先は ssh に渡す名前）",
      );
    all[name] = place;
    save();
    console.log(`登録しました: ${name}（${place}）。様子は nrt status で見られます`);
  } else if (what === "remove") {
    if (!Object.hasOwn(all, name ?? "")) stop("その名前の登録はありません");
    delete all[name];
    save();
    console.log("登録を外しました: " + name);
  } else if (what === "list")
    console.log(
      Object.entries(all)
        .map(([n, p]) => `${n}  ${p}`)
        .join("\n") || "登録した機械はありません",
    );
  else stop("使い方: nrt remote add 名前 接続先 | list | remove 名前");
}
