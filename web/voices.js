// 読み上げの声の一覧。初めからある声と、利用者が作った声（このブラウザに覚える）
// 値は、元の声を 100 とした割合（ささやきは 0〜100）。初めからある声の値は、kome-tts のページのプリセットから
export const DIALS = [
  ["pitch", "高さ", 40, 180, 100],
  ["timbre", "幼さ", 70, 135, 100],
  ["accent", "抑揚", 0, 200, 100],
  ["whisper", "ささやき", 0, 100, 0],
  ["volume", "音量", 30, 150, 100],
];
/** 元の声。from は声のデータ、who はその中の何番目か（male は mame-tts の yamato） */
const BASES = { female: { from: "kome", who: 1 }, male: { from: "mame", who: 0 } };
const PLAIN = { base: "female", ...Object.fromEntries(DIALS.map(([key, , , , usual]) => [key, usual])) };
const BUILT = [
  { id: "kome", name: "標準" },
  { id: "calm", name: "落ち着いた声", pitch: 80, accent: 80, timbre: 90 },
  { id: "male", name: "男性の声", base: "male" },
  { id: "child", name: "幼い声", pitch: 112, timbre: 120 },
  { id: "whisper", name: "ヒソヒソ声", pitch: 104, accent: 55, timbre: 106, volume: 45, whisper: 100 },
].map((v) => ({ ...PLAIN, ...v }));

/** 利用者が作った声。壊れた値は、普通の値に直す */
function own() {
  let list;
  try {
    list = JSON.parse(localStorage.getItem("voices"));
  } catch {
    /* 読めなければ、無いものとする */
  }
  return (Array.isArray(list) ? list : [])
    .filter((v) => typeof v?.id === "string" && v.id.startsWith("own-"))
    .map((v) => ({
      id: v.id,
      name: String(v.name ?? ""),
      base: BASES[v.base] ? v.base : "female",
      ...Object.fromEntries(
        DIALS.map(([key, , min, max, usual]) => [
          key,
          Number.isFinite(v[key]) ? Math.min(max, Math.max(min, v[key])) : usual,
        ]),
      ),
    }));
}
const keep = (list) => localStorage.setItem("voices", JSON.stringify(list));

export const voices = () => [...BUILT, ...(globalThis.localStorage ? own() : [])];
export const find = (id) => voices().find((v) => v.id === id) ?? BUILT[0];
export const isOwn = (id) => id.startsWith("own-");
/** その声を元に、新しい声を作る。番号を返す */
export function copy(id) {
  const from = find(id),
    names = new Set(voices().map((v) => v.name)),
    stem = from.name.replace(/ \d+$/, "");
  let n = 2;
  while (names.has(`${stem} ${n}`)) n++;
  const made = { ...from, id: "own-" + Date.now().toString(36), name: `${stem} ${n}` };
  keep([...own(), made]);
  return made.id;
}
export const change = (id, part) => keep(own().map((v) => (v.id === id ? { ...v, ...part } : v)));
export const remove = (id) => keep(own().filter((v) => v.id !== id));

const semitones = (percent) => 12 * Math.log2(percent / 100);
/** 声を作る部品に渡す形 */
export function how(id) {
  const v = find(id);
  return {
    ...BASES[v.base],
    pitch: semitones(v.pitch),
    timbre: semitones(v.timbre),
    accent: v.accent / 100,
    volume: v.volume / 100,
    whisper: v.whisper / 100,
  };
}
