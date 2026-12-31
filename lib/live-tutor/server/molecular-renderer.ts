import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import type { MainModule } from "@rdkit/rdkit"
import { MoleculeContentSchema, type MoleculeContent } from "../contracts"

/**
 * Rendu moléculaire côté worker avec RDKit.js (WASM).
 *
 * Le navigateur ne charge jamais RDKit : il reçoit un SVG déjà calculé,
 * nettoyé et mis en cache par contenu (SMILES + options + version moteur).
 */

export const RDKIT_ENGINE_VERSION = "rdkit-js-2026.9.3"

let rdkitPromise: Promise<MainModule> | null = null

type MoleculeContentInput = Pick<
  MoleculeContent,
  "smiles" | "highlightAtoms" | "highlightBonds" | "highlightGroups"
>

/**
 * Crée un `require` Node ancré sur un chemin réel du système de fichiers.
 *
 * Quand ce module est regroupé par Turbopack (`next dev` / `next build`),
 * `import.meta.url` peut contenir le segment littéral `[project]`, ce qui fait
 * résoudre `node_modules` vers `...[project]/node_modules/...` (inexistant).
 */
function createNodeRequire(): NodeRequire {
  const moduleUrl = typeof import.meta.url === "string" ? import.meta.url : ""
  if (moduleUrl.startsWith("file://") && !moduleUrl.includes("[project]")) {
    try {
      return createRequire(moduleUrl)
    } catch {
      // Repli sur la racine du projet ci-dessous.
    }
  }
  return createRequire(path.join(process.cwd(), "package.json"))
}

