import { extractJsonObject, geminiApiKeys, geminiModelCandidates } from "./gemini"
import { buildWav, toMono16kWav } from "./wav"

/**
 * Client Gemini pour l'audio du Live Tutor (REST `v1beta:generateContent`).
 *
 * - TTS : modèles Gemini TTS (`gemini-3.8-flash-lite-tts` par défaut, repli
 *   `gemini-3.8-flash-tts`, puis `gemini-3.1-flash-tts-preview`). Les modèles
 *   3.8 renvoient un WAV 24 kHz et acceptent `speech_metadata.style` (débit,
 *   hauteur, ton pédagogique) ; les modèles antérieurs renvoient du PCM L16
 *   24 kHz sans style. Toute sortie est normalisée en WAV PCM 16 bits mono
 *   16 kHz par `decodeGeminiAudio`.
 * - STT : modèles texte multimodaux (cascade `geminiModelCandidates()`), audio
 *   WAV en `inlineData`, réponse JSON `{ transcript, language }`.
 *
 * Comme `GeminiClient`, chaque couple modèle × clé est un seau de quota : en
 * cas de 429/5xx/réseau on refroidit le seau et on essaie le suivant. Une voix
 * inconnue lève `GeminiVoiceUnavailableError` pour déclencher le repli de voix
 * sans réessayer inutilement d'autres modèles.
 */

const GEMINI_BASE = "https://generativelanguage.googleapis.com"
const COOLDOWN_MS = 45_000

export const GEMINI_TTS_MODELS = [
  "gemini-3.8-flash-lite-tts",
  "gemini-3.8-flash-tts",
  "gemini-3.1-flash-tts-preview",
]

export function geminiTtsModelCandidates(): string[] {
  const configured = (process.env.GEMINI_TTS_MODEL ?? "").trim()
  return Array.from(new Set([configured, ...GEMINI_TTS_MODELS].filter(Boolean)))
}

export function geminiSttModelCandidates(): string[] {
  const configured = (process.env.GEMINI_STT_MODEL ?? "").trim()
  return Array.from(new Set([configured, ...geminiModelCandidates()].filter(Boolean)))
}

/** Seuls les modèles Gemini 3.8+ TTS acceptent `speech_metadata` par part. */
export function ttsModelSupportsSpeechMetadata(model: string): boolean {
  return !/^gemini-(?:2\.|3\.[0-7])/i.test(model)
}

export function getGeminiAudioCredentials(): { keys: string[] } | null {
  const keys = geminiApiKeys()
  return keys.length ? { keys } : null
}

export class GeminiVoiceUnavailableError extends Error {
  readonly voiceName: string
  constructor(voiceName: string, detail: string) {
    super(`Gemini TTS (${voiceName}) : voix indisponible (${detail})`)
    this.name = "VoiceUnavailableError"
    this.voiceName = voiceName
  }
}

interface GeminiPart {
  text?: string
  inlineData?: { data?: string; mimeType?: string }
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] }
    finishReason?: string
  }>
  promptFeedback?: { blockReason?: string }
  error?: { message?: string; status?: string }
}

interface AttemptFailure {
  ok: false
  detail: string
  retryable: boolean
  authError?: boolean
  modelUnavailable?: boolean
  voiceError?: boolean
}

type TtsAttempt =
  | { ok: true; data: Buffer; mimeType: string }
  | AttemptFailure

type TextAttempt =
  | { ok: true; text: string }
  | AttemptFailure

function responseErrorDetail(status: number, raw: string): string {
  try {
    const parsed = JSON.parse(raw) as GeminiGenerateResponse
    if (parsed?.error?.message) return `HTTP ${status} ${parsed.error.message}`.slice(0, 400)
  } catch {
    // corps non JSON
  }
  return `HTTP ${status} ${raw}`.trim().slice(0, 400)
}

function classifyHttpFailure(status: number, detail: string): AttemptFailure {
  if (status === 401 || status === 403) {
    return { ok: false, detail, retryable: false, authError: true }
  }
  if (status === 429 || status >= 500) {
    return { ok: false, detail, retryable: true }
  }
  if (status === 404) {
    return { ok: false, detail, retryable: false, modelUnavailable: true }
  }
  if (status === 408) {
    return { ok: false, detail, retryable: true }
  }
  if (status === 400) {
    if (/\bvoice\b|\bspeaker\b|prebuilt/i.test(detail)) {
      return { ok: false, detail, retryable: false, voiceError: true }
    }
    if (/api[\s_-]?key/i.test(detail)) {
      return { ok: false, detail, retryable: false, authError: true }
    }
    if (/model|not supported|unsupported/i.test(detail)) {
      return { ok: false, detail, retryable: false, modelUnavailable: true }
    }
  }
  return { ok: false, detail, retryable: false }
}

