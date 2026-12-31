# kome-tts（写し）
https://github.com/satoru-net/kome-tts の `5ae5284`（2026-12-27）から写したもの。`index.js` と `kome.wasm` だけは、高さ・抑揚・声の太さ・ささやき・話し手も選べるように直した（下の「直した所」）。ほかは変更していない。Apache-2.0（`LICENSE`・`NOTICE`）。読みの辞書は `LICENSE-ipadic.txt`。
- `standalone/` の `index.js`・`mame-yomi.js`・`matmul.js`・`kome.wasm`・`mame-yomi.lzma`・`words.lzma`
- 男性の声: `voice/chibi-tts-looped-cnn.bin`（`mame-voice.bin`）。元は https://github.com/shunmoridev/mame-tts の `models/chibi-tts-looped-cnn.bin` で、変更していない。Apache-2.0。使うのは `yamato`
- 声は標準サイズ: `ios/App/Data/voice.lzma`（kome.tts）

## 直した所
元の `standalone/` は速さしか選べない。`web/src/lib.rs` にある `say_as` を `standalone/wasm` にも足し、話し手も選べるようにした（`nrt.patch`）。何も選ばなければ、前と同じ音になる。作り直し方:

```sh
git clone https://github.com/satoru-net/kome-tts && cd kome-tts && git checkout 5ae5284
patch -p1 < （ここ）/nrt.patch
cd standalone/wasm && rustup target add wasm32-unknown-unknown
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --locked --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/kome_voice.wasm （ここ）/kome.wasm
```
