import type { Language } from "../contracts"
import { resolveSpeechCues } from "./scientific-validation"

/**
 * Construction et relecture du plan SSML avec bookmarks.
 *
 * Le SSML reste le format pivot de la narration : un chunk (= une scène) est
 * découpé beat par beat, chaque beat reçoit un bookmark de début et, pour
 * chaque commande, un bookmark placé juste avant la phrase `cue`. Le SSML
 * n'est jamais envoyé tel quel à un moteur tiers : `parseSsmlPlan` le relit en
 * segments ordonnés (texte parlé + marks avant), Gemini TTS synthétise chaque
 * segment, puis `voice-generation.ts` mesure l'offset de chaque bookmark sur
 * l'audio concaténé (début du segment qui le porte). Aucune durée n'est estimée.
 */

export const SSML_ENGINE_VERSION = "ssml-bookmarks-2"

export interface SsmlSegment {
  /** Texte parlé du segment. */
  text: string
  /** Marks à insérer juste avant ce texte (dans l'ordre). */
  marksBefore: string[]
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

/** Nettoie un texte de narration : retire balises, URL, caractères de contrôle. */
export function sanitizeSpeechText(text: string): string {
  return text
    .replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Découpe une phrase en segments aux positions des cues et associe à chaque
 * segment les marks (bookmarks) à insérer avant lui. `startMark` est toujours
 * placé au tout début (position 0). Les cues sont résolus séquentiellement :
 * un mot répété dans la phrase ne fait pas coïncider deux commandes.
 */
export function splitSpeechIntoSegments(
  speechInput: string,
  startMark: string,
  cues: Array<{ mark: string; cue?: string }>,
): SsmlSegment[] {
  const speech = sanitizeSpeechText(speechInput)
  if (!speech) return []

  // Regroupe les marks par position (0 pour un cue absent/introuvable).
  const byIndex = new Map<number, string[]>()
  const pushMark = (index: number, mark: string) => {
    const list = byIndex.get(index) ?? []
    if (!list.includes(mark)) list.push(mark)
    byIndex.set(index, list)
  }
  pushMark(0, startMark)
  const indices = resolveSpeechCues(speech, cues.map((item) => item.cue))
  for (const [cueIndex, item] of cues.entries()) {
    const resolved = indices[cueIndex] ?? 0
    const index = resolved < 0 || resolved >= speech.length ? 0 : resolved
    pushMark(index, item.mark)
  }

  const positions = [...byIndex.keys()].sort((a, b) => a - b)
  if (!positions.length || positions[0] !== 0) positions.unshift(0)

  const segments: SsmlSegment[] = []
  for (let i = 0; i < positions.length; i += 1) {
    const index = positions[i]
    const next = i + 1 < positions.length ? positions[i + 1] : speech.length
    const text = speech.slice(index, next).replace(/\s+/g, " ").trim()
    const marks = byIndex.get(index) ?? []
    if (text) {
      segments.push({ text, marksBefore: [...marks] })
    } else if (marks.length) {
      if (segments.length) segments[segments.length - 1].marksBefore.push(...marks)
      else if (i + 1 < positions.length) pushMark(positions[i + 1], marks[0])
    }
  }
  return segments
}

const LATIN_RUN = /[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9'’\-]*(?:[ \t]+[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9'’\-]*)*/g

/**
 * En narration arabe, les termes scientifiques français/latins sont encadrés
 * par `<lang xml:lang="fr-FR">` pour améliorer la prononciation. Les sigles
 * courts (ATP, NADH, ADN, O2…) sont laissés tels quels.
 */
export function renderSpeechContent(text: string, language: Language): string {
  if (language !== "ar") return escapeXml(text)
  let result = ""
  let last = 0
  for (const match of text.matchAll(LATIN_RUN)) {
    const start = match.index ?? 0
    const run = match[0]
    result += escapeXml(text.slice(last, start))
    const compact = run.replace(/\s+/g, "")
    const isAcronym = compact.length <= 5 && compact === compact.toUpperCase()
    const hasLetters = /[A-Za-zÀ-ÖØ-öø-ÿ]{3,}/.test(run)
    if (!isAcronym && hasLetters) {
      result += `<lang xml:lang="fr-FR">${escapeXml(run)}</lang>`
    } else {
      result += escapeXml(run)
    }
    last = start + run.length
  }
  result += escapeXml(text.slice(last))
  return result
}

export interface BuildSsmlInput {
  voiceName: string
  locale: string
  language: Language
  rate: number
  pitch: number
  segments: SsmlSegment[]
}

function formatPercent(value: number): string {
  const rounded = Math.round(value)
  return `${rounded >= 0 ? "+" : ""}${rounded}%`
}

export function buildSsml(input: BuildSsmlInput): string {
  const inner = input.segments
    .map((segment) => {
      const marks = segment.marksBefore.map((mark) => `<bookmark mark="${escapeXml(mark)}"/>`).join("")
      const content = renderSpeechContent(segment.text, input.language)
      return `${marks}<lang xml:lang="${escapeXml(input.locale)}">${content}</lang>`
    })
    .join(" ")
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(input.locale)}">` +
    `<voice name="${escapeXml(input.voiceName)}">` +
    `<prosody rate="${formatPercent(input.rate)}" pitch="${formatPercent(input.pitch)}">${inner}</prosody>` +
    `</voice></speak>`
  )
}

