// 文字の処理だけ（通信なし）。test.mjs で確かめる

// 読みがな。{表示|よみ} と書くと、画面には表示を、声にはよみを使う。よみはかなだけなので、ふつうの { | } とは紛れない。
// 分けている間は、ほかの記号と混ざらないように、文字としては使われない 3 文字で囲んでおく
const ruby = (s) =>
  s.replace(/`[^`]*`|\{([^{}|。！？!?]{1,40})\|([ぁ-ゖァ-ヺー・、 　]{1,60})\}/g, (all, text, yomi) =>
    yomi ? `\uE000${text}\uE001${yomi}\uE002` : all,
  );
const RUBY = /\uE000([^\uE001]*)\uE001([^\uE002]*)\uE002/g;
/** 画面に出す文字 */
export const shown = (s) => s.replace(RUBY, "$1");
/** 声にする文字。words は読みの辞書（readings の形） */
export const read = (s, words = new Map()) => {
  s = s.replace(RUBY, "\uE001$2\uE002"); // 付けてある読みがなは、辞書より優先する
  if (words.size) {
    const list = [...words.keys()]
      .sort((a, b) => b.length - a.length)
      .map(
        (w) =>
          (/^[a-z0-9]/.test(w) ? "(?<![a-z0-9])" : "") +
          w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
          (/[a-z0-9]$/.test(w) ? "(?![a-z0-9])" : ""),
      );
    s = s.replace(new RegExp("\uE001[^\uE002]*\uE002|" + list.join("|"), "gi"), (w) =>
      w[0] === "\uE001" ? w : (words.get(w.toLowerCase()) ?? w),
    );
  }
  return s.replace(/[\uE001\uE002]/g, "");
};
/** 読みの辞書。1 行に 1 つ「言葉=よみ」。# で始まる行は飛ばす */
export const readings = (text) =>
  new Map(
    text
      .split("\n")
      .map((l) => /^\s*([^#=\s][^=]*?)\s*=\s*(\S.*?)\s*$/.exec(l))
      .filter(Boolean)
      .map((m) => [m[1].toLowerCase(), m[2]]),
  );

/** 返事の文字を少しずつ受け取り、読み上げる文（文字列）と、画面にだけ出すもの（{ show, code }）に分ける。
    読むのは、Claude が「~ 」を頭に付けた行だけ。書き方を忘れた返事（英語になるなど）を、長々と読まないため。
    ほかの行・コード・表は画面にだけ出す（code でないものはマークダウンのまま渡し、画面で整える）。URL は「リンク」と読む。
    読み上げる文は、読みがなが付いたままなので、shown か read を通して使う */
const SPOKEN = /^\s*~[ 　]+/,
  spokenAny = /^\s*~[ 　]+\S/m;
/** 読む行が 1 つも無い返事か。待っているだけの返事は、わざと読まないものなので除く */
export const unspoken = (s) => !!s.trim() && !spokenAny.test(s) && !/^\s*(>\s*)?（待っています）\s*$/.test(s);
export class Reader {
  gap = false;
  code = false;
  line = "";
  now = "";
  /** quiet は読み上げを止めているとき。全部を、読むための本文（{ show, main }）としてマークダウンのまま渡す */
  push(delta, final, quiet = false) {
    const out = [];
    this.line += delta;
    const lines = this.line.split("\n");
    this.line = final ? "" : lines.pop();
    for (const l of lines)
      if (quiet) this.keep(l, out);
      else this.take(l, out);
    if (final) {
      this.flush(out);
      this.code = false;
    }
    return out;
  }
  take(line, out) {
    if (/^\s*(```|~~~)/.test(line)) {
      this.code = !this.code;
      return;
    }
    if (this.code) return this.show(line, true, out);
    if (!line.trim()) {
      this.flush(out);
      this.gap = true;
      return;
    } // 空の行は、画面にだけ出す文どうしの間にだけ残す
    if (!SPOKEN.test(line))
      return /^\s*([-*_]\s*){3,}$/.test(line) ? undefined : this.show(line.replace(/^\s*(>\s?)+/, ""), false, out);
    const text = ruby(line.replace(SPOKEN, ""))
      .replace(/^\s*(#+|[-*+]|\d+\.)\s+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/[^\s）)」]+/g, "リンク")
      .replace(/[*`#|]/g, "")
      .trim();
    if (!text) return this.flush(out);
    for (const part of text.match(/[^。！？!?]*[。！？!?]+|[^。！？!?]+$/g) ?? []) {
      this.now += part;
      if (this.now.length >= 10) this.flush(out);
    }
    if (this.now) this.now += "、";
  }
  keep(line, out) {
    if (/^\s*(```|~~~)/.test(line)) this.code = !this.code;
    else if (!this.code) line = line.replace(SPOKEN, "").replace(/^\s*(>\s?)+/, "");
    this.show(line, false, out, true);
  }
  show(text, code, out, main) {
    this.flush(out);
    if (!code && !this.code) text = shown(ruby(text));
    const last = out.at(-1);
    if (last?.show != null && last.code === code && last.main === main)
      last.show += (this.gap && !code ? "\n\n" : "\n") + text;
    else out.push({ show: text, code, ...(main && { main }) });
    this.gap = false;
  }
  flush(out) {
    const s = this.now.replace(/、$/, "").trim();
    this.now = "";
    out.push(...(s.match(/(?:\uE000[^\uE002]*\uE002|[^]){1,200}/g) ?? []));
  }
}

