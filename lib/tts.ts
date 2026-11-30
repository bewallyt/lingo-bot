import { existsSync } from 'node:fs'
import path from 'node:path'

// Local, open-source text-to-speech: Piper VITS voices run through
// sherpa-onnx (ONNX Runtime on CPU) inside the function itself. No API key,
// no per-character billing — the only cost is ~0.1-0.5s of function CPU per
// sentence. Models are fetched at install time by scripts/fetch-models.mjs.
//
// sherpa-onnx-node is pinned to 1.x on purpose: 2.x removed the built-in
// espeak-ng phonemizer that the Portuguese voice needs.

export type SpeechLanguage = 'pt' | 'zh'

export type SpeechClip = { language: SpeechLanguage; wav: Buffer; durationSeconds: number }

const DEFAULT_SLOW_SPEED = 0.5

// Speed setting of the extra "slow" clip. The voice itself is re-synthesized
// with longer sounds (not a slowed-down recording), so pitch stays natural.
// The setting is nominal: these voices stretch a little less than asked, so
// 0.5 measures out at roughly 0.55-0.6x of natural speed. LINGO_TTS_SLOW_SPEED
// overrides the default; "off" (or any value outside 0.3-0.95) disables the
// slow clip.
export function getSlowSpeed(): number | null {
  const raw = process.env.LINGO_TTS_SLOW_SPEED
  if (raw === undefined || raw.trim() === '') return DEFAULT_SLOW_SPEED
  const speed = Number(raw)
  return Number.isFinite(speed) && speed >= 0.3 && speed <= 0.95 ? speed : null
}

type GeneratedAudio = { samples: Float32Array; sampleRate: number }
type OfflineTts = {
  generateAsync(request: { text: string; sid: number; speed: number; enableExternalBuffer?: boolean }): Promise<GeneratedAudio>
}
type SherpaModule = { OfflineTts: new (config: Record<string, unknown>) => OfflineTts }

const MODELS_DIR = path.join(process.cwd(), 'models')
const PT_DIR = path.join(MODELS_DIR, 'vits-piper-pt_BR-faber-medium')
const ZH_DIR = path.join(MODELS_DIR, 'vits-piper-zh_CN-chaowen-medium')

// Longer messages skip audio: synthesis time grows linearly with length and
// nobody replays a paragraph to practice pronunciation.
const MAX_SPEECH_CHARS = 300

function buildConfig(language: SpeechLanguage): Record<string, unknown> {
  if (language === 'pt') {
    return {
      model: {
        vits: {
          model: path.join(PT_DIR, 'pt_BR-faber-medium.onnx'),
          tokens: path.join(PT_DIR, 'tokens.txt'),
          dataDir: path.join(PT_DIR, 'espeak-ng-data')
        },
        numThreads: 1,
        provider: 'cpu',
        debug: false
      },
      maxNumSentences: 2
    }
  }
  return {
    model: {
      vits: {
        model: path.join(ZH_DIR, 'zh_CN-chaowen-medium.onnx'),
        tokens: path.join(ZH_DIR, 'tokens.txt'),
        lexicon: path.join(ZH_DIR, 'lexicon.txt')
      },
      numThreads: 1,
      provider: 'cpu',
      debug: false
    },
    // Text normalization so "10分钟" is read as 十分钟 instead of dropped
    ruleFsts: ['date.fst', 'phone.fst', 'number.fst'].map(name => path.join(ZH_DIR, name)).join(','),
    maxNumSentences: 2
  }
}

const engines = new Map<SpeechLanguage, Promise<OfflineTts | null>>()

// One engine per language per warm instance. Resolves to null (never throws)
// when the native library or the model files are unavailable, so a broken
// TTS install degrades to text-only replies instead of taking the bot down.
function getEngineAsync(language: SpeechLanguage): Promise<OfflineTts | null> {
  let engine = engines.get(language)
  if (!engine) {
    engine = (async () => {
      const config = buildConfig(language)
      const modelPath = ((config.model as { vits: { model: string } }).vits).model
      if (!existsSync(modelPath)) {
        console.log(JSON.stringify({ source: 'lingo', outcome: 'tts-unavailable', language, reason: 'model-missing' }))
        return null
      }
      try {
        // Dynamic import keeps a native-addon load failure out of module init
        const sherpa = (await import('sherpa-onnx-node')) as unknown as SherpaModule & { default?: SherpaModule }
        const { OfflineTts } = sherpa.default ?? sherpa
        return new OfflineTts(config)
      } catch (error) {
        console.log(JSON.stringify({ source: 'lingo', outcome: 'tts-unavailable', language, reason: error instanceof Error ? error.message.slice(0, 200) : 'load-failed' }))
        return null
      }
    })()
    engines.set(language, engine)
  }
  return engine
}

// What gets read aloud: no Slack tokens, links, emoji codes or emoji.
export function prepareSpeechText({ text, language }: { text: string; language: SpeechLanguage }): string | null {
  let speech = text
    .replace(/<[^<>]*>/g, ' ')
    .replace(/:[a-z0-9_+'-]+:/gi, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, ' ')

  if (language === 'zh') {
    // The Mandarin voice is lexicon-based: anything outside the lexicon is
    // skipped AND echoed to stderr by the engine. Keeping only Han characters,
    // digits and punctuation yields the same audio without message text
    // leaking into function logs.
    speech = speech.replace(/[^\p{Script=Han}\d，。！？、；：,.!?;:\s]/gu, ' ')
    if (!/\p{Script=Han}/u.test(speech)) return null
  } else if (!/\p{L}/u.test(speech)) {
    return null
  }

  speech = speech.replace(/\s+/g, ' ').trim()
  if (speech === '' || speech.length > MAX_SPEECH_CHARS) return null
  return speech
}

function encodeWav({ samples, sampleRate }: GeneratedAudio): Buffer {
  const dataBytes = samples.length * 2
  const wav = Buffer.alloc(44 + dataBytes)
  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(36 + dataBytes, 4)
  wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii')
  wav.writeUInt32LE(16, 16) // PCM header size
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // mono
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28) // byte rate
  wav.writeUInt16LE(2, 32) // block align
  wav.writeUInt16LE(16, 34) // bits per sample
  wav.write('data', 36, 'ascii')
  wav.writeUInt32LE(dataBytes, 40)
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index] ?? 0))
    wav.writeInt16LE(Math.round(clamped * 32767), 44 + index * 2)
  }
  return wav
}

// Returns null when there is nothing speakable or TTS is unavailable.
export async function synthesizeSpeechAsync({
  text,
  language,
  speed = 1.0
}: {
  text: string
  language: SpeechLanguage
  speed?: number
}): Promise<SpeechClip | null> {
  if (process.env.LINGO_TTS === 'off') return null
  const speech = prepareSpeechText({ text, language })
  if (!speech) return null
  const engine = await getEngineAsync(language)
  if (!engine) return null

  // enableExternalBuffer:false copies samples into a normal JS-owned array
  const audio = await engine.generateAsync({ text: speech, sid: 0, speed, enableExternalBuffer: false })
  if (!audio.samples || audio.samples.length === 0) return null
  return { language, wav: encodeWav(audio), durationSeconds: audio.samples.length / audio.sampleRate }
}
