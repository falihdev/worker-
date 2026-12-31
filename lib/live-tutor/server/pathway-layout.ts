import ELK from "elkjs/lib/elk.bundled.js"
import type { ElkExtendedEdge, ElkNode } from "elkjs/lib/elk-api"
import {
  PathwayDataSchema,
  type PathwayData,
  type PathwayLayout,
  type PathwayLayoutEdge,
  type PathwayLayoutNode,
} from "../contracts"

/**
 * Calcul de disposition des voies métaboliques avec ELK.js (côté worker
 * uniquement). Le client ne reçoit que le résultat mis en cache.
 */

export const ELK_ENGINE_VERSION = "elkjs-0.12.2"

const elk = new ELK()

export interface PathwayLayoutOptions {
  /** Boîte cible utilisée pour choisir la variante la plus lisible. */
  targetWidth: number
  targetHeight: number
}

function nodeSize(label: string, kind: string): { width: number; height: number } {
  const width = Math.min(250, Math.max(112, Math.ceil(label.length * 8.3 + 34)))
  const height = kind === "complex" ? 62 : kind === "cofactor" ? 56 : 52
  return { width, height }
}

function candidateOptions(direction: "RIGHT" | "DOWN", wrap: "NONE" | "SINGLE_EDGE" | "MULTI_EDGE", aspect: number) {
  const options: Record<string, string> = {
    "elk.algorithm": "layered",
    "elk.direction": direction,
    "elk.edgeRouting": "ORTHOGONAL",
    "elk.spacing.nodeNode": "36",
    "elk.layered.spacing.nodeNodeBetweenLayers": "64",
    "elk.spacing.edgeNode": "18",
    "elk.spacing.edgeEdge": "12",
    "elk.spacing.componentComponent": "48",
    "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
    "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
    "elk.layered.cycleBreaking.strategy": "GREEDY",
    "elk.padding": "[top=14,left=14,bottom=14,right=14]",
  }
  if (wrap !== "NONE") {
    options["elk.layered.wrapping.strategy"] = wrap
    options["elk.aspectRatio"] = String(aspect)
  }
  return options
}

interface Candidate {
  direction: "RIGHT" | "DOWN"
  wrap: "NONE" | "SINGLE_EDGE" | "MULTI_EDGE"
  options: Record<string, string>
}

function buildGraph(pathway: PathwayData, nodeSizes: Map<string, { width: number; height: number }>): ElkNode {
  const children: ElkNode[] = pathway.nodes.map((node) => {
    const size = nodeSizes.get(node.id)!
    return { id: node.id, width: size.width, height: size.height }
  })
  const edges: ElkExtendedEdge[] = [
    ...pathway.steps.map((step) => ({
      id: `step:${step.id}`,
      sources: [step.from],
      targets: [step.to],
    })),
    ...pathway.links.map((link) => ({
      id: `link:${link.id}`,
      sources: [link.from],
      targets: [link.to],
    })),
  ]
  return { id: "root", children, edges }
}

