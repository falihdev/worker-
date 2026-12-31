"use client"

import { useMemo } from "react"

import type { PathwayId, PathwayLayoutAsset, PathwayNode, PathwayStep } from "../contracts"
import { clamp01 } from "./text-layout"

/**
 * Rendu SVG d'une voie métabolique à partir de la disposition ELK calculée
 * côté worker (`PathwayLayoutAsset`). Aucun calcul de graphe dans le
 * navigateur : le composant ne fait que peindre nœuds, arêtes et étiquettes,
 * en révélant les étapes dans l'ordre de la voie selon `progress` (0..1).
 */

export const PATHWAY_LABELS: Record<PathwayId, string> = {
  glycolysis: "Glycolyse",
  krebs: "Cycle de Krebs",
  respiratory_chain: "Chaîne respiratoire",
  gluconeogenesis: "Néoglucogenèse",
  lipid_metabolism: "Métabolisme lipidique",
  amino_acid_metabolism: "Métabolisme des acides aminés",
}

export interface PathwayDiagramProps {
  bundle: PathwayLayoutAsset
  focusStepIds?: string[]
  /** Progression de la révélation (0..1). */
  progress?: number
  className?: string
  style?: React.CSSProperties
}

interface NodeStyle {
  fill: string
  stroke: string
  text: string
  strokeWidth: number
  dash?: string
}

const NODE_STYLES: Record<PathwayNode["kind"], NodeStyle> = {
  metabolite: { fill: "#ffffff", stroke: "#1e3a8a", text: "#0f172a", strokeWidth: 1.8 },
  product: { fill: "#ecfdf5", stroke: "#047857", text: "#064e3b", strokeWidth: 1.8 },
  enzyme: { fill: "#fff7ed", stroke: "#c2410c", text: "#7c2d12", strokeWidth: 1.8 },
  cofactor: { fill: "#f5f3ff", stroke: "#6d28d9", text: "#4c1d95", strokeWidth: 1.6, dash: "5 3" },
  complex: { fill: "#eff6ff", stroke: "#1d4ed8", text: "#1e3a8a", strokeWidth: 2.4 },
}

const LINK_COLORS: Record<string, string> = {
  activation: "#15803d",
  inhibition: "#b91c1c",
  transport: "#1d4ed8",
  connection: "#64748b",
}

const EDGE_REVEAL_SPAN = 0.82

