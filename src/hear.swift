// この Mac の中だけで、声を文字にする（macOS 26 以降の SpeechTranscriber）。hear.mjs が組み立てて、起動したままにする。
// 入力: 長さ（4 バイト、リトルエンディアン）+ 音（16 kHz・16 ビット・1 チャンネル）の繰り返し。
// 出力: 1 つにつき 1 行の JSON（{"text":…} か {"error":…}）。初めに、使える状態になったら {"ready":true}
import AVFoundation
import Speech

struct Failure: LocalizedError { let errorDescription: String? }

func reply(_ x: [String: Any]) {
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: x) + Data("\n".utf8))
}

func transcriber(_ locale: Locale) -> SpeechTranscriber {
  SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [])
}

/// 日本語のモデルが無ければ、Apple から受け取る
func prepare() async throws -> Locale {
  guard SpeechTranscriber.isAvailable, let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "ja-JP")) else {
    throw Failure(errorDescription: "この Mac では、日本語の文字起こしを使えません")
  }
  if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber(locale)]) { try await request.downloadAndInstall() }
  return locale
}

func hear(_ pcm: Data, _ locale: Locale) async throws -> String {
  let module = transcriber(locale)
  let analyzer = SpeechAnalyzer(modules: [module], options: .init(priority: .userInitiated, modelRetention: .processLifetime))
  let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
  let frames = pcm.count / 2
  guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)) else { return "" }
  buffer.frameLength = AVAudioFrameCount(frames)
  _ = pcm.copyBytes(to: UnsafeMutableBufferPointer(start: buffer.int16ChannelData![0], count: frames))
  let (stream, input) = AsyncStream<AnalyzerInput>.makeStream()
  input.yield(AnalyzerInput(buffer: buffer)); input.finish()
  let words = Task { var s = ""; for try await r in module.results { s += String(r.text.characters) }; return s }
  if let end = try await analyzer.analyzeSequence(stream) { try await analyzer.finalizeAndFinish(through: end) } else { await analyzer.cancelAndFinishNow() }
  return try await words.value
}

@main struct Main {
  static func main() async {
    let input = FileHandle.standardInput
    do {
      let locale = try await prepare()
      _ = try await hear(Data(count: 32000), locale) // 初めの 1 回は遅いので、先に済ませておく
      reply(["ready": true])
      while let head = try input.read(upToCount: 4), head.count == 4 {
        let size = Int(UInt32(littleEndian: head.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }))
        guard let pcm = try input.read(upToCount: size), pcm.count == size else { return }
        do { reply(["text": try await hear(pcm, locale)]) } catch { reply(["error": error.localizedDescription]) }
      }
    } catch { reply(["error": error.localizedDescription]) }
  }
}