async function postGenerateContent(input: {
  apiKey: string
  model: string
  body: Record<string, unknown>
  timeoutMs: number
  fetchImpl: typeof fetch
}): Promise<{ ok: true; data: GeminiGenerateResponse } | AttemptFailure> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, Math.max(1, input.timeoutMs))
  try {
    const response = await input.fetchImpl(
      `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(input.model)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": input.apiKey },
        body: JSON.stringify(input.body),
        signal: controller.signal,
      },
    )
    if (!response.ok) {
      const raw = (await response.text().catch(() => "")).slice(0, 600)
      return classifyHttpFailure(response.status, responseErrorDetail(response.status, raw))
    }
    const data = (await response.json().catch(() => null)) as GeminiGenerateResponse | null
    if (!data) return { ok: false, detail: "réponse JSON illisible", retryable: true }
    return { ok: true, data }
  } catch (error) {
    if (timedOut) {
      return { ok: false, detail: `délai dépassé (${input.timeoutMs} ms)`, retryable: true }
    }
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      retryable: true,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Décode la charge audio d'une réponse Gemini TTS et la normalise en WAV PCM
 * 16 bits mono 16 kHz. Gère le WAV (Gemini 3.8) et le PCM L16 brut (3.1/2.5).
 */
export function decodeGeminiAudio(base64OrBuffer: string | Buffer, mimeType: string): Buffer {
  const data = typeof base64OrBuffer === "string" ? Buffer.from(base64OrBuffer, "base64") : base64OrBuffer
  if (!data.length) throw new Error("Audio Gemini vide")
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WAVE") {
    return toMono16kWav(data)
  }
  const rateMatch = /\brate=(\d+)/i.exec(mimeType)
  const channelsMatch = /\bchannels=(\d+)/i.exec(mimeType)
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24_000
  const channels = channelsMatch ? Math.max(1, Number(channelsMatch[1])) : 1
  const frameBytes = 2 * channels
  const usable = data.length - (data.length % frameBytes)
  if (usable <= 0) throw new Error("Audio Gemini invalide : flux PCM vide")
  const wav = buildWav(data.subarray(0, usable), sampleRate, channels, 16)
  return toMono16kWav(wav)
}

export interface GeminiTtsOptions {
  keys?: string[]
  models?: string[]
  fetchImpl?: typeof fetch
}

export class GeminiTtsClient {
  private readonly fixedKeys?: string[]
  private readonly fixedModels?: string[]
  private readonly cooldown = new Map<string, number>()
  private readonly fetchImpl: typeof fetch

  constructor(options: GeminiTtsOptions = {}) {
    this.fixedKeys = options.keys
    this.fixedModels = options.models
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private keys(): string[] {
    return this.fixedKeys ?? geminiApiKeys()
  }

  private models(): string[] {
    return this.fixedModels?.length ? this.fixedModels : geminiTtsModelCandidates()
  }

  isConfigured(): boolean {
    return this.keys().length > 0
  }

  /**
   * Synthétise un segment de texte. L'échéance (`deadlineAt`) est partagée par
   * tous les segments d'un même beat : la synthèse ne peut pas dépasser le
   * budget global.
   */
  async synthesizeSegment(input: {
    text: string
    voiceName: string
    style?: string
    deadlineAt: number
  }): Promise<{ audio: Buffer; mimeType: string; model: string }> {
    const keys = this.keys()
    if (!keys.length) {
      throw new Error(
        "Gemini TTS n'est pas configuré : renseignez GEMINI_API_KEY (ou GEMINI_API_KEYS) dans l'environnement du worker.",
      )
    }
    const models = this.models()
    const failures: string[] = []
    const invalidSlots = new Set<number>()

    for (const model of models) {
      for (let slot = 0; slot < keys.length; slot += 1) {
        if (invalidSlots.has(slot)) continue
        const bucket = `${model}#${slot}`
        if ((this.cooldown.get(bucket) ?? 0) > Date.now()) continue
        const remaining = input.deadlineAt - Date.now()
        if (remaining <= 0) {
          throw new Error(`Gemini TTS (${input.voiceName}) : délai dépassé`)
        }
        const result = await this.attempt(keys[slot], model, input, remaining)
        if (result.ok) return { audio: result.data, mimeType: result.mimeType, model }
        failures.push(`${model}: ${result.detail}`)
        if (result.voiceError) {
          throw new GeminiVoiceUnavailableError(input.voiceName, result.detail)
        }
        if (result.authError) {
          invalidSlots.add(slot)
          continue
        }
        if (result.retryable) this.cooldown.set(bucket, Date.now() + COOLDOWN_MS)
        if (result.modelUnavailable) break
      }
      if (invalidSlots.size >= keys.length) break
    }
    throw new Error(
      `Gemini TTS (${input.voiceName}) : aucun modèle disponible (${failures.slice(0, 6).join(" | ") || "tous en refroidissement"})`,
    )
  }

  private async attempt(
    apiKey: string,
    model: string,
    input: { text: string; voiceName: string; style?: string },
    timeoutMs: number,
  ): Promise<TtsAttempt> {
    const part: Record<string, unknown> = { text: input.text }
    if (input.style && ttsModelSupportsSpeechMetadata(model)) {
      part.speech_metadata = { style: input.style }
    }
    const body = {
      contents: [{ role: "user", parts: [part] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: input.voiceName } },
        },
      },
    }
    const response = await postGenerateContent({
      apiKey,
      model,
      body,
      timeoutMs,
      fetchImpl: this.fetchImpl,
    })
    if (!response.ok) return response
    const candidate = response.data.candidates?.[0]
    const inline = candidate?.content?.parts?.find((item) => item.inlineData?.data)?.inlineData
    if (!inline?.data) {
      const reason = candidate?.finishReason ?? response.data.promptFeedback?.blockReason
      return { ok: false, detail: `réponse audio vide${reason ? ` (${reason})` : ""}`, retryable: true }
    }
    try {
      const audio = decodeGeminiAudio(inline.data, inline.mimeType ?? "")
      return { ok: true, data: audio, mimeType: "audio/wav" }
    } catch (error) {
      return {
        ok: false,
        detail: `audio illisible : ${error instanceof Error ? error.message : String(error)}`,
        retryable: false,
      }
    }
  }
}

