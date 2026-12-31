import type { Language } from "../contracts"
import {
  GeminiSttClient,
  getGeminiAudioCredentials,
  parseGeminiTranscript,
} from "./gemini-audio"
import { parseWav } from "./wav"

/**
 * VoiceRecognitionEngine — transcription Gemini (STT) des questions vocales.
 *
 * Le navigateur enregistre un WAV PCM 16 bits mono 16 kHz (voir
 * `client/audio-recorder.ts`) : aucun transcodage n'est nécessaire côté worker.
 * Le WAV est envoyé à Gemini en `inlineData` avec une consigne de réponse JSON
 * `{ transcript, language }`. La langue détectée (`fr`, `ar`, `en`) est
 * normalisée en locale (`fr-FR`, `ar-DZ`, `en-US`) pour le reste du moteur,
 * avec repli sur la langue du cours.
 */

export interface RecognitionResult {
  text: string
  /** Locale détectée (ex. « fr-FR ») ou langue du cours. */
  language: string
  durationMs: number
}

export type SpeechRecognizerFn = (input: {
  audio: Buffer
  languages: string[]
  primaryLocale: string
  timeoutMs: number
}) => Promise<RecognitionResult>

export interface GeminiSttLike {
  transcribe(input: {
    audio: Buffer
    mimeType: string
    prompt: string
    timeoutMs: number
  }): Promise<{ text: string; model: string }>
}

export interface VoiceRecognitionOptions {
  /** Injection utilisée par les tests et le mode fixture. */
  recognizer?: SpeechRecognizerFn
  /** Client STT injectable ; sinon construit avec `keys` / `models` / `fetchImpl`. */
  client?: GeminiSttLike
  /** Clés API Gemini (sinon lues dans l'environnement au moment de l'appel). */
  keys?: string[]
  /** Modèles STT candidats, du plus prioritaire au repli. */
  models?: string[]
  fetchImpl?: typeof fetch
}

export const LOCALE_BY_LANGUAGE: Record<Language, string> = {
  fr: "fr-FR",
  ar: "ar-DZ",
  en: "en-US",
}

const LANGUAGE_LABEL: Record<Language, string> = {
  fr: "français",
  ar: "arabe",
  en: "anglais",
}

export function baseLanguageFromLocale(locale: string | null | undefined): Language | null {
  const base = (locale ?? "").split("-")[0]?.toLowerCase()
  if (base === "fr" || base === "ar" || base === "en") return base
  return null
}

export function localeCandidates(courseLanguage: Language): string[] {
  const primary = LOCALE_BY_LANGUAGE[courseLanguage]
  const others = (["fr-FR", "ar-DZ", "en-US"] as const).filter((locale) => locale !== primary)
  return [primary, ...others]
}

/**
 * Normalise la langue renvoyée par le modèle (`fr`, `fr-FR`, `French`, …) en
 * locale connue du moteur ; repli sur la locale principale du cours.
 */
export function normalizeDetectedLocale(raw: string, fallbackLocale: string): string {
  const cleaned = (raw ?? "").trim()
  const base = baseLanguageFromLocale(cleaned)
  if (base) return LOCALE_BY_LANGUAGE[base]
  const lower = cleaned.toLowerCase()
  if (/^(french|fran[cç]ais|fran[cç]aise|francais)/.test(lower)) return "fr-FR"
  if (/^(arabic|arabe|algerian|algérien|darija|دارجة|العربية|عربية)/.test(lower)) return "ar-DZ"
  if (/^(english|anglais|anglaise)/.test(lower)) return "en-US"
  return fallbackLocale
}

function decodeBase64Audio(audioBase64: string): Buffer {
  const comma = audioBase64.startsWith("data:") ? audioBase64.indexOf(",") : -1
  const payload = comma >= 0 ? audioBase64.slice(comma + 1) : audioBase64
  return Buffer.from(payload, "base64")
}

function safeWavDuration(audio: Buffer): number {
  try {
    const parsed = parseWav(audio)
    return Math.round((parsed.dataSize / parsed.byteRate) * 1000)
  } catch {
    return 0
  }
}

