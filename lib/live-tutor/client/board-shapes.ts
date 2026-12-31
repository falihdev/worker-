import type { RoughAnnotationType } from "rough-notation/lib/model"

import type { ArrowContent, Box, HighlightContent, ResolvedBoardStyle } from "../contracts"
import {
  drawableToPaths,
  pointAlongPolyline,
  roughCurve,
  roughEllipse,
  roughLine,
  roughLinearPath,
  roughRectangle,
  type PathInfo,
} from "./rough"

/**
 * Géométrie pure (repère logique 1600 × 900) des formes roughjs du tableau :
 * flèches, cercles d'emphase et aperçu de surlignage pendant le tracé.
 * Les tracés sont déterministes (graine dérivée de l'identifiant de commande).
 */

export interface ShapeStyle {
  color: string
  strokeWidth: number
  roughness: number
  seed: number
}

export interface ArrowGeometry {
  main: PathInfo[]
  head: PathInfo[]
  labelPoint: { x: number; y: number }
  degenerate: boolean
}

interface Point {
  x: number
  y: number
}

export function buildArrowGeometry(content: ArrowContent, style: ShapeStyle): ArrowGeometry {
  const from: Point = { x: content.from.x, y: content.from.y }
  const to: Point = { x: content.to.x, y: content.to.y }
  const dx = to.x - from.x
  const dy = to.y - from.y
  const distance = Math.hypot(dx, dy)
  if (distance < 2) {
    return { main: [], head: [], labelPoint: from, degenerate: true }
  }

  const options = {
    seed: style.seed,
    roughness: style.roughness,
    stroke: style.color,
    strokeWidth: style.strokeWidth,
  }

  const curve = content.curve ?? "straight"
  let labelPoint: Point = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }
  let endDir: Point = { x: dx, y: dy }
  let drawable

  if (curve === "curved") {
    const ux = dx / distance
    const uy = dy / distance
    const bend = Math.min(160, distance * 0.18)
    const sign = style.seed % 2 === 0 ? 1 : -1
    const ctrl: Point = {
      x: (from.x + to.x) / 2 - uy * bend * sign,
      y: (from.y + to.y) / 2 + ux * bend * sign,
    }
    drawable = roughCurve(
      [
        [from.x, from.y],
        [ctrl.x, ctrl.y],
        [to.x, to.y],
      ],
      options,
    )
    endDir = { x: to.x - ctrl.x, y: to.y - ctrl.y }
    labelPoint = {
      x: 0.25 * from.x + 0.5 * ctrl.x + 0.25 * to.x,
      y: 0.25 * from.y + 0.5 * ctrl.y + 0.25 * to.y,
    }
  } else if (curve === "elbow") {
    let points: Point[]
    if (Math.abs(dx) >= Math.abs(dy)) {
      const midX = (from.x + to.x) / 2
      points = [from, { x: midX, y: from.y }, { x: midX, y: to.y }, to]
    } else {
      const midY = (from.y + to.y) / 2
      points = [from, { x: from.x, y: midY }, { x: to.x, y: midY }, to]
    }
    drawable = roughLinearPath(
      points.map((point) => [point.x, point.y] as [number, number]),
      options,
    )
    const last = points[points.length - 1]!
    const prev = points[points.length - 2]!
    endDir = { x: last.x - prev.x, y: last.y - prev.y }
    labelPoint = pointAlongPolyline(points, 0.5)
  } else {
    drawable = roughLine(from.x, from.y, to.x, to.y, options)
  }

  const endLength = Math.hypot(endDir.x, endDir.y)
  let head: PathInfo[] = []
  if (endLength > 0.5) {
    const ux = endDir.x / endLength
    const uy = endDir.y / endLength
    const px = -uy
    const py = ux
    const size = Math.min(26, Math.max(13, style.strokeWidth * 4.4))
    const baseX = to.x - ux * size
    const baseY = to.y - uy * size
    const wingA: [number, number] = [baseX + px * size * 0.52, baseY + py * size * 0.52]
    const wingB: [number, number] = [baseX - px * size * 0.52, baseY - py * size * 0.52]
    const headDrawable = roughLinearPath([wingA, [to.x, to.y], wingB], {
      ...options,
      seed: style.seed + 17,
    })
    head = drawableToPaths(headDrawable)
  }

  return { main: drawableToPaths(drawable), head, labelPoint, degenerate: false }
}

