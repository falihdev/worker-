import type { NarrationBookmark } from "../contracts"
import {
  GeminiTtsClient,
  geminiTtsModelCandidates,
  getGeminiAudioCredentials,
} from "./gemini-audio"
import { listSsmlBookmarks, normalizeSsmlForCache, parseSsmlPlan } from "./ssml"
import { concatWavPieces, trimWavSilence } from "./wav"

/**
 * VoiceGenerationEngine — synthèse Gemini TTS avec bookmarks mesurés.
 *
 * Le worker est le seul à connaître la clé Gemini. Le SSML décrit le plan de
 * narration (segments + marks) ; chaque segment est synthétisé par Gemini TTS
 * (modèles 3.8 par défaut, `speech_metadata.style` dérivé du débit et de la
 * hauteur), normalisé en WAV PCM 16 bits mono 16 kHz, débarrassé de ses
 * silences de début/fin, puis concaténé. L'offset d'un bookmark est mesuré au
 * début du segment qui le porte : jamais une estimation.
 *
 * Le navigateur ne reçoit que des WAV mis en cache et des offsets de
 * bookmarks déjà mesurés.
 */

export const VOICE_ENGINE_VERSION = "gemini-tts-rest-segments-wav16k-1"

export class MissingBookmarkError extends Error {
  readonly missing: string[]
  constructor(missing: string[]) {
    super(`Bookmarks TTS manquants : ${missing.join(", ")}`)
    this.name = "MissingBookmarkError"
    this.missing = missing
  }
}

export interface SynthesizedSpeech {
  audio: Buffer
  format: "wav"
  durationMs: number
  /** Offsets mesurés dans l'audio (ms), triés. */
  bookmarks: NarrationBookmark[]
  voiceName: string
}

export type SsmlSynthesizer = (ssml: string, voiceName: string, timeoutMs: number) => Promise<SynthesizedSpeech>

export interface VoiceGenerationOptions {
  /** Clés API Gemini (sinon lues dans l'environnement au moment de l'appel). */
  keys?: string[]
  /** Modèles TTS candidats, du plus prioritaire au repli. */
  models?: string[]
  /** Injection utilisée par les tests et le mode fixture. */
  synthesizer?: SsmlSynthesizer
}

function extractVoiceName(ssml: string): string {
  const match = ssml.match(/<voice\s+name="([^"]+)"/)
  return match ? match[1] : "unknown"
}

/**
 * Traduit la prosodie du SSML (`rate`, `pitch` en %) en style transmis à
 * Gemini TTS via `speech_metadata.style` (modèles 3.8+ uniquement).
 */
export function geminiStyleForProsody(rate: number, pitch: number): string {
  const parts = ["clear, warm, pedagogic teacher narration", "natural pronunciation of scientific terms"]
  if (rate >= 25) parts.push(`noticeably faster pace (${Math.round(rate)}% faster)`)
  else if (rate > 0) parts.push(`slightly faster pace (${Math.round(rate)}% faster)`)
  else if (rate <= -15) parts.push(`slower, deliberate pace (${Math.abs(Math.round(rate))}% slower)`)
  else if (rate < 0) parts.push(`slightly slower pace (${Math.abs(Math.round(rate))}% slower)`)
  if (pitch >= 10) parts.push("higher, brighter pitch")
  else if (pitch > 0) parts.push("slightly higher pitch")
  else if (pitch <= -10) parts.push("lower, deeper pitch")
  else if (pitch < 0) parts.push("slightly lower pitch")
  return parts.join("; ")
}

