// 返事のマークダウンを、画面の部品にする。HTML としては解釈しない
import { make } from "./dom.js";

/** 行の中のマークダウン。HTML としては解釈しない */
function inline(t, into) {
  const re =
    /(`+)(.+?)\1|\*\*(.+?)\*\*|~~(.+?)~~|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s）)」|]+)|(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])/g;
  let from = 0;
  for (const m of t.matchAll(re)) {
    into.append(t.slice(from, m.index));
    from = m.index + m[0].length;
    const [, , code, bold, del, label, href, url, em] = m;
    const e = make(code ? "code" : bold ? "strong" : del ? "del" : em ? "em" : "a");
    if (code) e.textContent = code;
    else if (url) e.textContent = url;
    else inline(bold ?? del ?? label ?? em, e);
    if (href ?? url) {
      e.href = href ?? url;
      e.target = "_blank";
      e.rel = "noopener noreferrer";
    }
    into.append(e);
  }
  into.append(t.slice(from));
  return into;
}
const cells = (l) =>
  l
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((x) => x.trim().replaceAll("\\|", "|"));
/** マークダウンを画面の部品にする。改行はそのまま改行として出す */
export function markdown(text) {
  const out = [],
    lines = text.split("\n");
  let lists = []; // 開いている箇条書き（字下げの浅い順）
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i],
      item = /^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/.exec(l);
    if (/^\s*([-*_]\s*){3,}$/.test(l)) {
      lists = [];
      out.push(make("hr"));
      continue;
    }
    if (item) {
      const depth = item[1].length,
        tag = item[3] ? "ol" : "ul";
      while (lists.length && lists.at(-1).depth > depth) lists.pop();
      if (lists.at(-1)?.depth === depth && lists.at(-1).el.localName !== tag) lists.pop();
      if (!lists.length || lists.at(-1).depth < depth) {
        const el = make(tag),
          up = lists.at(-1)?.el.lastElementChild;
        if (up) up.append(el);
        else out.push(el);
        lists.push({ depth, el });
      }
      const li = inline(item[4], make("li"));
      if (item[3]) li.value = item[3];
      lists.at(-1).el.append(li);
      continue;
    }
    lists = [];
    const fence = /^\s*(```|~~~)/.exec(l)?.[1];
    if (fence) {
      const pre = make("pre"),
        body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i]);
      pre.textContent = body.join("\n");
      out.push(pre);
      continue;
    }
    if (/^\s*\|/.test(l) && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? "")) {
      const box = make("div", "wide"),
        table = make("table"),
        align = cells(lines[i + 1]).map((x) => (/^:.*:$/.test(x) ? "center" : x.endsWith(":") ? "right" : ""));
      const row = (line, tag) => {
        const tr = make("tr");
        cells(line).forEach((c, n) => {
          const e = inline(c, make(tag));
          e.style.textAlign = align[n] ?? "";
          tr.append(e);
        });
        table.append(tr);
      };
      row(l, "th");
      i++;
      while (/^\s*\|/.test(lines[i + 1] ?? "")) row(lines[++i], "td");
      box.append(table);
      out.push(box);
      continue;
    }
    const head = /^\s*#{1,6}\s+(.*)$/.exec(l);
    if (head || l.trim())
      out.push(
        inline(head ? head[1] : l, make("div", (head ? "h" : "line") + (i && !lines[i - 1].trim() ? " gap" : ""))),
      );
  }
  return out;
}
