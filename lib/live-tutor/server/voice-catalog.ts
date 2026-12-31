import type { Language, VoiceProfile } from "../contracts"

/**
 * Catalogue vocal Gemini et chaîne de repli.
 *
 * Gemini TTS expose des voix prébuilt indépendantes de la langue (le modèle
 * détecte la langue du texte). On choisit pour chaque langue un ordre adapté
 * (timbre pédagogique clair), avec repli automatique sur la voix suivante si
 * Gemini refuse une voix (`No matching speaker voice found for name: …`).
 *
 * - Français (locale `fr-FR`) : Kore, Charon, Sulafat.
 * - Arabe (locale `ar-DZ`) : Sulafat, Charon, Kore.
 * - Anglais (locale `en-US`) : Puck, Kore, Charon.
 *
 * `GEMINI_TTS_VOICE` permet de forcer une voix précise (ex. `Puck`).
 */

export interface VoiceCandidate {
  voiceName: string
  locale: string
  gender?: "female" | "male"
}

export const VOICE_CATALOG: Record<Language, VoiceCandidate[]> = {
  fr: [
    { voiceName: "Kore", locale: "fr-FR", gender: "female" },
    { voiceName: "Charon", locale: "fr-FR", gender: "male" },
    { voiceName: "Sulafat", locale: "fr-FR", gender: "female" },
  ],
  ar: [
    { voiceName: "Sulafat", locale: "ar-DZ", gender: "female" },
    { voiceName: "Charon", locale: "ar-DZ", gender: "male" },
    { voiceName: "Kore", locale: "ar-DZ", gender: "female" },
  ],
  en: [
    { voiceName: "Puck", locale: "en-US", gender: "male" },
    { voiceName: "Kore", locale: "en-US", gender: "female" },
    { voiceName: "Charon", locale: "en-US", gender: "male" },
  ],
}

/** Noms de voix prébuilt Gemini (ex. Kore, Puck, Sulafat, Zephyr). */
const GEMINI_VOICE_NAME = /^[A-Za-z][A-Za-z0-9_-]{1,39}$/

export function voiceCandidates(language: Language, preferredVoiceName?: string): VoiceCandidate[] {
  const catalog = VOICE_CATALOG[language]
  const envVoice = (process.env.GEMINI_TTS_VOICE ?? "").trim()
  const preferred = (preferredVoiceName ?? "").trim()
  const ordered: VoiceCandidate[] = []
  const push = (candidate: VoiceCandidate) => {
    if (!ordered.some((item) => item.voiceName === candidate.voiceName)) ordered.push(candidate)
  }
  for (const wanted of [preferred, envVoice]) {
    if (!wanted) continue
    const existing = catalog.find((candidate) => candidate.voiceName.toLowerCase() === wanted.toLowerCase())
    if (existing) {
      push(existing)
      continue
    }
    // Voix prébuilt hors catalogue : on l'essaie d'abord, le repli prendra le
    // relais si Gemini la refuse.
    if (GEMINI_VOICE_NAME.test(wanted)) {
      push({ voiceName: wanted, locale: catalog[0].locale })
    }
  }
  for (const candidate of catalog) push(candidate)
  return ordered
}

export function buildVoiceProfile(
  candidate: VoiceCandidate,
  options: { rate: number; pitch: number; fallbackUsed: boolean },
): VoiceProfile {
  return {
    voiceName: candidate.voiceName,
    locale: candidate.locale,
    ...(candidate.gender ? { gender: candidate.gender } : {}),
    rate: options.rate,
    pitch: options.pitch,
    fallbackUsed: options.fallbackUsed,
  }
}

/**
 * Détecte les erreurs liées à une voix Gemini indisponible, qui justifient
 * d'essayer le candidat suivant. Les autres erreurs (quota, réseau, clé
 * invalide, modèle indisponible) ne doivent pas déclencher un changement de
 * voix.
 */
export function isVoiceUnavailableError(error: unknown): boolean {
  if (error && typeof error === "object" && (error as { name?: unknown }).name === "VoiceUnavailableError") {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  const mentionsVoice = /voice|speaker|prebuilt/i.test(message)
  const transient = /quota|429|401|403|authentication|network|timeout|abort|délai|refroidissement/i.test(message)
  return mentionsVoice && !transient
}
