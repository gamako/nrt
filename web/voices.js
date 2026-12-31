// kome-tts の声の種類。値は kome-tts のページのプリセットから（速さは、別に選べるので入れない）。
// pitch（高さ）と timbre（声の太さ・幼さ）は半音、accent（抑揚）と volume は元の声が 1、whisper は 0〜1。
// from は声のデータ（無ければ kome-tts）、who はその中の何番目か
const semitones = (percent) => 12 * Math.log2(percent / 100);
export const STYLES = {
  kome: {},
  calm: { pitch: semitones(80), accent: 0.8, timbre: semitones(90) },
  male: { from: "mame", who: 0 }, // mame-tts の yamato
  child: { pitch: semitones(112), timbre: semitones(120) },
  whisper: { pitch: semitones(104), accent: 0.55, timbre: semitones(106), volume: 0.45, whisper: 1 },
};
