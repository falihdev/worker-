"use client"

import dynamic from "next/dynamic"
import { useMemo } from "react"

import { stableSeed } from "./rough"
import {
  TEXT_PADDING_X,
  TEXT_PADDING_Y,
  charFactorFor,
  clamp01,
  layoutText,
  lineProgress,
  lineProgressRanges,
} from "./text-layout"
import type { HandwritingFont } from "./handwriting-tegaki"

/**
 * Texte du tableau révélé selon la progression déterministe de la commande.
 *
 * - Polices manuscrites (`caveat`, `amiri`) : moteur Tegaki en temps contrôlé,
 *   ligne par ligne, chargé dynamiquement (voir `handwriting-tegaki.tsx`) ;
 * - autres polices : texte HTML avec révélation par `clip-path` (écriture) ou
 *   fondu / tampon.
 *
 * Toutes les dimensions reçues sont en px CSS (déjà converties depuis le repère
 * logique 1600 × 900 par le tableau).
 */

// Import dynamique : Tegaki et ses polices ne sont chargés qu'au premier texte manuscrit.
const TegakiLine = dynamic(() => import("./handwriting-tegaki").then((mod) => mod.TegakiLine), {
  ssr: false,
  loading: () => null,
})

export type BoardFont = "caveat" | "amiri" | "sans" | "serif"

const FONT_STACKS: Record<BoardFont, string> = {
  caveat: '"Caveat", "Segoe Print", "Bradley Hand", "Comic Sans MS", cursive',
  amiri: '"Amiri", "Noto Naskh Arabic", "Traditional Arabic", "Times New Roman", serif',
  sans: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif',
  serif: 'Georgia, "Times New Roman", Cambria, serif',
}

export interface RevealTextProps {
  text: string
  /** Largeur de la boîte en px CSS. */
  width: number
  /** Hauteur de la boîte en px CSS. */
  height: number
  /** Taille de police demandée en px CSS. */
  fontSize: number
  color: string
  font: BoardFont
  /** Utiliser le moteur manuscrit (Tegaki) pour caveat/amiri. */
  handwriting: boolean
  align: "left" | "center" | "right"
  /** Progression 0..1 de la révélation. */
  progress: number
  /** Type d'animation de la commande (write, fade, stamp, none). */
  animation?: "write" | "draw" | "fade" | "stamp" | "none"
  /** Identifiant de commande, pour une graine Tegaki stable. */
  commandId: string
  className?: string
  style?: React.CSSProperties
}

export function RevealText({
  text,
  width,
  height,
  fontSize,
  color,
  font,
  handwriting,
  align,
  progress,
  animation = "write",
  commandId,
  className,
  style,
}: RevealTextProps) {
  const p = clamp01(progress)
  const rtl = font === "amiri"
  const useTegaki = handwriting && (font === "caveat" || font === "amiri")

  const layout = useMemo(
    () =>
      layoutText({
        text,
        maxWidth: Math.max(20, width),
        maxHeight: Math.max(20, height),
        fontSize: Math.max(1, fontSize),
        charFactor: charFactorFor(text, rtl),
      }),
    [text, width, height, fontSize, rtl],
  )

  const ranges = useMemo(() => lineProgressRanges(layout.lines), [layout.lines])
  const innerWidth = Math.max(10, width - TEXT_PADDING_X * 2)
  const innerHeight = Math.max(10, height - TEXT_PADDING_Y * 2)

  if (p <= 0) {
    return <div aria-hidden className={className} style={{ width, height, ...style }} />
  }

  if (useTegaki) {
    return (
      <div
        className={className}
        style={{
          width,
          height,
          padding: `${TEXT_PADDING_Y}px ${TEXT_PADDING_X}px`,
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          alignItems: align === "center" ? "center" : align === "right" ? "flex-end" : "flex-start",
          overflow: "visible",
          ...style,
        }}
      >
        {layout.lines.map((line, index) => {
          const range = ranges[index]!
          const local = lineProgress(range, p)
          return (
            <div
              key={index}
              style={{
                width: innerWidth,
                height: layout.lineHeight,
                flex: "0 0 auto",
                display: "flex",
                justifyContent: align === "center" ? "center" : align === "right" ? "flex-end" : "flex-start",
                direction: rtl ? "rtl" : "ltr",
              }}
            >
              {local > 0 ? (
                <TegakiLine
                  text={line}
                  font={font as HandwritingFont}
                  progress={local}
                  fontSize={layout.fontSize}
                  color={color}
                  seed={stableSeed(`${commandId}:${index}`)}
                  width={innerWidth}
                  height={layout.lineHeight}
                />
              ) : null}
            </div>
          )
        })}
      </div>
    )
  }

  // Révélation HTML : clip-path pour « write », fondu / tampon sinon.
  let transform: string | undefined
  let clipPath: string | undefined
  let opacity = 1
  if (animation === "fade" || animation === "stamp") {
    opacity = p
    if (animation === "stamp") transform = `scale(${0.92 + 0.08 * p})`
  } else if (animation !== "none") {
    clipPath = rtl ? `inset(0 0 0 ${(1 - p) * 100}%)` : `inset(0 ${(1 - p) * 100}% 0 0)`
  }

  const textAlign = align === "center" ? "center" : align === "right" ? "right" : "left"
  return (
    <div
      className={className}
      style={{
        width,
        height,
        padding: `${TEXT_PADDING_Y}px ${TEXT_PADDING_X}px`,
        boxSizing: "border-box",
        overflow: "hidden",
        ...style,
      }}
    >
      <div
        style={{
          width: innerWidth,
          maxHeight: innerHeight,
          color,
          fontFamily: FONT_STACKS[font],
          fontSize: layout.fontSize,
          lineHeight: `${layout.lineHeight}px`,
          textAlign,
          direction: rtl ? "rtl" : "ltr",
          whiteSpace: "pre",
          opacity,
          clipPath,
          transform,
          transformOrigin: "center center",
          overflow: "visible",
        }}
      >
        {layout.lines.map((line, index) => (
          <div key={index}>{line || "\u00A0"}</div>
        ))}
      </div>
    </div>
  )
}