const bare = (s) => s.normalize("NFKC").replace(/[\s。、.,!?！？「」]/g, "");
/** 許可の確認中の返事。断るのは声でできる。許可らしい言葉は、画面のボタンへ案内するために見分けるだけ */
export function answer(s) {
  const t = bare(s);
  if (/^(はい|うん|ええ|いいよ|いいです|OK|オーケー|お願いします|許可|許可(する|します|して|してください))$/i.test(t))
    return "allow";
  if (/^(やめて|やめてください|やめる|だめ|ダメ|駄目|許可しない|許可しません|キャンセル)$/.test(t)) return "deny";
  return null;
}
export const isStop = (s) => /^(ストップ|止まって|止めて|とまって|とめて|中止)$/.test(bare(s));
/** キューで待っている言葉を、すぐ渡す */
/** 話している途中の言葉を、渡さずに捨てる合図 */
export const isCancel = (s) =>
  /^(今|いま)の(は)?(なし|無し)(で)?$|^(キャンセル(で|して)?|取り?消し(て|で)?|取消)$/.test(bare(s));
export const isNow = (s) => /^(今)?すぐ(に)?(渡して|送って|送信(して)?|見て)$|^今すぐ$/.test(bare(s));
const HUM =
  "(?:え[えー]*っ?と|え[ー〜]+|あ[ー〜]+|う[ー〜]*んっ?と|う[ー〜]+ん?|ん[ー〜]*|あの[ーう]*|その[ー]+|そうだな[あー]*|なんか|まあ?|じゃあ?|で|ちょっと待って(?:ね|ください)?|ちょっと)";
/** 言葉の終わりの形だけで、言い終わったかどうかを見る（判定を外に頼まないとき）。
    "end" 言い終わり、"maybe" どちらとも、"more" 続きがある、"hum" まだ中身が無い */
