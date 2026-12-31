// 読み上げの出来事を、聞いているほかのアプリ（口を動かすマスコットなど）に知らせる。いなければ何もしない
import { ui } from "./state.js";

let playNo = 0;
let telling = Promise.resolve();
export const sounding = new Set(); // 知らせ始めて、まだ終わっていない再生の番号
/** 順番が入れ替わらないように、1 つずつ送る。終わりの知らせが抜けないように、届かなければ 3 回まで送り直す */
export function tellSpeech(m) {
  const body = JSON.stringify({ ...m, turn: ui.turn });
  telling = telling.then(async () => {
    for (let i = 0; i < 3; i++)
      try {
        const r = await fetch("/api/speech", { method: "POST", headers: { "x-nrt": "1" }, body });
        if (r.status < 500) return;
        throw r;
      } catch {
        await new Promise((ok) => setTimeout(ok, 300));
      }
  });
}
/** 再生に番号を付ける。同じ文の読み直しも別の番号。画面を開き直しても重ならない */
export function opening() {
  if (!ui.listeners) return 0;
  playNo = Math.max(playNo + 1, Date.now());
  sounding.add(playNo);
  return playNo;
}
export function tellCut(plays) {
  plays = plays.filter((p) => sounding.delete(p));
  if (plays.length) tellSpeech({ t: "cut", plays, at: Date.now() + (ui.ctx?.outputLatency || 0) * 1000 });
}
/** AudioContext の時刻を、スピーカーから出る時刻（エポックからのミリ秒）に直す */
export function heardAt(t) {
  const now = performance.now(),
    s = ui.ctx.getOutputTimestamp?.(),
    fresh = s?.contextTime > 0 && Math.abs(now - s.performanceTime) < 200; // 止めていた後は、古い値が返ることがある
  return (
    Date.now() +
    (fresh
      ? s.performanceTime - now + (t - s.contextTime) * 1000
      : (t - ui.ctx.currentTime + (ui.ctx.outputLatency || 0)) * 1000)
  );
}
/** 16 bit・モノラルの WAV */
export function wav(pcm, rate) {
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2)),
    text = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  v.setUint32(4, 36 + pcm.length * 2, true);
  text(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  return v.buffer;
}