async function synthesizeWithGemini(
  client: Pick<GeminiTtsClient, "synthesizeSegment">,
  ssml: string,
  voiceName: string,
  timeoutMs: number,
): Promise<SynthesizedSpeech> {
  const plan = parseSsmlPlan(ssml)
  const resolvedVoice = plan.voiceName || voiceName
  if (!plan.segments.length) {
    throw new Error(`Gemini TTS (${resolvedVoice}) : aucune narration exploitable dans le plan SSML.`)
  }
  const style = geminiStyleForProsody(plan.rate, plan.pitch)
  const deadlineAt = Date.now() + timeoutMs

  // Les segments d'un même beat sont indépendants : on les synthétise en
  // parallèle sous une échéance partagée pour réduire la latence du beat.
  const pieces = await Promise.all(
    plan.segments.map(async (segment) => {
      const result = await client.synthesizeSegment({
        text: segment.text,
        voiceName: resolvedVoice,
        style,
        deadlineAt,
      })
      // Silences de début/fin retirés : le bookmark du segment tombe au début
      // de la parole effective.
      const trimmed = trimWavSilence(result.audio)
      return { segment, wav: trimmed }
    }),
  )

  const joined = concatWavPieces(pieces.map((piece) => ({ wav: piece.wav, gapAfterMs: 0 })))
  const maxAt = Math.max(0, joined.durationMs - 1)
  const bookmarks: NarrationBookmark[] = []
  for (let index = 0; index < pieces.length; index += 1) {
    const atMs = Math.min(maxAt, Math.max(0, Math.round(joined.offsetsMs[index] ?? 0)))
    for (const mark of pieces[index].segment.marksBefore) {
      bookmarks.push({
        mark,
        atMs,
        kind: mark.startsWith("beat:") ? "beat" : "command",
      })
    }
  }
  bookmarks.sort((a, b) => a.atMs - b.atMs)

  return {
    audio: joined.wav,
    format: "wav",
    durationMs: joined.durationMs,
    bookmarks,
    voiceName: resolvedVoice,
  }
}

export class VoiceGenerationEngine {
  private readonly synthesizer: SsmlSynthesizer | null
  private readonly configured: boolean
  private readonly primaryModel: string

  constructor(options: VoiceGenerationOptions = {}) {
    const models = options.models?.length ? options.models : undefined
    this.primaryModel = models?.[0] ?? geminiTtsModelCandidates()[0] ?? "gemini-3.8-flash-lite-tts"
    if (options.synthesizer) {
      this.synthesizer = options.synthesizer
      this.configured = true
      return
    }
    const fixedKeys = options.keys
    const configured = fixedKeys ? fixedKeys.length > 0 : getGeminiAudioCredentials() !== null
    if (configured) {
      const client = new GeminiTtsClient({ keys: fixedKeys, models })
      this.synthesizer = (ssml, voiceName, timeoutMs) => synthesizeWithGemini(client, ssml, voiceName, timeoutMs)
      this.configured = true
    } else {
      this.synthesizer = null
      this.configured = false
    }
  }

  isConfigured(): boolean {
    return this.configured
  }

  /** Matière première de la clé de cache : moteur + modèle TTS primaire + SSML normalisé. */
  cacheMaterial(ssml: string): string {
    return `${VOICE_ENGINE_VERSION}\n${this.primaryModel}\n${normalizeSsmlForCache(ssml)}`
  }

  /**
   * Synthétise un SSML et vérifie que TOUS les bookmarks déclarés ont été
   * horodatés. Un bookmark manquant fait échouer la synthèse : mieux vaut
   * régénérer que synchroniser une commande sur une estimation.
   */
  async synthesize(ssml: string, options: { timeoutMs?: number } = {}): Promise<SynthesizedSpeech> {
    if (!this.synthesizer) {
      throw new Error(
        "Gemini TTS n'est pas configuré : renseignez GEMINI_API_KEY (ou GEMINI_API_KEYS) dans l'environnement du worker.",
      )
    }
    const voiceName = extractVoiceName(ssml)
    const result = await this.synthesizer(ssml, voiceName, options.timeoutMs ?? 45_000)
    const expected = listSsmlBookmarks(ssml)
    const found = new Set(result.bookmarks.map((bookmark) => bookmark.mark))
    const missing = expected.filter((mark) => !found.has(mark))
    if (missing.length) throw new MissingBookmarkError(missing)
    return result
  }
}
