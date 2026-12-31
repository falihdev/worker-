"use client"

import { useMemo } from "react"
import katex from "katex"
import "katex/contrib/mhchem"

/**
 * Rendu KaTeX + mhchem des formules et équations de réactions.
 * Le rendu est purement synchrone (aucune animation propre) : la révélation
 * est pilotée par la progression de la commande tableau.
 */

export interface FormulaViewProps {
  tex: string
  /** Mode « display » (centré, plus grand) ou en ligne. */
  displayMode?: boolean
  className?: string
  style?: React.CSSProperties
}

export function renderFormulaHtml(tex: string, displayMode: boolean): { html: string; error: string | null } {
  const source = tex.trim()
  if (!source) return { html: "", error: "Formule vide" }
  try {
    const html = katex.renderToString(source, {
      displayMode,
      throwOnError: true,
      strict: "ignore",
      trust: false,
      output: "html",
    })
    return { html, error: null }
  } catch (error) {
    return { html: "", error: error instanceof Error ? error.message : "Formule invalide" }
  }
}

export function FormulaView({ tex, displayMode = true, className, style }: FormulaViewProps) {
  const rendered = useMemo(() => renderFormulaHtml(tex, displayMode), [tex, displayMode])
  if (rendered.error) {
    return (
      <span
        className={className}
        style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", whiteSpace: "pre-wrap", ...style }}
        title={`Formule non rendue : ${rendered.error}`}
      >
        {tex}
      </span>
    )
  }
  return (
    <span
      className={className}
      style={{ display: "inline-block", ...style }}
      // HTML produit par KaTeX à partir d'une chaîne validée (trust désactivé).
      dangerouslySetInnerHTML={{ __html: rendered.html }}
    />
  )
}
