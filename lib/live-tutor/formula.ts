import katex from "katex"
import "katex/contrib/mhchem"

/**
 * Rendu KaTeX + mhchem. `trust: false` interdit `\href`, `\htmlClass`, etc. :
 * une formule générée par le LLM ne peut pas injecter de HTML ou d'URL.
 */
export interface FormulaRenderOptions {
  displayMode?: boolean
  color?: string
  fontSizePx?: number
}

export function renderFormulaToString(latex: string, options: FormulaRenderOptions = {}): string {
  return katex.renderToString(latex, {
    displayMode: options.displayMode ?? true,
    throwOnError: true,
    trust: false,
    strict: "ignore",
    output: "htmlAndMathml",
    errorColor: "#b91c1c",
  })
}

export function validateFormula(latex: string): { valid: boolean; error?: string } {
  const trimmed = latex.trim()
  if (!trimmed) return { valid: false, error: "Formule vide" }
  if (trimmed.length > 500) return { valid: false, error: "Formule trop longue (500 caractères max)" }
  try {
    katex.renderToString(trimmed, {
      displayMode: true,
      throwOnError: true,
      trust: false,
      strict: "ignore",
      output: "htmlAndMathml",
    })
    return { valid: true }
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error) }
  }
}