function clamp01Local(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

function arrowPath(tip: { x: number; y: number }, previous: { x: number; y: number }, size: number): string {
  const dx = tip.x - previous.x
  const dy = tip.y - previous.y
  const length = Math.hypot(dx, dy)
  if (length < 0.001) return ""
  const ux = dx / length
  const uy = dy / length
  const px = -uy
  const py = ux
  const backX = tip.x - ux * size
  const backY = tip.y - uy * size
  const w = size * 0.5
  return `M ${tip.x} ${tip.y} L ${backX + px * w} ${backY + py * w} L ${backX - px * w} ${backY - py * w} Z`
}

function barPath(tip: { x: number; y: number }, previous: { x: number; y: number }, size: number): string {
  const dx = tip.x - previous.x
  const dy = tip.y - previous.y
  const length = Math.hypot(dx, dy)
  if (length < 0.001) return ""
  const px = -dy / length
  const py = dx / length
  const half = size * 0.55
  return `M ${tip.x + px * half} ${tip.y + py * half} L ${tip.x - px * half} ${tip.y - py * half}`
}

function pointsToPath(points: Array<{ x: number; y: number }>): string {
  if (points.length < 2) return ""
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"} ${Math.round(point.x * 100) / 100} ${Math.round(point.y * 100) / 100}`)
    .join(" ")
}

export function PathwayDiagram({ bundle, focusStepIds, progress = 1, className, style }: PathwayDiagramProps) {
  const { pathway, layout } = bundle
  const p = clamp01(progress)

  const model = useMemo(() => {
    const nodeById = new Map(pathway.nodes.map((node) => [node.id, node]))
    const stepById = new Map<string, PathwayStep>(pathway.steps.map((step) => [step.id, step]))
    const linkById = new Map((pathway.links ?? []).map((link) => [link.id, link]))
    const stepOrder = new Map(pathway.steps.map((step, index) => [step.id, index]))
    const linkOrder = new Map((pathway.links ?? []).map((link, index) => [link.id, index]))

    const steps = layout.edges
      .filter((edge) => edge.stepId)
      .sort((a, b) => (stepOrder.get(a.stepId ?? "") ?? 0) - (stepOrder.get(b.stepId ?? "") ?? 0))
    const links = layout.edges
      .filter((edge) => !edge.stepId && edge.linkId)
      .sort((a, b) => (linkOrder.get(a.linkId ?? "") ?? 0) - (linkOrder.get(b.linkId ?? "") ?? 0))
    const ordered = [...steps, ...links]

    const appearAt = new Map<string, number>()
    const total = Math.max(1, ordered.length)
    ordered.forEach((edge, index) => {
      const at = (index / total) * EDGE_REVEAL_SPAN
      if (edge.stepId) {
        const step = stepById.get(edge.stepId)
        if (step) {
          if (!appearAt.has(step.from)) appearAt.set(step.from, at)
          if (!appearAt.has(step.to)) appearAt.set(step.to, at)
        }
      } else if (edge.linkId) {
        const link = linkById.get(edge.linkId)
        if (link) {
          if (!appearAt.has(link.from)) appearAt.set(link.from, at)
          if (!appearAt.has(link.to)) appearAt.set(link.to, at)
        }
      }
    })
    // Nœuds isolés : visibles dès le début.
    for (const node of pathway.nodes) if (!appearAt.has(node.id)) appearAt.set(node.id, 0)

    return {
      nodeById,
      stepById,
      linkById,
      steps,
      links,
      appearAt,
      total,
    }
  }, [pathway, layout])

  const focus = useMemo(() => (focusStepIds && focusStepIds.length ? new Set(focusStepIds) : null), [focusStepIds])
  const focusedActive = Boolean(focus && focus.size)

  const edgeLocal = (index: number): number => {
    if (p <= 0) return 0
    if (p >= 1) return 1
    const span = EDGE_REVEAL_SPAN / model.total
    const local = clamp01Local((p - index * span) / span)
    return local
  }

  const nodeOpacity = (nodeId: string): number => {
    if (p <= 0) return 0
    if (p >= 1) return 1
    const at = model.appearAt.get(nodeId) ?? 0
    return clamp01Local((p - at) / 0.06)
  }

  const nodeLabel = (node: PathwayNode, width: number): number => {
    const base = node.kind === "cofactor" ? 12.5 : 13.5
    const estimated = (width - 16) / Math.max(4, node.label.length * 0.56)
    return Math.max(9, Math.min(base, estimated))
  }

  return (
    <svg
      viewBox={`0 0 ${Math.max(1, layout.width)} ${Math.max(1, layout.height)}`}
      preserveAspectRatio="xMidYMid meet"
      className={className}
      style={{ width: "100%", height: "100%", display: "block", ...style }}
      role="img"
      aria-label={`Voie métabolique : ${pathway.title}`}
    >
      {/* Arêtes : étapes puis liens régulateurs / transports */}
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        {model.steps.map((edge, index) => {
          const step = edge.stepId ? model.stepById.get(edge.stepId) : undefined
          if (!step || edge.points.length < 2) return null
          const local = edgeLocal(index)
          if (local <= 0) return null
          const isFocused = focusedActive && focus?.has(step.id)
          const dimmed = focusedActive && !isFocused
          const color = isFocused ? "#0f766e" : "#475569"
          const width = isFocused ? 3.4 : 2.2
          const tip = edge.points[edge.points.length - 1]!
          const prev = edge.points[edge.points.length - 2]!
          const first = edge.points[0]!
          return (
            <g key={edge.id} opacity={dimmed ? 0.28 : 1}>
              <path
                d={pointsToPath(edge.points)}
                stroke={color}
                strokeWidth={width}
                pathLength={1}
                strokeDasharray={step.reversible ? undefined : 1}
                strokeDashoffset={step.reversible ? undefined : 1 - local}
                opacity={step.reversible ? local : 1}
              />
              <path
                d={arrowPath(tip, prev, 9)}
                fill={color}
                opacity={clamp01Local((local - 0.72) / 0.28)}
              />
              {step.reversible ? (
                <path
                  d={arrowPath(first, edge.points[1]!, 9)}
                  fill={color}
                  opacity={clamp01Local((local - 0.72) / 0.28)}
                />
              ) : null}
              {(edge.labels ?? []).map((label, labelIndex) => (
                <text
                  key={`${edge.id}-l${labelIndex}`}
                  x={label.x}
                  y={label.y}
                  textAnchor="middle"
                  fontSize={12}
                  fontWeight={isFocused ? 700 : 600}
                  fill={isFocused ? "#0f766e" : "#334155"}
                  stroke="#ffffff"
                  strokeWidth={4}
                  paintOrder="stroke"
                  strokeLinejoin="round"
                  opacity={clamp01Local((local - 0.55) / 0.45)}
                  style={{ fontFamily: "ui-sans-serif, system-ui, sans-serif" }}
                >
                  {label.text}
                </text>
              ))}
            </g>
          )
        })}

        {model.links.map((edge, linkIndex) => {
          const index = model.steps.length + linkIndex
          const link = edge.linkId ? model.linkById.get(edge.linkId) : undefined
          if (!link || edge.points.length < 2) return null
          const local = edgeLocal(index)
          if (local <= 0) return null
          const color = LINK_COLORS[link.kind] ?? LINK_COLORS.connection!
          const tip = edge.points[edge.points.length - 1]!
          const prev = edge.points[edge.points.length - 2]!
          return (
            <g key={edge.id} opacity={focusedActive ? 0.45 : 1}>
              <path
                d={pointsToPath(edge.points)}
                stroke={color}
                strokeWidth={2}
                strokeDasharray={link.kind === "transport" ? "7 5" : 1}
                pathLength={link.kind === "transport" ? undefined : 1}
                strokeDashoffset={link.kind === "transport" ? undefined : 1 - local}
                opacity={link.kind === "transport" ? local : 1}
              />
              {link.kind === "inhibition" ? (
                <path d={barPath(tip, prev, 12)} stroke={color} strokeWidth={2.6} opacity={clamp01Local((local - 0.72) / 0.28)} />
              ) : link.kind === "connection" ? (
                <circle cx={tip.x} cy={tip.y} r={3.4} fill={color} opacity={clamp01Local((local - 0.72) / 0.28)} />
              ) : (
                <path d={arrowPath(tip, prev, 9)} fill={color} opacity={clamp01Local((local - 0.72) / 0.28)} />
              )}
              {(edge.labels ?? []).map((label, labelIndex) => (
                <text
                  key={`${edge.id}-l${labelIndex}`}
                  x={label.x}
                  y={label.y}
                  textAnchor="middle"
                  fontSize={11.5}
                  fontWeight={600}
                  fill={color}
                  stroke="#ffffff"
                  strokeWidth={4}
                  paintOrder="stroke"
                  strokeLinejoin="round"
                  opacity={clamp01Local((local - 0.55) / 0.45)}
                  style={{ fontFamily: "ui-sans-serif, system-ui, sans-serif" }}
                >
                  {label.text}
                </text>
              ))}
            </g>
          )
        })}
      </g>

      {/* Nœuds */}
      <g>
        {layout.nodes.map((layoutNode) => {
          const node = model.nodeById.get(layoutNode.id)
          if (!node) return null
          const opacity = nodeOpacity(layoutNode.id)
          if (opacity <= 0) return null
          const palette = NODE_STYLES[node.kind] ?? NODE_STYLES.metabolite
          const cx = layoutNode.x + layoutNode.width / 2
          const cy = layoutNode.y + layoutNode.height / 2
          const fontSize = nodeLabel(node, layoutNode.width)
          return (
            <g key={layoutNode.id} opacity={opacity}>
              <title>{node.detail ? `${node.label} — ${node.detail}` : node.label}</title>
              <rect
                x={layoutNode.x}
                y={layoutNode.y}
                width={layoutNode.width}
                height={layoutNode.height}
                rx={node.kind === "complex" ? 14 : 11}
                ry={node.kind === "complex" ? 14 : 11}
                fill={palette.fill}
                stroke={palette.stroke}
                strokeWidth={palette.strokeWidth}
                strokeDasharray={palette.dash}
              />
              <text
                x={cx}
                y={cy + 0.5}
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={fontSize}
                fontWeight={node.kind === "enzyme" || node.kind === "complex" ? 700 : 600}
                fill={palette.text}
                style={{ fontFamily: "ui-sans-serif, system-ui, sans-serif" }}
              >
                {node.label}
              </text>
            </g>
          )
        })}
      </g>
    </svg>
  )
}

/** Carte de repli quand l'asset de voie n'est pas disponible (archives sans layout). */
export function PathwayFallbackCard({ pathwayId, title }: { pathwayId: PathwayId; title?: string }) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-slate-300 bg-slate-50/80 px-4 text-center">
      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Voie métabolique</span>
      <span className="text-base font-bold text-slate-800">{title || PATHWAY_LABELS[pathwayId]}</span>
      <span className="text-[11px] text-slate-500">Schéma disponible pendant la réponse LIVE.</span>
    </div>
  )
}
