// サーバーへ送る
import { add } from "./log.js";

export const post = (path, body) =>
  fetch(path, { method: "POST", headers: { "x-nrt": "1" }, body }).catch((e) =>
    add("bad", "送れませんでした: " + e.message),
  );
