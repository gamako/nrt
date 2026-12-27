// 文字の処理だけ（通信なし）。test.mjs で確かめる

/** 返事の文字を少しずつ受け取り、読み上げる文（文字列）と、画面にだけ出すもの（{ show, code }）に分ける。
    「> 」で始まる行・コード・表は画面にだけ出す。URL は「リンク」と読む */
export class Reader {
  code = false; line = ""; now = "";
  push(delta, final) {
    const out = [];
    this.line += delta;
    const lines = this.line.split("\n");
    this.line = final ? "" : lines.pop();
    for (const l of lines) this.take(l, out);
    if (final) { this.flush(out); this.code = false; }
    return out;
  }
  take(line, out) {
    if (/^\s*(```|~~~)/.test(line)) { this.code = !this.code; return; }
    if (this.code || /^\s*\|/.test(line)) return this.show(line, true, out);
    if (/^\s*>/.test(line)) return this.show(line.replace(/^\s*(>\s?)+/, "").replace(/\*\*|`/g, ""), false, out);
    if (/^\s*([-*_]\s*){3,}$/.test(line)) return;
    const text = line.replace(/^\s*(#+|[-*+]|\d+\.)\s+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https?:\/\/[^\s）)」]+/g, "リンク").replace(/[*`#|]/g, "").trim();
    if (!text) return this.flush(out);
    for (const part of text.match(/[^。！？!?]*[。！？!?]+|[^。！？!?]+$/g) ?? []) {
      this.now += part;
      if (this.now.length >= 10) this.flush(out);
    }
    if (this.now) this.now += "、";
  }
  show(text, code, out) {
    this.flush(out);
    const last = out.at(-1);
    if (last?.show != null && last.code === code) last.show += "\n" + text; else out.push({ show: text, code });
  }
  flush(out) {
    const s = this.now.replace(/、$/, "").trim();
    this.now = "";
    for (let i = 0; i < s.length; i += 200) out.push(s.slice(i, i + 200));
  }
}

const bare = (s) => s.normalize("NFKC").replace(/[\s。、.,!?！？「」]/g, "");
/** 許可の確認中の返事。断るのは声でできる。許可らしい言葉は、画面のボタンへ案内するために見分けるだけ */
export function answer(s) {
  const t = bare(s);
  if (/^(はい|うん|ええ|いいよ|いいです|OK|オーケー|お願いします|許可|許可(する|します|して|してください))$/i.test(t)) return "allow";
  if (/^(やめて|やめてください|やめる|だめ|ダメ|駄目|許可しない|許可しません|キャンセル)$/.test(t)) return "deny";
  return null;
}
export const isStop = (s) => /^(ストップ|止まって|止めて|とまって|とめて|中止)$/.test(bare(s));
/** キューで待っている言葉を、すぐ渡す */
export const isNow = (s) => /^(今)?すぐ(に)?(渡して|送って|送信(して)?|見て)$|^今すぐ$/.test(bare(s));
/** 端末に入力する形にする。/ や ! で始まるコマンドにならないようにする */
export const typed = (s) => s.replace(/[\p{Cc}\s]+/gu, " ").replace(/^[\s\/!#@&]+/, "").trim();

/** 許可の確認で画面に出す中身。Bash の説明文は Claude が書いた飾りなので除く */
export function operation(tool, input = {}, cwd = "") {
  const { description, ...rest } = input;
  const shown = tool === "Bash" ? rest : input;
  const text = Object.entries(shown).map(([k, v]) => (k === "command" ? "" : k + ": ") + (typeof v === "string" ? v : JSON.stringify(v, null, 1))).join("\n");
  return { text, key: JSON.stringify([tool, cwd, Object.entries(shown).sort(([a], [b]) => (a < b ? -1 : 1))]) };
}