function midpoint(points: Array<{ x: number; y: number }>): { x: number; y: number } {
  if (!points.length) return { x: 0, y: 0 }
  const middle = Math.floor((points.length - 1) / 2)
  const a = points[middle]
  const b = points[Math.min(points.length - 1, middle + 1)]
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

function extractLayout(
  input: PathwayData,
  graph: ElkNode,
  options: Record<string, string>,
  algorithm: string,
): PathwayLayout {
  const nodes: PathwayLayoutNode[] = []
  for (const child of graph.children ?? []) {
    nodes.push({
      id: child.id,
      x: Number(child.x ?? 0),
      y: Number(child.y ?? 0),
      width: Number(child.width ?? 120),
      height: Number(child.height ?? 52),
    })
  }
  const stepsById = new Map(input.steps.map((step) => [step.id, step]))
  const linksById = new Map(input.links.map((link) => [link.id, link]))
  const edges: PathwayLayoutEdge[] = []
  for (const edge of (graph.edges ?? []) as ElkExtendedEdge[]) {
    const points: Array<{ x: number; y: number }> = []
    for (const section of edge.sections ?? []) {
      points.push({ x: section.startPoint.x, y: section.startPoint.y })
      for (const bend of section.bendPoints ?? []) points.push({ x: bend.x, y: bend.y })
      points.push({ x: section.endPoint.x, y: section.endPoint.y })
    }
    if (!points.length && edge.labels?.length) {
      const label = edge.labels[0]
      points.push({ x: label.x ?? 0, y: label.y ?? 0 })
    }
    if (edge.id.startsWith("step:")) {
      const stepId = edge.id.slice(5)
      const step = stepsById.get(stepId)
      const labels: NonNullable<PathwayLayoutEdge["labels"]> = []
      if (step?.enzyme && points.length) {
        const mid = midpoint(points)
        labels.push({ x: Math.round(mid.x), y: Math.round(mid.y - 6), text: step.enzyme, kind: "enzyme" })
      }
      edges.push({ id: edge.id, stepId, points, labels: labels.length ? labels : undefined })
    } else if (edge.id.startsWith("link:")) {
      const linkId = edge.id.slice(5)
      const link = linksById.get(linkId)
      const labels: NonNullable<PathwayLayoutEdge["labels"]> = []
      if (link?.label && points.length) {
        const mid = midpoint(points)
        labels.push({ x: Math.round(mid.x), y: Math.round(mid.y - 6), text: link.label, kind: link.kind })
      }
      edges.push({ id: edge.id, linkId, points, labels: labels.length ? labels : undefined })
    }
  }
  void options
  return {
    width: Math.round(Number(graph.width ?? 0)),
    height: Math.round(Number(graph.height ?? 0)),
    algorithm,
    nodes,
    edges,
  }
}

/** Calcule la disposition la plus lisible dans la boîte cible. */
export async function layoutPathway(
  pathwayInput: PathwayData,
  options: PathwayLayoutOptions = { targetWidth: 900, targetHeight: 500 },
): Promise<PathwayLayout> {
  const pathway = PathwayDataSchema.parse(pathwayInput)
  const nodeSizes = new Map(pathway.nodes.map((node) => [node.id, nodeSize(node.label, node.kind)]))
  const base = buildGraph(pathway, nodeSizes)
  const aspect = options.targetWidth / options.targetHeight

  const candidates: Candidate[] = [
    { direction: "RIGHT", wrap: "SINGLE_EDGE", options: candidateOptions("RIGHT", "SINGLE_EDGE", aspect) },
    { direction: "RIGHT", wrap: "MULTI_EDGE", options: candidateOptions("RIGHT", "MULTI_EDGE", aspect) },
    { direction: "DOWN", wrap: "SINGLE_EDGE", options: candidateOptions("DOWN", "SINGLE_EDGE", aspect) },
    { direction: "DOWN", wrap: "NONE", options: candidateOptions("DOWN", "NONE", aspect) },
    { direction: "RIGHT", wrap: "NONE", options: candidateOptions("RIGHT", "NONE", aspect) },
  ]

  let best: { graph: ElkNode; candidate: Candidate; score: number } | null = null
  const failures: string[] = []
  for (const candidate of candidates) {
    try {
      const graph = await elk.layout({ ...base, layoutOptions: candidate.options })
      const width = Math.max(1, Number(graph.width ?? 1))
      const height = Math.max(1, Number(graph.height ?? 1))
      // Échelle de lecture si le graphe est ajusté dans la boîte cible.
      const scale = Math.min(options.targetWidth / width, options.targetHeight / height)
      // Léger bonus aux graphes dont le ratio reste proche de la boîte.
      const ratio = Math.min(width / height, height / width) / Math.min(aspect, 1 / aspect)
      const score = scale * (0.9 + 0.1 * Math.min(1, ratio))
      if (!best || score > best.score) best = { graph, candidate, score }
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (!best) {
    throw new Error(`ELK n'a pas pu disposer la voie ${pathway.id}: ${failures.join(" | ")}`)
  }
  return extractLayout(
    pathway,
    best.graph,
    best.candidate.options,
    `elk.layered/${best.candidate.direction}/wrap:${best.candidate.wrap}`,
  )
}
