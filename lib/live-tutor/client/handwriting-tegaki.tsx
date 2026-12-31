"use client"

import { useEffect, useState } from "react"
import { TegakiRenderer, type TegakiBundle } from "tegaki/react"

/**
 * Rendu manuscrit Tegaki d'une ligne de texte.
 *
 * Module chargé dynamiquement (bundle lourd) : `tegaki/react` et les polices
 * (`caveat` ≈ 700 Ko, `amiri` ≈ 2,5 Mo) ne sont téléchargés que lorsqu'un
 * texte manuscrit doit être peint. Le temps est entièrement contrôlé par la
 * progression déterministe de la commande tableau (unité `progress`).
 */

export type HandwritingFont = "caveat" | "amiri"

const FONT_STACKS: Record<HandwritingFont, string> = {
  caveat: '"Caveat", "Segoe Print", "Bradley Hand", "Comic Sans MS", cursive',
  amiri: '"Amiri", "Noto Naskh Arabic", "Traditional Arabic", "Times New Roman", serif',
}

const fontCache = new Map<HandwritingFont, Promise<TegakiBundle>>()

export function loadFontBundle(font: HandwritingFont): Promise<TegakiBundle> {
  let cached = fontCache.get(font)
  if (!cached) {
    const promise =
      font === "caveat"
        ? import("tegaki/fonts/caveat").then((mod) => mod.default as unknown as TegakiBundle)
        : import("tegaki/fonts/amiri").then((mod) => mod.default as unknown as TegakiBundle)
    const safe = promise.catch((error) => {
      fontCache.delete(font)
      throw error
    })
    fontCache.set(font, safe)
    cached = safe
  }
  return cached
}

export interface TegakiLineProps {
  text: string
  font: HandwritingFont
  progress: number
  /** Taille de police en px CSS (déjà mise à l'échelle du tableau). */
  fontSize: number
  color: string
  seed: number
  width: number
  height: number
}

interface FontLoadState {
  font: HandwritingFont
  bundle: TegakiBundle | null
  failed: boolean
}

export function TegakiLine({ text, font, progress, fontSize, color, seed, width, height }: TegakiLineProps) {
  const [loaded, setLoaded] = useState<FontLoadState>({ font, bundle: null, failed: false })
  // Changement de police : l'état de l'ancienne police est ignoré immédiatement
  // (dérivé pendant le rendu), puis remplacé par le résultat du chargement.
  const current: FontLoadState = loaded.font === font ? loaded : { font, bundle: null, failed: false }
  const { bundle, failed } = current

  useEffect(() => {
    let active = true
    loadFontBundle(font).then(
      (result) => {
        if (active) setLoaded({ font, bundle: result, failed: false })
      },
      () => {
        if (active) setLoaded({ font, bundle: null, failed: true })
      },
    )
    return () => {
      active = false
    }
  }, [font])

  const clamped = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0

  if (failed) {
    // Police indisponible : repli texte stylé (jamais bloquant pour le cours).
    return (
      <div
        style={{
          width,
          height,
          fontSize,
          lineHeight: `${height}px`,
          color,
          fontFamily: FONT_STACKS[font],
          whiteSpace: "pre",
          overflow: "visible",
          direction: font === "amiri" ? "rtl" : "ltr",
          clipPath:
            font === "amiri"
              ? `inset(0 0 0 ${(1 - clamped) * 100}%)`
              : `inset(0 ${(1 - clamped) * 100}% 0 0)`,
        }}
      >
        {text}
      </div>
    )
  }

  if (!bundle) {
    // Bundle en cours de chargement : réserve la place sans afficher de texte brut.
    return <div aria-hidden style={{ width, height }} />
  }

  return (
    <TegakiRenderer
      text={text}
      font={bundle}
      direction={font === "amiri" ? "rtl" : "ltr"}
      time={{ mode: "controlled", value: clamped, unit: "progress" }}
      seed={seed}
      style={{
        width,
        height,
        fontSize: `${fontSize}px`,
        lineHeight: `${height}px`,
        color,
        overflow: "visible",
        whiteSpace: "nowrap",
      }}
    />
  )
}