export function buildCircleGeometry(box: Box, padding: number, style: ShapeStyle): PathInfo[] {
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  const width = Math.max(24, box.w + padding * 2)
  const height = Math.max(24, box.h + padding * 2)
  const drawable = roughEllipse(cx, cy, width, height, {
    seed: style.seed,
    roughness: style.roughness,
    stroke: style.color,
    strokeWidth: style.strokeWidth,
  })
  return drawableToPaths(drawable)
}

export type HighlightKind = NonNullable<HighlightContent["style"]>

export interface HighlightPreview {
  paths: PathInfo[]
  opacity: number
}

/** Aperçu roughjs d'un surlignage pendant sa phase de tracé (avant rough-notation). */
export function buildHighlightPreview(
  box: Box,
  kind: HighlightKind,
  color: string,
  style: { seed: number; roughness: number; strokeWidth: number },
): HighlightPreview {
  const options = {
    seed: style.seed,
    roughness: Math.min(0.9, style.roughness),
    stroke: color,
  }
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  switch (kind) {
    case "underline":
      return {
        paths: drawableToPaths(
          roughLine(box.x + 2, box.y + box.h + 2, box.x + box.w - 2, box.y + box.h + 2, {
            ...options,
            strokeWidth: Math.max(3, style.strokeWidth * 0.9),
          }),
        ),
        opacity: 1,
      }
    case "strike":
      return {
        paths: drawableToPaths(
          roughLine(box.x + 2, cy, box.x + box.w - 2, cy, {
            ...options,
            strokeWidth: Math.max(3, style.strokeWidth * 0.8),
          }),
        ),
        opacity: 1,
      }
    case "box":
      return {
        paths: drawableToPaths(
          roughRectangle(box.x - 4, box.y - 4, box.w + 8, box.h + 8, {
            ...options,
            strokeWidth: Math.max(2.5, style.strokeWidth * 0.8),
          }),
        ),
        opacity: 1,
      }
    case "circle":
      return {
        paths: drawableToPaths(
          roughEllipse(cx, cy, box.w + 14, box.h + 14, {
            ...options,
            strokeWidth: Math.max(2.5, style.strokeWidth * 0.8),
          }),
        ),
        opacity: 1,
      }
    case "marker":
    default: {
      const thickness = Math.max(10, Math.min(box.h * 0.62, 46))
      return {
        paths: drawableToPaths(
          roughLine(box.x + 2, cy, box.x + box.w - 2, cy, {
            ...options,
            roughness: 0.7,
            strokeWidth: thickness,
          }),
        ),
        opacity: 0.75,
      }
    }
  }
}

/** Type rough-notation correspondant au style de surlignage. */
export function highlightAnnotationType(kind: HighlightKind): RoughAnnotationType {
  switch (kind) {
    case "underline":
      return "underline"
    case "box":
      return "box"
    case "circle":
      return "circle"
    case "strike":
      return "strike-through"
    case "marker":
    default:
      return "highlight"
  }
}

export const DEFAULT_MARKER_COLOR = "#fde047"

/** Couleur du surlignage : explicite, sinon marqueur jaune ou accent du style. */
export function highlightColor(content: HighlightContent, style: ResolvedBoardStyle): string {
  if (content.color) return content.color
  const kind = content.style ?? "marker"
  if (kind === "marker") return DEFAULT_MARKER_COLOR
  return style.accent ?? style.color
}