function resolveWasmPath(requireFn: NodeRequire): string {
  const candidates: string[] = []
  try {
    candidates.push(requireFn.resolve("@rdkit/rdkit/RDKit_minimal.wasm"))
  } catch {
    // Sous-chemin non exporté selon la version : on passe par le chemin du JS.
  }
  try {
    candidates.push(path.join(path.dirname(requireFn.resolve("@rdkit/rdkit")), "RDKit_minimal.wasm"))
  } catch {
    // Repli sur node_modules relatif au répertoire courant ci-dessous.
  }
  candidates.push(path.join(process.cwd(), "node_modules", "@rdkit", "rdkit", "dist", "RDKit_minimal.wasm"))

  let lastError: unknown = new Error("Chemin RDKit_minimal.wasm introuvable")
  for (const candidate of candidates) {
    try {
      // Vérifie à la fois l'existence et la lisibilité du fichier WASM.
      const bytes = readFileSync(/*turbopackIgnore: true*/ candidate)
      if (bytes.byteLength > 0) {
        return candidate
      }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

async function initRdkit(): Promise<MainModule> {
  const requireFn = createNodeRequire()
  const mod = requireFn("@rdkit/rdkit") as
    | { default?: (options?: unknown) => Promise<MainModule> }
    | ((options?: unknown) => Promise<MainModule>)
  const init = typeof mod === "function" ? mod : mod.default
  if (typeof init !== "function") {
    throw new Error("Initialiseur @rdkit/rdkit introuvable")
  }
  const wasmPath = resolveWasmPath(requireFn)
  // wasmBinary évite toute résolution interne d'Emscripten (fetch/cwd/[project]).
  return init({
    locateFile: () => wasmPath,
    wasmBinary: readFileSync(/*turbopackIgnore: true*/ wasmPath),
  })
}

export async function getRDKit(): Promise<MainModule> {
  if (!rdkitPromise) {
    rdkitPromise = initRdkit().catch((error) => {
      // Ne pas mettre en cache une promesse rejetée : on retente au prochain appel.
      rdkitPromise = null
      throw error
    })
  }
  return rdkitPromise
}

export function sanitizeGeneratedSvg(svg: string): string {
  const cleaned = svg.replace(/<\?xml[^>]*\?>/gi, "").trim()
  if (!/^<svg[\s>]/i.test(cleaned)) throw new Error("SVG RDKit invalide")
  if (/<script\b|<foreignObject\b|\son\w+\s*=|\bjavascript:/i.test(cleaned)) {
    throw new Error("SVG RDKit rejeté par le nettoyage de sécurité")
  }
  return cleaned
}

export function hexToRgba(hex: string, alpha = 0.3): [number, number, number, number] {
  const value = hex.replace("#", "")
  const r = Number.parseInt(value.slice(0, 2), 16) / 255
  const g = Number.parseInt(value.slice(2, 4), 16) / 255
  const b = Number.parseInt(value.slice(4, 6), 16) / 255
  return [Math.round(r * 1000) / 1000, Math.round(g * 1000) / 1000, Math.round(b * 1000) / 1000, alpha]
}

export interface RenderedMolecule {
  svg: string
  width: number
  height: number
  smiles: string
  canonicalSmiles: string
  atomCount: number
}

interface RdkitMolJson {
  molecules?: Array<{
    atoms?: Array<{ z?: number }>
    bonds?: Array<{ atoms?: [number, number] }>
  }>
}

/**
 * Génère le SVG d'une molécule. Lève une erreur explicite si le SMILES est
 * invalide ou si un indice de surlignage sort de la molécule : le pipeline de
 * validation peut alors demander une réparation au LLM.
 */
export async function renderMoleculeSvg(
  input: MoleculeContentInput,
  width = 360,
  height = 250,
): Promise<RenderedMolecule> {
  const parsed = MoleculeContentSchema.parse({
    smiles: input.smiles,
    highlightAtoms: input.highlightAtoms,
    highlightBonds: input.highlightBonds,
    highlightGroups: input.highlightGroups,
  })
  const RDKit = await getRDKit()
  const mol = RDKit.get_mol(parsed.smiles)
  if (!mol) {
    throw new Error(`SMILES invalide : ${parsed.smiles}`)
  }
  try {
    if (!mol.is_valid()) throw new Error(`SMILES invalide : ${parsed.smiles}`)
    const canonicalSmiles = mol.get_smiles()
    const json = JSON.parse(mol.get_json()) as RdkitMolJson
    const atoms = json.molecules?.[0]?.atoms ?? []
    const bonds = json.molecules?.[0]?.bonds ?? []
    const atomCount = atoms.length
    const atomSet = new Set<number>()
    const bondColor = new Map<number, [number, number, number, number]>()
    const atomColor = new Map<number, [number, number, number, number]>()
    const defaultColor = hexToRgba("#2563eb", 0.28)

    for (const atom of parsed.highlightAtoms ?? []) {
      if (atom < 0 || atom >= atomCount) {
        throw new Error(`Atome surligné ${atom} hors limites (${atomCount} atomes) pour ${parsed.smiles}`)
      }
      atomSet.add(atom)
      atomColor.set(atom, defaultColor)
    }

    const bondIndexForPair = (pair: [number, number]): number => {
      const [a, b] = pair
      if (a < 0 || a >= atomCount || b < 0 || b >= atomCount) {
        throw new Error(`Liaison surlignée [${a}, ${b}] hors limites (${atomCount} atomes)`)
      }
      const index = bonds.findIndex(
        (bond) => bond.atoms && ((bond.atoms[0] === a && bond.atoms[1] === b) || (bond.atoms[0] === b && bond.atoms[1] === a)),
      )
      if (index < 0) throw new Error(`Aucune liaison entre les atomes ${a} et ${b} dans ${parsed.smiles}`)
      return index
    }

    for (const pair of parsed.highlightBonds ?? []) {
      const bondIndex = bondIndexForPair(pair)
      bondColor.set(bondIndex, defaultColor)
      atomSet.add(pair[0])
      atomSet.add(pair[1])
      if (!atomColor.has(pair[0])) atomColor.set(pair[0], defaultColor)
      if (!atomColor.has(pair[1])) atomColor.set(pair[1], defaultColor)
    }

    for (const group of parsed.highlightGroups ?? []) {
      const color = hexToRgba(group.color ?? "#f59e0b", 0.34)
      for (const atom of group.atoms ?? []) {
        if (atom < 0 || atom >= atomCount) {
          throw new Error(`Groupe ${group.name}: atome ${atom} hors limites (${atomCount} atomes)`)
        }
        atomSet.add(atom)
        atomColor.set(atom, color)
      }
      for (const pair of group.bonds ?? []) {
        const bondIndex = bondIndexForPair(pair)
        bondColor.set(bondIndex, color)
      }
    }

    const details: Record<string, unknown> = {
      width,
      height,
      addAtomIndices: false,
      bondLineWidth: 1.5,
      fixedBondLength: 32,
      minFontSize: 11,
      maxFontSize: 15,
      clearBackground: false,
      atoms: [...atomSet],
      bonds: [...bondColor.keys()],
    }
    if (atomColor.size) {
      details.highlightAtomColors = Object.fromEntries(atomColor.entries())
      details.highlightColour = [0.15, 0.39, 0.92, 0.28]
    }
    if (bondColor.size) {
      details.highlightBondColors = Object.fromEntries(bondColor.entries())
      details.highlightBondWidthMultiplier = 8
    }
    const svgRaw = moleculeSvg(mol, details)
    return {
      svg: sanitizeGeneratedSvg(svgRaw),
      width,
      height,
      smiles: parsed.smiles,
      canonicalSmiles,
      atomCount,
    }
  } finally {
    mol.delete()
  }
}

function moleculeSvg(mol: { get_svg_with_highlights: (details: string) => string }, details: Record<string, unknown>): string {
  return mol.get_svg_with_highlights(JSON.stringify(details))
}

/** Vérifie qu'un SMILES est syntaxiquement valide sans générer de SVG. */
export async function validateSmiles(smiles: string): Promise<{ valid: boolean; canonical?: string; error?: string }> {
  const RDKit = await getRDKit()
  const mol = RDKit.get_mol(smiles)
  if (!mol) return { valid: false, error: "SMILES invalide" }
  try {
    if (!mol.is_valid()) return { valid: false, error: "SMILES invalide" }
    return { valid: true, canonical: mol.get_smiles() }
  } finally {
    mol.delete()
  }
}

/** Recherche d'un motif structural (SMARTS) — utilisé par la validation scientifique. */
export async function matchSmarts(smiles: string, smarts: string): Promise<boolean> {
  const RDKit = await getRDKit()
  const mol = RDKit.get_mol(smiles)
  const query = RDKit.get_qmol(smarts)
  if (!mol || !query) {
    mol?.delete()
    query?.delete()
    return false
  }
  try {
    return mol.get_substruct_match(query).length > 2
  } catch {
    return false
  } finally {
    mol.delete()
    query.delete()
  }
}