function buildSttPrompt(input: { languages: string[]; primaryLocale: string }): string {
  const primary = baseLanguageFromLocale(input.primaryLocale)
  const allowed = Array.from(
    new Set(
      input.languages
        .map((locale) => baseLanguageFromLocale(locale))
        .filter((language): language is Language => language !== null),
    ),
  )
  const lines = [
    "Tu es le module de reconnaissance vocale d'un tuteur de médecine et de biochimie.",
    "Transcris fidèlement et mot pour mot la question orale de l'étudiant contenue dans l'audio.",
    "Conserve les termes scientifiques, les noms de molécules et les sigles tels quels (ATP, NADH, hexokinase…), même s'ils sont prononcés avec un accent.",
  ]
  if (primary) {
    lines.push(
      `La langue du cours est ${LANGUAGE_LABEL[primary]} ; l'étudiant peut poser sa question en ${allowed
        .map((language) => LANGUAGE_LABEL[language])
        .join(", ")}.`,
    )
  }
  lines.push(
    'Réponds uniquement par un objet JSON valide de la forme {"transcript":"<transcription exacte>","language":"<fr|ar|en>"} où language est la langue principale réellement parlée.',
    "N'ajoute ni commentaire, ni traduction, ni correction de la question.",
  )
  return lines.join(" ")
}

async function recognizeWithGemini(
  client: GeminiSttLike,
  input: { audio: Buffer; languages: string[]; primaryLocale: string; timeoutMs: number },
): Promise<RecognitionResult> {
  const durationMs = safeWavDuration(input.audio)
  const response = await client.transcribe({
    audio: input.audio,
    mimeType: "audio/wav",
    prompt: buildSttPrompt(input),
    timeoutMs: input.timeoutMs,
  })
  let parsed: { transcript: string; language: string }
  try {
    parsed = parseGeminiTranscript(response.text)
  } catch {
    // Réponse non JSON : on garde le texte brut plutôt que de perdre la question.
    parsed = { transcript: (response.text ?? "").trim(), language: "" }
  }
  if (!parsed.transcript) {
    throw new Error("Aucune parole comprise dans l'enregistrement. Réessayez en parlant plus près du micro.")
  }
  return {
    text: parsed.transcript,
    language: normalizeDetectedLocale(parsed.language, input.primaryLocale),
    durationMs,
  }
}

export class VoiceRecognitionEngine {
  private readonly recognizer: SpeechRecognizerFn | null
  private readonly configured: boolean

  constructor(options: VoiceRecognitionOptions = {}) {
    if (options.recognizer) {
      this.recognizer = options.recognizer
      this.configured = true
      return
    }
    if (options.client) {
      const client = options.client
      this.recognizer = (input) => recognizeWithGemini(client, input)
      this.configured = true
      return
    }
    const fixedKeys = options.keys
    const configured = fixedKeys ? fixedKeys.length > 0 : getGeminiAudioCredentials() !== null
    if (configured) {
      const client = new GeminiSttClient({
        keys: fixedKeys,
        models: options.models?.length ? options.models : undefined,
        fetchImpl: options.fetchImpl,
      })
      this.recognizer = (input) => recognizeWithGemini(client, input)
      this.configured = true
    } else {
      this.recognizer = null
      this.configured = false
    }
  }

  isConfigured(): boolean {
    return this.configured
  }

  async recognize(input: {
    audioBase64: string
    courseLanguage: Language
    mimeType?: string
    timeoutMs?: number
  }): Promise<RecognitionResult> {
    if (!this.recognizer) {
      throw new Error(
        "Gemini STT n'est pas configuré : renseignez GEMINI_API_KEY (ou GEMINI_API_KEYS) dans l'environnement du worker.",
      )
    }
    const audio = decodeBase64Audio(input.audioBase64)
    if (audio.length < 44 || audio.toString("ascii", 0, 4) !== "RIFF") {
      throw new Error("Format audio non reconnu : un WAV PCM 16 bits est attendu (enregistré par le navigateur).")
    }
    const parsed = parseWav(audio)
    if (parsed.durationMs < 200) throw new Error("Enregistrement trop court : maintenez le micro plus longtemps.")
    if (parsed.durationMs > 30_000) throw new Error("Enregistrement trop long (30 secondes maximum).")
    const languages = localeCandidates(input.courseLanguage)
    const result = await this.recognizer({
      audio,
      languages,
      primaryLocale: languages[0],
      timeoutMs: input.timeoutMs ?? 25_000,
    })
    if (!result.text.trim()) {
      throw new Error("Transcription vide : aucune parole détectée.")
    }
    return result
  }
}