export function ending(text) {
  const s = text.replace(/[\s。、．，.,…]+$/u, ""),
    bare = s.replace(/[\s。、．，.,…]+/gu, "");
  if (/[？?！!]$/.test(s)) return "end";
  if (new RegExp(`^${HUM}+$`).test(bare)) return "hum";
  if (new RegExp(`(?:^|[\\s。、])${HUM}$`).test(s)) return "more";
  // 「て」「も」「の」などで終わっても、頼みごとや言い切りのもの
  if (
    /(?:待って|[止や戻直決消進続作試入教見調送読開閉書](?:めて|して|えて|けて|って|いて|んで|れて|せて|べて|てみて)|てみて|お願いして|かも|でも|とも|[いるただ]の|なの|そうなの|こと|もしかしたら|それは|こんに?ちは|こんばんは|なるほど|ほんと|ちょうど)$/.test(
      s,
    )
  )
    return /て$/.test(s) ? "maybe" : "end";
  if (/(?:けど|けれど|けれども|ですが|ますが|だが|から|ので|し)$/.test(s)) return "maybe";
  if (
    /(?:[^っ]て|って|んで|たら|れば|なら|ながら|とか|たり|という|そして|それから|あと|[をにはがもへやとので])$/.test(s)
  )
    return "more";
  return "end";
}
/** 端末に入力する形にする。/ や ! で始まるコマンドにならないようにする */
export const typed = (s) =>
  s
    .replace(/[\p{Cc}\s]+/gu, " ")
    .replace(/^[\s\/!#@&]+/, "")
    .trim();

/** 画像の種類。中身の先頭で見分け、画像でなければ null */
export function imageType(b) {
  const s = b.subarray(0, 12).toString("latin1");
  return s.startsWith("\x89PNG\r\n")
    ? "png"
    : s.startsWith("\xff\xd8\xff")
      ? "jpeg"
      : /^GIF8[79]a/.test(s)
        ? "gif"
        : s.startsWith("RIFF") && s.endsWith("WEBP")
          ? "webp"
          : null;
}
/** 貼ったものの置き場所でのファイル名。画像と文章は「番号.種類」、ほかのファイルは「番号-元の名前」 */
export const PASTE = /^(\d+)(?:\.(png|jpeg|gif|webp|txt)|-([\p{L}\p{M}\p{N}._-]{1,60}))$/u;
/** 元の名前を、場所の中に書いても紛れない形にする。長いときは、種類が分かるように後ろを残す */
export const safeName = (name) =>
  [...name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "_")].slice(-60).join("") || "file";
const clock = (t) => new Date(t).toTimeString().slice(0, 8);
const head = (s) => {
  const t = typed(s)
    .replace(/[\[\]「」*`|]/g, "")
    .trim();
  return t.length > 25 ? t.slice(0, 25) + "…" : t;
};
/** 声の入力に付ける目印。話した時刻と、話し始めたときに読めていなかった文を伝える。
    screen は画面に出した文と時刻（古い順）、reading は話し始めたときに読み上げていた文 */
export function voiceTag({ from, to, reading }, screen, quiet = false) {
  const unseen = screen.find((x) => x.time > from - 1000); // 出て 1 秒では読めていない
  return (
    `[声 ${clock(from)}〜${clock(to)}` +
    (quiet ? "・読み上げなし" : "") +
    (reading ? `・「${head(reading)}」の読み上げ中に話し始めた` : "") +
    (unseen ? `・話し始めたとき、「${head(unseen.text)}」から後の文はまだ画面に出ていなかった` : "") +
    "]"
  );
}
const day = (t) => {
  const d = new Date(t);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
};
/** 費用の集計。session は Claude Code の会話の番号（nrt -c で続けても同じ）。分からない間の分は、起動してからの分として数える */
export function summary(rows, { session, boot, now }) {
  const sum = (list) => list.reduce((n, r) => n + r.usd, 0),
    days = new Map();
  for (const r of rows) {
    const k = day(r.time),
      d = days.get(k) ?? { day: k, hear: 0, judge: 0, count: 0, seconds: 0 };
    d[r.kind === "transcription" ? "hear" : "judge"] += r.usd;
    d.count++;
    d.seconds += r.seconds ?? 0;
    days.set(k, d);
  }
  return {
    session: sum(rows.filter((r) => (r.session ? r.session === session : r.time >= boot))),
    today: sum(rows.filter((r) => day(r.time) === day(now))),
    last24h: sum(rows.filter((r) => r.time > now - 86400e3)),
    total: sum(rows),
    days: [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1)),
  };
}
const PASTED = /<pasted_content\b[^>]*>\n?([^]*?)\n?<\/pasted_content\b[^>]*>/;
/** 貼り付けの囲みを外す */
export const unwrap = (s) => s.split(PASTED).join("\n");
/** Claude Code の会話の記録（JSONL）を、画面に出す順の発言に直す。形が変わって読めない行は飛ばす。
    作業の途中で Claude Code が端末に出す短いまとめは { think }（返事ではないので、フックでは届かない）。
    話した側は { me, files }（端末に貼り付けたものは pasted も）、Claude は { ai }（Reader が分けた形） */
export function history(jsonl, max = 120) {
  const out = [];
  let quiet = false;
  for (const line of jsonl.split("\n")) {
    if (!/"type":"(user|assistant|queued_command)"/.test(line)) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.isSidechain || r.isMeta || r.isCompactSummary) continue;
    const c =
      r.type === "attachment"
        ? r.attachment?.type === "queued_command"
          ? r.attachment.prompt
          : null
        : r.message?.content;
    const text = (
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c
              .filter((x) => x?.type === "text")
              .map((x) => x.text)
              .join("\n")
          : ""
    ).trim();
    if (r.type === "assistant" && r.thinkingDisplay === "updates" && Array.isArray(c))
      for (const x of c)
        if (x?.type === "thinking" && typeof x.thinking === "string" && x.thinking.trim())
          out.push({
            think: x.thinking
              .trim()
              .replace(/^~ /gm, "")
              .replace(/\{([^{}|\n]+)\|[ぁ-ゖァ-ヺー・\s]+\}/g, "$1"),
            id: String(r.uuid ?? ""),
          });
    if (!text) continue;
    if (r.type === "assistant") {
      out.push({
        ai: new Reader()
          .push(text, true, quiet || !spokenAny.test(text))
          .map((x) => (typeof x === "string" ? shown(x) : x)),
      });
      continue;
    }
    if (/^(<(?!pasted_content\b)|\[SYSTEM|\[Request interrupted)/.test(text)) continue; // コマンドや仕組みからの知らせ
    if (text.startsWith("[画面]")) {
      out.push({ note: "（保留の操作を許可）" });
      continue;
    }
    // 端末に貼り付けたものは、打った言葉と分ける。画面から渡した長い言葉も貼り付けの形で届くことがあるので、声の目印があれば普段どおり扱う
    for (const [i, part] of text.split(PASTED).entries()) {
      const text = part.trim();
      if (!text) continue;
      const tag = /^\[声 [^\]]*\]\s*/.exec(text)?.[0];
      if (i % 2 && !tag) {
        out.push({ me: text, files: [], pasted: true });
        continue;
      }
      if (tag) quiet = tag.includes("・読み上げなし");
      const files = [],
        me = text
          .slice(tag?.length ?? 0)
          .replace(/\s*\[(?:画像|文章|ファイル) ([^\]]+)\]/g, (all, path) =>
            tag || /\/\d{13,}[.-][^/]*$/.test(path) ? (files.push(path), "") : all,
          );
      out.push({ me, files });
    }
  }
  return out.slice(-max);
}
/** 許可の確認で画面に出す中身。Bash の説明文は Claude が書いた飾りなので除く */
export function operation(tool, input = {}, cwd = "") {
  const { description, ...rest } = input;
  const shown = tool === "Bash" ? rest : input;
  const text = Object.entries(shown)
    .map(([k, v]) => (k === "command" ? "" : k + ": ") + (typeof v === "string" ? v : JSON.stringify(v, null, 1)))
    .join("\n");
  return { text, key: JSON.stringify([tool, cwd, Object.entries(shown).sort(([a], [b]) => (a < b ? -1 : 1))]) };
}
