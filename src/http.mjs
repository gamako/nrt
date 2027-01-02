// 受け口。127.0.0.1 のポート（画面）と、自分だけが開けるソケット（フックと nrt コマンド）で同じものを受ける。
// 誰が使ってよいかはここで決め、何をするかは表（URL → 関数）で受け取る
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../web/", import.meta.url));
const JS = "text/javascript";
const BYTES = "application/octet-stream";
const DAY = "max-age=86400";
/** 画面のファイル: 場所・種類・覚えさせる長さ（無ければ、覚えさせない） */
const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/style.css": ["style.css", "text/css"],
  "/app.js": ["app.js", JS],
  "/ask.js": ["ask.js", JS],
  "/buttons.js": ["buttons.js", JS],
  "/dom.js": ["dom.js", JS],
  "/log.js": ["log.js", JS],
  "/markdown.js": ["markdown.js", JS],
  "/mic-input.js": ["mic-input.js", JS],
  "/net.js": ["net.js", JS],
  "/past.js": ["past.js", JS],
  "/play.js": ["play.js", JS],
  "/send.js": ["send.js", JS],
  "/settings.js": ["settings.js", JS],
  "/state.js": ["state.js", JS],
  "/tell.js": ["tell.js", JS],
  "/voices.js": ["voices.js", JS],
  "/voice-edit.js": ["voice-edit.js", JS],
  "/who.js": ["who.js", JS],
  "/mic.js": ["mic.js", JS],
  "/voice.js": ["voice.js", JS],
  "/ear.js": ["ear.js", JS],
  "/silero/vad.safetensors": ["silero/vad.safetensors", BYTES, DAY],
  "/icon/herdr": ["herdr/logo.svg", "image/svg+xml", DAY],
  "/kome/LICENSE": ["kome/LICENSE", "text/plain; charset=utf-8", DAY],
  "/kome/NOTICE": ["kome/NOTICE", "text/plain; charset=utf-8", DAY],
  "/kome/index.js": ["kome/index.js", JS, DAY],
  "/kome/mame-yomi.js": ["kome/mame-yomi.js", JS, DAY],
  "/kome/matmul.js": ["kome/matmul.js", JS, DAY],
  "/kome/kome.wasm": ["kome/kome.wasm", "application/wasm", DAY],
  "/kome/mame-yomi.lzma": ["kome/mame-yomi.lzma", BYTES, DAY],
  "/kome/words.lzma": ["kome/words.lzma", BYTES, DAY],
  "/kome/voice.lzma": ["kome/voice.lzma", BYTES, DAY],
  "/kome/mame-voice.bin": ["kome/mame-voice.bin", BYTES, DAY],
};
const NO_KEY =
  '<!doctype html><meta name="viewport" content="width=device-width"><title>nrt</title><p>合言葉の付いた URL から開いてください。端末で <code>nrt url</code> と打つと出ます。';

const hash = (s, form) => createHash("sha256").update(s).digest(form);
const same = (given, key) => {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** 合言葉。初めは URL で受け取り、あとはブラウザが覚えたもの（Cookie）で見る。フックはヘッダーで送る */
export class Keys {
  constructor({ web, port, stateDir }) {
    if (web.length < 20) throw new Error("NRT_WEB_KEY がありません。nrt から起動してください");
    this.web = web;
    this.port = port;
    this.cookie = "nrt_" + port;
    this.browser = hash("browser " + web, "base64url"); // Cookie は同じ機械の別のポートにも送られるので、フックや停止に使う合言葉そのものは入れない
    this.speech = hash("speech " + web, "base64url"); // 読み上げの出来事と音を取るためだけのもの。ほかのアプリに、画面やフックの合言葉を渡さないため
    this.openedFile = stateDir + "/opened"; // 最後に開かれた合言葉の印。中身は合言葉のハッシュ
    this.mark = hash(web, "hex");
    this.tailscaleFile = stateDir + "/tailscale-host"; // nrt tailscale が書く、ほかの端末から開くときの名前
  }
  /** 手元か、nrt tailscale で決めた名前で開いているか。よそのページや、名前をすり替えたページから使わせない */
  knows(host = "") {
    return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) || this.isTailscale(host);
  }
  isTailscale(host) {
    try {
      return host !== "" && host === readFileSync(this.tailscaleFile, "utf8").trim();
    } catch {
      return false; // nrt tailscale を使っていない
    }
  }
  fromHook(req) {
    return same(req.headers["x-nrt"], this.web);
  }
  fromListener(req) {
    return same(req.headers["x-nrt"], this.speech);
  }
  fromBrowser(req) {
    const name = this.cookie + "=";
    return (req.headers.cookie ?? "")
      .split(/;\s*/)
      .some((c) => c.startsWith(name) && same(c.slice(name.length), this.browser));
  }
  /** 合言葉の付いた URL で開かれた。ブラウザに覚えさせて、付いていない URL に移す */
  open(req, res) {
    writeFileSync(this.openedFile, this.mark, { mode: 0o600 });
    const cookie = `${this.cookie}=${this.browser}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${this.isTailscale(req.headers.host) ? "; Secure" : ""}`;
    const headers = { location: "/", "set-cookie": cookie, "cache-control": "no-store" };
    res.writeHead(303, { ...headers, "referrer-policy": "no-referrer" }).end();
  }
  inUrl(url) {
    return same(url.searchParams.get("key"), this.web);
  }
  /** Claude Code の中に出す画面の URL。一度開いた後は、合言葉を出さない */
  pageUrl() {
    let seen = "";
    try {
      seen = readFileSync(this.openedFile, "utf8");
    } catch {
      /* まだ開いていない */
    }
    return seen === this.mark
      ? `http://localhost:${this.port}/（別のブラウザで開くときは、端末で nrt url）`
      : `http://localhost:${this.port}/?key=${this.web}`;
  }
}

