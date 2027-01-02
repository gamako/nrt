// iPhone など、自分のほかの端末から画面を開けるようにする。Tailscale が HTTPS で受けて、この機械の中の nrt に渡す。
// 使い方は nrt tailscale / nrt tailscale off。サーバーは、ここで書いた名前で来たものだけを、手元のものと同じに扱う
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";

const { NRT_STATE, NRT_PORT, NRT_WEB_KEY } = process.env;
const file = NRT_STATE + "/tailscale-host";
const APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const give = (words) => {
  console.error(words);
  process.exit(1);
};
const has = (c) => !spawnSync(c, ["version"], { stdio: "ignore" }).error;
const tailscale = ["tailscale", APP].find(has) ?? give("Tailscale がありません。入れて、ログインしてください");
const serve = (...args) =>
  spawnSync(tailscale, ["serve", ...args], { stdio: ["ignore", "ignore", "inherit"], timeout: 30_000 });
const https = "--https=" + NRT_PORT;

if (process.argv[2] === "off") {
  const was = existsSync(file);
  rmSync(file, { force: true }); // 先に消す。Tailscale の側が外せなくても、nrt は受け付けない
  if (was && serve(https, "off").status !== 0) give("nrt は受け付けなくしましたが、Tailscale の設定を外せませんでした");
  console.log("ほかの端末からは開けないようにしました");
  process.exit();
}
if (process.argv[2]) give("使い方: nrt tailscale / nrt tailscale off");

let now;
try {
  now = JSON.parse(execFileSync(tailscale, ["status", "--json"], { encoding: "utf8", timeout: 10_000 }));
} catch {
  give("Tailscale の様子が分かりません。アプリが動いているか見てください");
}
if (now.BackendState !== "Running") give("Tailscale につながっていません。アプリでログインしてください");
if (!now.CertDomains?.length)
  give(
    "Tailscale の HTTPS が切れています。https://login.tailscale.com/admin/dns の「HTTPS Certificates」を有効にしてください\n" +
      "（有効にすると、この機械の名前が公開の記録に載ります。今の名前: " +
      now.Self.DNSName.replace(/\.$/, "") +
      "）",
  );
const host = now.CertDomains[0];
if (serve("--bg", https, "http://127.0.0.1:" + NRT_PORT).status !== 0) give("Tailscale で受けられませんでした");
writeFileSync(file, `${host}:${NRT_PORT}\n`, { mode: 0o600 });
console.log(
  `同じ Tailscale の端末で開く URL（合言葉が入っているので、人に見せない）:\nhttps://${host}:${NRT_PORT}/?key=${NRT_WEB_KEY}`,
);
