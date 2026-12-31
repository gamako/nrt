// kome-tts で声を作る。画面が固まらないように別スレッドで動かす
import { load } from "/kome/index.js";
const ready = fetch("/kome/voice.lzma").then(async (r) => {
  if (!r.ok) throw new Error("声のデータ " + r.status);
  return load({ voice: new Uint8Array(await r.arrayBuffer()) });
});
ready.catch(() => {}); // 失敗は、読むときに知らせる
onmessage = async ({ data: { id, text, speed } }) => {
  try {
    const kome = await ready,
      parts = [];
    let bad;
    for (const s of kome.sentences(text))
      try {
        parts.push(kome.say(s, { speed }).pcm);
      } catch (e) {
        bad = e;
      } // 記号だけの文など
    if (!parts.length && bad && /[\p{L}\p{N}]/u.test(text)) throw bad;
    const gap = 3600,
      pcm = new Float32Array(parts.reduce((n, p) => n + p.length + gap, 0));
    let at = 0;
    for (const p of parts) {
      pcm.set(p, at);
      at += p.length + gap;
    }
    postMessage({ id, pcm, rate: kome.sampleRate }, [pcm.buffer]);
  } catch (e) {
    postMessage({ id, error: String(e.message ?? e) });
  }
};
