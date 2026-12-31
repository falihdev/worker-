/**
 * Mise en page du texte manuscrit sur le tableau (repère logique 1600 × 900).
 *
 * Fonctions pures, sans dépendance React ni DOM : elles décident du retour à
 * la ligne et de la taille de police pour qu'un bloc tienne dans la boîte
 * planifiée par le serveur, puis répartissent la progression de l'écriture
 * entre les lignes proportionnellement à leur longueur.
 */

export interface TextLayoutInput {
  text: string
  /** Largeur de la boîte (px logiques du tableau). */
  maxWidth: number
  /** Hauteur de la boîte (px logiques du tableau). */
  maxHeight: number
  fontSize: number
  /** Largeur moyenne d'un caractère en fraction de la taille de police. */
  charFactor?: number
  minFontSize?: number
  maxLines?: number
}

export interface TextLayout {
  lines: string[]
  fontSize: number
  lineHeight: number
  truncated: boolean
}

/** Marge intérieure horizontale du texte dans sa boîte (px logiques). */
export const TEXT_PADDING_X = 6
/** Marge intérieure verticale du texte dans sa boîte (px logiques). */
export const TEXT_PADDING_Y = 4
/** Interligne relatif à la taille de police. */
export const TEXT_LINE_HEIGHT_RATIO = 1.2

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function splitLongWord(word: string, maxChars: number): string[] {
  if (word.length <= maxChars) return [word]
  const parts: string[] = []
  for (let i = 0; i < word.length; i += maxChars) parts.push(word.slice(i, i + maxChars))
  return parts
}

/** Découpe un paragraphe en lignes selon une largeur exprimée en caractères. */
export function wrapParagraph(paragraph: string, maxChars: number): string[] {
  const limit = Math.max(1, Math.floor(maxChars))
  const trimmed = paragraph.trim()
  if (!trimmed) return [""]
  const words = trimmed.split(/\s+/)
  const lines: string[] = []
  let current = ""
  for (const rawWord of words) {
    for (const word of splitLongWord(rawWord, limit)) {
      if (!current) {
        current = word
      } else if (current.length + 1 + word.length <= limit) {
        current = `${current} ${word}`
      } else {
        lines.push(current)
        current = word
      }
    }
  }
  if (current) lines.push(current)
  return lines.length ? lines : [""]
}

function wrapAtSize(
  text: string,
  availableWidth: number,
  fontSize: number,
  charFactor: number,
): { lines: string[]; maxChars: number } {
  const charWidth = Math.max(1, fontSize * charFactor)
  const maxChars = Math.max(4, Math.floor(availableWidth / charWidth))
  const paragraphs = text.replace(/\r\n?/g, "\n").split("\n")
  const lines: string[] = []
  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) {
      lines.push("")
    } else {
      lines.push(...wrapParagraph(paragraph, maxChars))
    }
  }
  // Supprime les lignes vides de tête et de queue.
  while (lines.length && !lines[0]) lines.shift()
  while (lines.length && !lines[lines.length - 1]) lines.pop()
  return { lines, maxChars }
}

/**
 * Calcule les lignes et la taille de police pour tenir dans la boîte :
 * la police diminue progressivement si le texte déborde, puis les lignes en
 * trop sont tronquées avec une ellipse.
 */
export function layoutText(input: TextLayoutInput): TextLayout {
  const charFactor = input.charFactor ?? 0.5
  const requestedSize = Number.isFinite(input.fontSize) ? Math.max(1, input.fontSize) : 16
  // La borne basse est proportionnelle à la taille demandée pour rester
  // indépendante de l'échelle d'affichage (mobile / plein écran).
  const minFontSize = Math.max(1, Math.min(requestedSize, input.minFontSize ?? requestedSize * 0.55))
  const availW = Math.max(20, input.maxWidth - TEXT_PADDING_X * 2)
  const availH = Math.max(20, input.maxHeight - TEXT_PADDING_Y * 2)
  const softMaxLines = input.maxLines ?? 60

  let fontSize = requestedSize
  let wrapped = wrapAtSize(input.text, availW, fontSize, charFactor)

  const fits = (lines: string[], size: number) => lines.length * size * TEXT_LINE_HEIGHT_RATIO <= availH

  // Réduit la police tant que le texte dépasse verticalement (borné par minFontSize).
  let guard = 0
  while (!fits(wrapped.lines, fontSize) && fontSize > minFontSize && guard < 80) {
    fontSize = Math.max(minFontSize, fontSize - 2)
    wrapped = wrapAtSize(input.text, availW, fontSize, charFactor)
    guard += 1
  }

  const lineHeight = Math.ceil(fontSize * TEXT_LINE_HEIGHT_RATIO)
  const maxByHeight = Math.max(1, Math.floor(availH / lineHeight))
  const maxLines = Math.min(softMaxLines, maxByHeight)
  let lines = wrapped.lines
  let truncated = false
  if (lines.length > maxLines) {
    truncated = true
    lines = lines.slice(0, maxLines)
    const lastIndex = lines.length - 1
    let last = lines[lastIndex] ?? ""
    if (last.length > 1) last = `${last.slice(0, Math.max(1, last.length - 1)).trimEnd()}…`
    else last = "…"
    lines[lastIndex] = last
  }
  return { lines, fontSize, lineHeight, truncated }
}

export interface LineProgressRange {
  start: number
  end: number
}

/**
 * Répartit la progression globale 0..1 de l'écriture entre les lignes,
 * proportionnellement au nombre de caractères de chacune.
 */
export function lineProgressRanges(lines: string[]): LineProgressRange[] {
  if (!lines.length) return []
  const weights = lines.map((line) => Math.max(1, line.length))
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const ranges: LineProgressRange[] = []
  let cursor = 0
  for (const weight of weights) {
    const start = cursor / total
    cursor += weight
    const end = cursor / total
    ranges.push({ start, end })
  }
  return ranges
}

/** Progression locale (0..1) d'une ligne pour une progression globale donnée. */
export function lineProgress(range: LineProgressRange, progress: number): number {
  const p = clamp01(progress)
  if (p <= 0) return 0
  if (p >= 1) return 1
  const span = Math.max(0.0001, range.end - range.start)
  return clamp01((p - range.start) / span)
}

/** Facteur de largeur moyenne par caractère selon l'écriture. */
export function charFactorFor(text: string, rtl: boolean): number {
  if (rtl) return 0.52
  // Présence de caractères arabes dans un cours rédigé en français.
  if (/[\u0600-\u06FF]/.test(text)) return 0.52
  return 0.5
}

/** Longueur utile d'un texte pour dimensionner un asset (sans espaces superflus). */
export function textWeight(text: string): number {
  return Math.max(1, text.replace(/\s+/g, " ").trim().length)
}