/** 1 つの頼みと、その返事 */
class Call {
  constructor(req, res, url) {
    Object.assign(this, { req, res, url });
  }
  has(name) {
    return this.url.searchParams.has(name);
  }
  text(name) {
    return this.url.searchParams.get(name);
  }
  number(name) {
    return Number(this.text(name));
  }
  is(name, value = "1") {
    return this.text(name) === value;
  }
  async body(max) {
    const parts = [];
    let n = 0;
    for await (const c of this.req) {
      n += c.length;
      if (n > max) throw new Error("too large");
      parts.push(c);
    }
    return Buffer.concat(parts);
  }
  async read(max) {
    return JSON.parse(await this.body(max));
  }
  end(code) {
    this.res.writeHead(code).end();
  }
  send(type, body, more) {
    this.res.writeHead(200, { "content-type": type, "cache-control": "no-store", ...more }).end(body);
  }
  json(x) {
    this.send("application/json", JSON.stringify(x));
  }
}

/** routes: { hook, listener, get, post }。それぞれ URL → 関数。
    関数は Call を受け取り、自分で返事をするか、返事の番号を返す（何も返さず、返事もしていなければ 204）。続けて待つときは、返事を始めておく */
function serve(keys, routes, log) {
  const pick = (table, path) => (Object.hasOwn(table, path) ? table[path] : undefined);
  /** 使ってよければ関数を、だめなら番号を返す */
  const find = (req, url) => {
    const path = url.pathname;
    const get = req.method === "GET";
    // ほかのアプリ（読み上げを聞くもの）
    const listener = get && pick(routes.listener, path);
    if (listener && (path !== "/api/audio" || url.searchParams.has("play")))
      return keys.fromListener(req) ? listener : 401;
    // フックと nrt コマンドは合言葉をヘッダーで、ブラウザは Cookie で送る
    const hook = pick(routes.hook, path);
    if (!(hook ? keys.fromHook(req) : keys.fromBrowser(req))) return NO_KEY;
    if (!get && (req.method !== "POST" || !req.headers["x-nrt"])) return 403; // ほかのページからは、このヘッダーを付けられない
    if (hook) return hook.get === get ? hook.run : 404;
    return pick(get ? routes.get : routes.post, path) ?? 404;
  };
  return async (req, res) => {
    try {
      if (!keys.knows(req.headers.host)) return void res.writeHead(403).end();
      const url = new URL(req.url, "http://localhost");
      if (req.method === "GET" && url.pathname === "/" && keys.inUrl(url)) return keys.open(req, res);
      const run = find(req, url);
      if (run === NO_KEY)
        return void res
          .writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
          .end(NO_KEY);
      if (typeof run === "number") return void res.writeHead(run).end();
      const code = await run(new Call(req, res, url));
      if (!res.headersSent) res.writeHead(code ?? 204).end();
    } catch (e) {
      log("request", e.message);
      if (!res.headersSent) res.writeHead(500).end();
    }
  };
}

/** 画面のファイルを返す表 */
const pages = Object.fromEntries(
  Object.entries(FILES).map(([path, [file, type, keep = "no-store"]]) => [
    path,
    (c) => c.send(type, readFileSync(web + file), { "cache-control": keep }),
  ]),
);

/** 受け始める。ready は両方で受けられるようになったら、upgrade はソケットで客が来たら呼ぶ。返すのは、ソケットを片付ける関数 */
export function open({ port, socketFile, keys, routes, upgrade, ready, log }) {
  let mine = null; // 自分が作ったソケット。同じ場所に別のサーバーが作り直していたら、消さない
  const failed = (e) => {
    log("listen", e.message);
    process.exit(1);
  };
  const handle = serve(keys, { ...routes, get: { ...pages, ...routes.get } }, log);
  // フックと nrt コマンドは、自分だけが開けるソケットで話す。ポートだと、別のプログラムが先に使っていたときに合言葉や会話が渡ってしまう
  const openSocket = () => {
    rmSync(socketFile, { force: true });
    const server = http.createServer(handle).on("upgrade", upgrade).on("error", failed);
    server.listen(socketFile, () => {
      mine = statSync(socketFile).ino;
      ready();
    });
  };
  const server = http.createServer(handle).on("error", failed);
  server.listen(port, "127.0.0.1", () => {
    process.umask(0o077);
    // 同じ NRT_STATE のサーバーがもう動いていれば譲る。返事のないソケットは、前のサーバーの残り
    const other = net.connect(socketFile);
    other.on("connect", () => failed(new Error("別のサーバーが動いています"))).on("error", openSocket);
  });
  return () => {
    try {
      if (statSync(socketFile).ino === mine) rmSync(socketFile);
    } catch {
      /* もう無い */
    }
  };
}