export interface GeminiSttOptions {
  keys?: string[]
  models?: string[]
  fetchImpl?: typeof fetch
}

export class GeminiSttClient {
  private readonly fixedKeys?: string[]
  private readonly fixedModels?: string[]
  private readonly cooldown = new Map<string, number>()
  private readonly fetchImpl: typeof fetch

  constructor(options: GeminiSttOptions = {}) {
    this.fixedKeys = options.keys
    this.fixedModels = options.models
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private keys(): string[] {
    return this.fixedKeys ?? geminiApiKeys()
  }

  private models(): string[] {
    return this.fixedModels?.length ? this.fixedModels : geminiSttModelCandidates()
  }

  isConfigured(): boolean {
    return this.keys().length > 0
  }

  /** Envoie le WAV de la question et retourne le texte brut JSON du modèle. */
  async transcribe(input: {
    audio: Buffer
    mimeType: string
    prompt: string
    timeoutMs: number
  }): Promise<{ text: string; model: string }> {
    const keys = this.keys()
    if (!keys.length) {
      throw new Error(
        "Gemini STT n'est pas configuré : renseignez GEMINI_API_KEY (ou GEMINI_API_KEYS) dans l'environnement du worker.",
      )
    }
    const models = this.models()
    const failures: string[] = []
    const invalidSlots = new Set<number>()
    const deadlineAt = Date.now() + input.timeoutMs

    for (const model of models) {
      for (let slot = 0; slot < keys.length; slot += 1) {
        if (invalidSlots.has(slot)) continue
        const bucket = `${model}#${slot}`
        if ((this.cooldown.get(bucket) ?? 0) > Date.now()) continue
        const remaining = deadlineAt - Date.now()
        if (remaining <= 0) throw new Error(`Gemini STT : délai dépassé (${input.timeoutMs} ms)`)
        const result = await this.attempt(keys[slot], model, input, remaining)
        if (result.ok) return { text: result.text, model }
        failures.push(`${model}: ${result.detail}`)
        if (result.authError) {
          invalidSlots.add(slot)
          continue
        }
        if (result.retryable) this.cooldown.set(bucket, Date.now() + COOLDOWN_MS)
        if (result.modelUnavailable) break
      }
      if (invalidSlots.size >= keys.length) break
    }
    throw new Error(
      `Gemini STT : aucun modèle disponible (${failures.slice(0, 6).join(" | ") || "tous en refroidissement"})`,
    )
  }

  private async attempt(
    apiKey: string,
    model: string,
    input: { audio: Buffer; mimeType: string; prompt: string },
    timeoutMs: number,
  ): Promise<TextAttempt> {
    const body = {
      contents: [
        {
          role: "user",
          parts: [
            { text: input.prompt },
            { inlineData: { mimeType: input.mimeType, data: input.audio.toString("base64") } },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        thinkingConfig: { thinkingBudget: 0 },
      },
    }
    const response = await postGenerateContent({
      apiKey,
      model,
      body,
      timeoutMs,
      fetchImpl: this.fetchImpl,
    })
    if (!response.ok) return response
    const candidate = response.data.candidates?.[0]
    const text = candidate?.content?.parts
      ?.map((part) => part.text ?? "")
      .join("")
      .trim()
    if (!text) {
      const reason = candidate?.finishReason ?? response.data.promptFeedback?.blockReason
      return { ok: false, detail: `réponse vide${reason ? ` (${reason})` : ""}`, retryable: true }
    }
    return { ok: true, text }
  }
}

/** Extrait `{ transcript, language }` d'une réponse STT Gemini. */
export function parseGeminiTranscript(raw: string): { transcript: string; language: string } {
  const parsed = extractJsonObject(raw) as { transcript?: unknown; language?: unknown } | null
  const transcript = typeof parsed?.transcript === "string" ? parsed.transcript.trim() : ""
  const language = typeof parsed?.language === "string" ? parsed.language.trim() : ""
  return { transcript, language }
}
