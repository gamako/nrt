// kome-tts で声を作る。画面が固まらないように別スレッドで動かす
// ?3 は、直した版。ブラウザは 1 日覚えるので、直したら番号を変える
import { load } from "/kome/index.js?3";
const file = async (path) => {
  const r = await fetch(path);
  if (!r.ok) throw new Error("声のデータ " + r.status);
  return new Uint8Array(await r.arrayBuffer());
};
const VOICES = { kome: file("/kome/voice.lzma") }; // 男性の声（mame）は、初めて使うときに読み込む
let open = "kome"; // 今、部品に入れてある声
/** 声のデータを入れ替える */
async function use(kome, name) {
  if (name === open) return;
  VOICES[name] ??= file("/kome/mame-voice.bin");
  VOICES[name].catch(() => delete VOICES[name]); // 次の文で、もう一度読み込む
  kome.openVoice(await VOICES[name]);
  open = name;
}
const ready = Promise.all([VOICES.kome, file("/kome/kome.wasm?3")]).then(([voice, wasm]) => load({ voice, wasm }));
ready.catch(() => {}); // 失敗は、読むときに知らせる
onmessage = async ({ data: { id, text, how } }) => {
  try {
    const kome = await ready,
      parts = [];
    await use(kome, how.from ?? "kome");
    let bad;
    for (const s of kome.sentences(text))
      try {
        parts.push(kome.say(s, how).pcm);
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
