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

const KEYS = ["base", ...DIALS.map(([key]) => key)];
/** 壊れた値を、普通の値に直す */
const tidy = (v) => ({
  base: Object.hasOwn(BASES, typeof v.base === "string" ? v.base : "") ? v.base : "female",
  ...Object.fromEntries(
    DIALS.map(([key, , min, max, usual]) => [
      key,
      Number.isFinite(v[key]) ? Math.min(max, Math.max(min, v[key])) : usual,
    ]),
  ),
});
function saved(key) {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(key) ?? "null");
  } catch {
    return null;
  }
}
/** 利用者が保存した声 */
function own() {
  const list = saved("voices");
  return (Array.isArray(list) ? list : [])
    .filter((v) => typeof v?.id === "string" && v.id.startsWith("own-") && typeof v.name === "string")
    .map((v) => ({ id: v.id, name: v.name, ...tidy(v) }));
}
const keep = (list) => localStorage.setItem("voices", JSON.stringify(list));

export const voices = () => [...BUILT, ...own()];
export const find = (id) => voices().find((v) => v.id === id) ?? BUILT[0];
export const isOwn = (id) => id.startsWith("own-");

/** 声を選ぶ範囲。普段は全員に同じ声。相手（機械とフォルダー）だけの声を決めてあれば、そちらを使う */
let place = "";
const places = () => {
  const all = saved("places");
  return new Map(all && typeof all === "object" ? Object.entries(all) : []);
};
const apartHere = () => {
  const x = place && places().get(place);
  return typeof x?.voice === "string" ? x : null;
};
const keepHere = (x) => {
  const all = places();
  if (x) all.set(place, x);
  else all.delete(place);
  localStorage.setItem("places", JSON.stringify(Object.fromEntries(all)));
};
/** 話す相手が替わった */
export const aimAt = (where) => (place = where ?? "");
export const isApart = () => !!apartHere();
/** この相手だけの声にする・やめる。始めるときは、今の声から */
export const setApart = (on) => keepHere(on ? { voice: chosen(), tuned: tuned() } : null);
/** 選んである声の番号 */
export function chosen() {
  return apartHere()?.voice ?? globalThis.localStorage?.getItem("voice") ?? "kome";
}
/** 声を作るところ。全員の分と、相手ごとの分 */
export const makers = () => {
  const maker = (id) => (id === "voicevox" ? id : "kome");
  return {
    all: maker(globalThis.localStorage?.getItem("voice")),
    places: Object.fromEntries([...places()].map(([k, x]) => [k, maker(x?.voice)])),
  };
};
export function choose(id) {
  if (isApart()) keepHere({ voice: id });
  else localStorage.setItem("voice", id);
  untune();
}
const tuned = () => (isApart() ? apartHere().tuned : saved("tuned"));

/** 今の声。選んだ声に、つまみで動かした分（まだ保存していないもの）を重ねる */
export function now(id) {
  const t = tuned();
  return t?.of === id ? { ...find(id), ...tidy(t) } : find(id);
}
export const isTuned = (id) => KEYS.some((k) => now(id)[k] !== find(id)[k]);
export function tune(id, part) {
  const t = { ...tidy({ ...now(id), ...part }), of: id };
  if (isApart()) keepHere({ ...apartHere(), tuned: t });
  else localStorage.setItem("tuned", JSON.stringify(t));
}
export function untune() {
  if (isApart()) keepHere({ voice: apartHere().voice });
  else localStorage.removeItem("tuned");
}

/** 新しく追加するときの、初めの名前。今の声の名前に番号を付ける */
export const nameFor = (id) => unused(find(id).name);
/** ほかの声と重ならない名前。重なるなら番号を付ける */
function unused(name) {
  const names = new Set(voices().map((v) => v.name));
  if (!names.has(name)) return name;
  const stem = name.replace(/ \d+$/, "");
  let n = 2;
  while (names.has(`${stem} ${n}`)) n++;
  return `${stem} ${n}`;
}
/** 今の声を、新しい声として足す。番号を返す */
export function add(id, name) {
  const made = {
    ...now(id),
    id: "own-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: unused(name),
  };
  keep([...own(), made]);
  untune();
  return made.id;
}
/** 自分で作った声を、今の値に変える */
export function overwrite(id) {
  const list = own();
  if (!list.some((v) => v.id === id)) return; // 別のタブで消した
  keep(list.map((v) => (v.id === id ? now(id) : v)));
  untune();
}
export function remove(id) {
  keep(own().filter((v) => v.id !== id));
  untune();
}

const semitones = (percent) => 12 * Math.log2(percent / 100);
/** 声を作る部品に渡す形 */
export function how(id) {
  const v = now(id);
  return {
    ...BASES[v.base],
    pitch: semitones(v.pitch),
    timbre: semitones(v.timbre),
    accent: v.accent / 100,
    volume: v.volume / 100,
    whisper: v.whisper / 100,
  };
}
