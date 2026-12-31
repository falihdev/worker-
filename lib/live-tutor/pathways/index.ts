import { PathwayDataSchema, PathwayIdSchema, type PathwayData, type PathwayId } from "../contracts"
import aminoAcidRaw from "./amino_acid_metabolism.json"
import gluconeogenesisRaw from "./gluconeogenesis.json"
import glycolysisRaw from "./glycolysis.json"
import krebsRaw from "./krebs.json"
import lipidRaw from "./lipid_metabolism.json"
import respiratoryRaw from "./respiratory_chain.json"

/**
 * Bibliothèque versionnée des six voies métaboliques.
 *
 * Chaque JSON est validé au chargement (références de nœuds, cohérence des
 * étapes). Ces contenus sont des supports pédagogiques de biochimie générale :
 * ils ne remplacent ni le cours importé par l'étudiant ni une relecture par
 * un enseignant avant diffusion en production.
 */

const RAW: Record<PathwayId, unknown> = {
  glycolysis: glycolysisRaw,
  krebs: krebsRaw,
  respiratory_chain: respiratoryRaw,
  gluconeogenesis: gluconeogenesisRaw,
  lipid_metabolism: lipidRaw,
  amino_acid_metabolism: aminoAcidRaw,
}

export function validatePathwayData(data: PathwayData): string[] {
  const errors: string[] = []
  const nodeIds = new Set(data.nodes.map((node) => node.id))
  if (nodeIds.size !== data.nodes.length) errors.push(`${data.id}: identifiants de nœuds dupliqués`)
  const stepIds = new Set<string>()
  for (const step of data.steps) {
    if (stepIds.has(step.id)) errors.push(`${data.id}: étape dupliquée ${step.id}`)
    stepIds.add(step.id)
    if (!nodeIds.has(step.from)) errors.push(`${data.id}/${step.id}: nœud source inconnu ${step.from}`)
    if (!nodeIds.has(step.to)) errors.push(`${data.id}/${step.id}: nœud cible inconnu ${step.to}`)
    for (const regulator of step.regulators ?? []) {
      if (regulator.target !== step.id && !nodeIds.has(regulator.target)) {
        errors.push(`${data.id}/${step.id}: régulateur vers cible inconnue ${regulator.target}`)
      }
    }
  }
  const linkIds = new Set<string>()
  for (const link of data.links ?? []) {
    if (linkIds.has(link.id) || stepIds.has(link.id)) errors.push(`${data.id}: lien dupliqué ${link.id}`)
    linkIds.add(link.id)
    if (!nodeIds.has(link.from)) errors.push(`${data.id}/${link.id}: nœud source inconnu ${link.from}`)
    if (!nodeIds.has(link.to)) errors.push(`${data.id}/${link.id}: nœud cible inconnu ${link.to}`)
  }
  return errors
}

function loadPathway(id: PathwayId): PathwayData {
  const parsed = PathwayDataSchema.parse(RAW[id])
  if (parsed.id !== id) throw new Error(`Voie ${id}: identifiant interne ${parsed.id} incohérent`)
  const errors = validatePathwayData(parsed)
  if (errors.length) throw new Error(errors.join(" ; "))
  return parsed
}

const PATHWAY_CACHE = new Map<PathwayId, PathwayData>()

export function getPathway(id: PathwayId): PathwayData {
  const cached = PATHWAY_CACHE.get(id)
  if (cached) return cached
  const loaded = loadPathway(PathwayIdSchema.parse(id))
  PATHWAY_CACHE.set(id, loaded)
  return loaded
}

export function listPathwayIds(): PathwayId[] {
  return Object.keys(RAW) as PathwayId[]
}

export function pathwayTitle(pathway: PathwayData, language: "fr" | "ar" | "en"): string {
  if (language === "ar") return pathway.titleAr ?? pathway.title
  if (language === "en") return pathway.titleEn ?? pathway.title
  return pathway.title
}