/** Normalisation utilisée uniquement pour la clé de cache (jamais pour la synthèse). */
export function normalizeSsmlForCache(ssml: string): string {
  return ssml.replace(/>\s+</g, "><").replace(/\s+/g, " ").trim()
}

/** Extrait la liste ordonnée des bookmarks déclarés dans un SSML. */
export function listSsmlBookmarks(ssml: string): string[] {
  return [...ssml.matchAll(/<bookmark\s+mark="([^"]+)"\s*\/>/g)].map((match) => match[1])
}

/** Décode les entités XML produites par `escapeXml` (dans le bon ordre). */
export function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

export interface ParsedSsmlSegment {
  /** Texte parlé, balises internes retirées et entités XML décodées. */
  text: string
  /** Marks (bookmarks) placés juste avant ce segment, dans l'ordre. */
  marksBefore: string[]
}

export interface SsmlPlan {
  voiceName: string
  locale: string
  /** Débit en pourcentage tel que déclaré dans `<prosody rate="…">`. */
  rate: number
  /** Hauteur en pourcentage tel que déclarée dans `<prosody pitch="…">`. */
  pitch: number
  segments: ParsedSsmlSegment[]
}

function parsePercentAttr(attrs: string, name: string): number {
  const match = new RegExp(`\\b${name}="([+-]?\\d+(?:\\.\\d+)?)%"`).exec(attrs)
  const value = match ? Number(match[1]) : 0
  return Number.isFinite(value) ? value : 0
}

/**
 * Relit un SSML produit par `buildSsml` en plan exploitable par le TTS :
 * voix, locale, prosodie (débit/hauteur) et segments ordonnés avec leurs
 * marks. Les balises `<lang>` imbriquées (termes latins en narration arabe)
 * sont aplaties dans le texte parlé.
 */
export function parseSsmlPlan(ssml: string): SsmlPlan {
  const voiceMatch = ssml.match(/<voice\s+name="([^"]*)"/)
  const speakMatch = ssml.match(/<speak\b[^>]*\bxml:lang="([^"]*)"/)
  const prosodyMatch = ssml.match(/<prosody\b([^>]*)>/)
  const prosodyAttrs = prosodyMatch?.[1] ?? ""
  const prosodyStart = prosodyMatch ? (prosodyMatch.index ?? 0) + prosodyMatch[0].length : 0
  const prosodyEnd = ssml.lastIndexOf("</prosody>")
  const body = ssml.slice(prosodyStart, prosodyEnd > prosodyStart ? prosodyEnd : ssml.length)

  const segments: ParsedSsmlSegment[] = []
  const pending: string[] = []
  let current: string[] = []
  let depth = 0
  const tokenPattern = /<bookmark\s+mark="([^"]*)"\s*\/>|<\/?[^>]+>|([^<]+)/g

  const flush = () => {
    const text = current.join("").replace(/\s+/g, " ").trim()
    current = []
    if (text) segments.push({ text, marksBefore: pending.splice(0) })
  }

  for (const match of body.matchAll(tokenPattern)) {
    if (match[1] !== undefined) {
      // Un bookmark rencontré alors qu'un texte implicite (hors `<lang>`) est
      // en cours ferme d'abord ce segment.
      if (depth === 0 && current.some((part) => part.trim())) flush()
      pending.push(decodeXml(match[1]))
      continue
    }
    if (match[2] !== undefined) {
      const decoded = decodeXml(match[2])
      if (depth > 0 || decoded.trim()) current.push(decoded)
      continue
    }
    const tag = match[0]
    if (/^<lang\b/i.test(tag)) {
      depth += 1
    } else if (/^<\/lang>/i.test(tag)) {
      depth = Math.max(0, depth - 1)
      if (depth === 0) flush()
    }
  }
  flush()

  return {
    voiceName: voiceMatch ? decodeXml(voiceMatch[1]) : "",
    locale: speakMatch ? decodeXml(speakMatch[1]) : "",
    rate: parsePercentAttr(prosodyAttrs, "rate"),
    pitch: parsePercentAttr(prosodyAttrs, "pitch"),
    segments,
  }
}
