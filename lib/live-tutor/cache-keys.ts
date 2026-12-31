import { hashContent } from "./hash"
import type { MoleculeContent, PathwayData } from "./contracts"

/**
 * Clés de cache adressées par contenu. Toute modification des options, de la
 * voix, du débit ou de la version moteur change la clé et force un recalcul.
 */

export function audioCacheMaterial(input: {
  engineVersion: string
  normalizedSsml: string
  voiceName: string
  rate: number
  pitch: number
}): string {
  return `${input.engineVersion}\nvoice=${input.voiceName}\nrate=${input.rate}\npitch=${input.pitch}\n${input.normalizedSsml}`
}

export async function audioCacheKey(material: string): Promise<string> {
  return hashContent({ kind: "audio", material })
}

export async function chunkAudioCacheKey(input: {
  engineVersion: string
  beatKeys: string[]
  gapsMs: number[]
  sampleRate: number
  channels: number
}): Promise<string> {
  return hashContent({ kind: "chunk_audio", ...input })
}

export type MoleculeCacheInput = Pick<
  MoleculeContent,
  "smiles" | "highlightAtoms" | "highlightBonds" | "highlightGroups"
> & { width: number; height: number; engineVersion: string }

export async function moleculeCacheKey(input: MoleculeCacheInput): Promise<string> {
  return hashContent({
    kind: "molecule",
    smiles: input.smiles,
    highlightAtoms: input.highlightAtoms ?? [],
    highlightBonds: input.highlightBonds ?? [],
    highlightGroups: input.highlightGroups ?? [],
    width: input.width,
    height: input.height,
    engineVersion: input.engineVersion,
  })
}

export async function pathwayCacheKey(input: {
  pathway: PathwayData
  targetWidth: number
  targetHeight: number
  engineVersion: string
}): Promise<string> {
  return hashContent({
    kind: "pathway",
    pathwayId: input.pathway.id,
    pathwayVersion: input.pathway.version,
    pathway: input.pathway,
    targetWidth: input.targetWidth,
    targetHeight: input.targetHeight,
    engineVersion: input.engineVersion,
  })
}
