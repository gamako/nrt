// 外の API（Vercel AI Gateway）で、声を文字にし、言い終わりを判定する。学習には使わせない。使った金額もここで数える
import { appendFileSync, readFileSync } from "node:fs";
import { summary } from "./text.mjs";

const noTraining = { disallowPromptTraining: true };
const QUESTIONS = {
  finished:
    "Has the speaker finished what they wanted to say, so that the assistant should answer now? The text is Japanese speech recognition output. Answer no if the sentence is cut off or more is clearly coming.",
  addressed:
    "Is the speaker talking to the AI coding assistant (Claude, クロード), rather than to another person in the room, on the phone, or is it a TV?",
  thinking:
    "Is the speaker only thinking aloud, hesitating or announcing that they are about to speak (for example うーんと、そうだな / えっと、ちょっと待って / 今はその), with no question, request, answer or opinion yet, so that the assistant should stay silent and keep waiting? Answer no if the words contain anything to respond to, including a short answer to the assistant's last question such as はい or いいえ.",
};

/** 声の聞き取りの失敗を、原因が分かる言葉にする。声が聞き取りにくかったのとは違うので */
export function whyNotHeard(e) {
  if (e.name === "TimeoutError") return "ネットワークエラーのようです（聞き取りのサービスから返事がありません）";
  if (e instanceof TypeError && e.message === "fetch failed")
    return "ネットワークエラーです（聞き取りのサービスにつながりません）";
  if (/^transcription 5\d\d:/.test(e.message))
    return "聞き取りのサービスが、一時的に使えません。少し待って、もう一度話してください";
}

/** 16 kHz・16 bit・モノラルの WAV */
function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export class Gateway {
  boot = Date.now();
  spent = [];

  /** key: 鍵を返す関数（無ければ ""）。file: 使った金額の記録。changed: 使った金額が変わったときに呼ぶ */
  constructor({ key, file, dailyUsd, changed }) {
    Object.assign(this, { key, file, dailyUsd, changed });
    try {
      this.spent = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      /* 初回 */
    }
  }

  /** 使った金額。session は、今の会話 */
  spend(session) {
    return { ...summary(this.spent, { session, boot: this.boot, now: Date.now() }), limit: this.dailyUsd };
  }

  async transcribe(pcm, session) {
    const body = {
      audio: wav(pcm).toString("base64"),
      mediaType: "audio/wav",
      providerOptions: { gateway: noTraining, microsoft: { language: "ja" } },
    };
    const seconds = pcm.length / 32000;
    const r = await this.call("transcription", "microsoft/mai-transcribe-2.5", body, session, { seconds });
    return (r.text ?? "").trim();
  }

  /** 言い終わったか・話しかけた声か・考えているだけか、の確からしさ */
  async judge(text, lastReply, session) {
    const state = { assistant_last_message: lastReply.slice(-1000), user_words_so_far: text };
    const body = {
      providerOptions: { gateway: noTraining },
      stateParts: [{ type: "text", text: JSON.stringify(state) }],
      questions: Object.fromEntries(
        Object.entries(QUESTIONS).map(([name, instructions]) => [name, { type: "boolean", instructions }]),
      ),
    };
    const r = await this.call("decision", "typesafe-ai/jev-1.16.0", body, session);
    const p = (name, none = 1) => Number(r.answers?.[name]?.probability ?? none);
    return { finished: p("finished"), addressed: p("addressed"), thinking: p("thinking", 0) };
  }

  async call(kind, model, body, session, more) {
    const since = Date.now() - 86400e3;
    if (this.spent.reduce((n, s) => (s.time > since ? n + s.usd : n), 0) >= this.dailyUsd)
      throw new Error("音声の 1 日の費用の上限に達しました");
    const r = await fetch(`https://ai-gateway.vercel.sh/v4/ai/${kind}-model`, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${this.key()}`,
        "content-type": "application/json",
        "ai-gateway-protocol-version": "0.0.1",
        "ai-gateway-auth-method": "api-key",
        [`ai-${kind}-model-specification-version`]: "4",
        "ai-model-id": model,
      },
    });
    if (!r.ok) throw new Error(`${kind} ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const reply = await r.json();
    const usd = Number(reply.providerMetadata?.gateway?.cost) || 0;
    const s = { time: Date.now(), usd, kind, session, ...more };
    this.spent.push(s);
    appendFileSync(this.file, JSON.stringify(s) + "\n", { mode: 0o600 });
    this.changed();
    return reply;
  }
}
