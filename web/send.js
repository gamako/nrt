// 文字・画像・ファイルを渡す
import { $ } from "./dom.js";
import { add, pasted, put } from "./log.js";
import { showHint } from "./mic-input.js";
import { post } from "./net.js";
import { hush } from "./play.js";
import { ui } from "./state.js";

export const ELSEWHERE = "ほかの画面で使っています。「この画面で使う」を押してください";
export function tray(items) {
  $("tray").hidden = !items.length;
  $("tray").replaceChildren(
    ...items.map((it) => {
      const d = document.createElement("div"),
        x = document.createElement("button");
      x.textContent = "×";
      x.title = "これを渡さない";
      x.setAttribute("aria-label", x.title);
      x.onclick = () => {
        x.disabled = true;
        post("/api/detach?id=" + it.id);
      };
      d.append(pasted(it), x);
      return d;
    }),
    "次に話すか、文字で送ると、一緒に渡します。このまま「送る」でも渡せます",
  );
}
async function paste(e, data) {
  const to = ui.client; // 送っている間に切り替えても、貼ったときの相手に付ける
  const text = data?.getData("text/plain") ?? "";
  if (e.target === $("words") && !data?.files?.length && !(ui.on && text.trim().includes("\n"))) return; // 入力欄への短い文は、そのまま入れる。何行もある文章は、行が崩れないように添付にする
  const folders = [...(data?.items ?? [])].some((x) => x.webkitGetAsEntry?.()?.isDirectory);
  let files = [...(data?.files ?? [])];
  // 表計算などは文章と画像の両方が来るので、文章を使う。ファイルをコピーしたときの文章は、ファイル名だけなので使わない
  if (
    e.type === "paste" &&
    text.trim() &&
    files.every((f) => f.type.startsWith("image/")) &&
    !files.some((f) => text.includes(f.name))
  )
    files = [];
  if (!files.length && !text.trim()) return;
  e.preventDefault();
  if (folders) return add("bad", "フォルダーは渡せません。中のファイルを選んでください。");
  if (files.length) return attach(files, to);
  if (!ui.on) return add("note", ELSEWHERE);
  const r = await post("/api/attach?kind=text&client=" + to, text);
  if (r && !r.ok) add("bad", "文章を渡せませんでした（20 MB まで）。");
}
async function attach(files, to = ui.client) {
  if (!ui.on) return add("note", ELSEWHERE);
  for (const f of files) {
    if (f.size > 20e6) {
      add("bad", f.name + " は大きすぎて渡せません（20 MB まで）。");
      continue;
    }
    const r = await post(`/api/attach?client=${to}&name=${encodeURIComponent(f.name)}`, f);
    if (r && !r.ok) add("bad", f.name + (r.status === 415 ? " は空なので渡せません。" : " を渡せませんでした。"));
  }
}
/** 文字で送る。渡せなかったら、打った文を残す */
$("write").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("words").value;
  if ((!text.trim() && $("tray").hidden) || $("send").disabled) return;
  if (!ui.client) return add("bad", "上の一覧で、送る相手を選んでください。");
  $("send").disabled = true;
  hush();
  showHint(false);
  const r = await post("/api/type?client=" + ui.client, text);
  $("send").disabled = false;
  if (r?.ok) {
    if ($("words").value === text) $("words").value = "";
    if (!ui.on && text.trim()) add("me", text.trim());
  } else if (r)
    add(
      "bad",
      r.status === 409
        ? "この相手は、もう終わっています。"
        : "送れませんでした。端末で確認待ちになっていないか、見てください。",
    );
};
$("words").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    $("write").requestSubmit();
  }
}; // 変換の確定の Enter では送らない
$("file").onclick = () => $("pick").click();
$("pick").onchange = async () => {
  const files = [...$("pick").files];
  $("pick").value = "";
  await attach(files);
};
addEventListener("paste", (e) => paste(e, e.clipboardData));
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => {
  e.preventDefault();
  paste(e, e.dataTransfer);
});
/** 作業中に話した言葉。順番を待たずに渡すボタンを付ける */
export function waitTurn(p) {
  const to = ui.client,
    b = document.createElement("button");
  b.className = "now";
  b.textContent = "順番待ち・今すぐ渡す";
  b.onclick = async () => {
    b.disabled = true;
    const r = await post("/api/now?client=" + to);
    if (r && !r.ok) add("bad", "すぐには渡せませんでした。順番が来たら渡ります。");
    if (!r?.ok) b.disabled = false;
  };
  put(b, p);
}
export const unqueue = () => {
  for (const b of document.querySelectorAll("button.now")) b.remove();
};
