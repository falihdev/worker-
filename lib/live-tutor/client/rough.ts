import rough from "roughjs"
import type { Drawable, Options, PathInfo } from "roughjs/bin/core"

/**
 * Helpers roughjs : les tracés sont générés dans un repère 1600 × 900 puis
 * révélés par `stroke-dashoffset` selon l'avancement déterministe de la
 * commande (aucune animation locale ne décide de son horodatage).
 *
 * Une graine stable dérivée de l'identifiant de commande garantit que le
 * même objet produit exactement le même tracé à chaque rendu, seek ou reprise.
 */

const generator = rough.generator()

export type { Drawable, Options, PathInfo }

/** Graine 32 bits stable (FNV-1a) à partir d'un identifiant. */
export function stableSeed(id: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % 2_000_000_000 + 1
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

export function roughLine(x1: number, y1: number, x2: number, y2: number, options: Options = {}): Drawable {
  return generator.line(x1, y1, x2, y2, options)
}

export function roughEllipse(cx: number, cy: number, width: number, height: number, options: Options = {}): Drawable {
  return generator.ellipse(cx, cy, width, height, options)
}

export function roughRectangle(x: number, y: number, width: number, height: number, options: Options = {}): Drawable {
  return generator.rectangle(x, y, width, height, options)
}

export function roughCurve(points: Array<[number, number]>, options: Options = {}): Drawable {
  return generator.curve(points, options)
}

export function roughLinearPath(points: Array<[number, number]>, options: Options = {}): Drawable {
  return generator.linearPath(points, options)
}

export function drawableToPaths(drawable: Drawable): PathInfo[] {
  return generator.toPaths(drawable)
}

/** Propriétés SVG pour révéler un tracé de longueur normalisée (pathLength=1). */
export function dashReveal(progress: number): {
  pathLength: number
  strokeDasharray: number
  strokeDashoffset: number
} {
  return {
    pathLength: 1,
    strokeDasharray: 1,
    strokeDashoffset: 1 - clamp01(progress),
  }
}

/** Chemin SVG simple à partir de points absolus (arêtes de voies métaboliques). */
export function polylinePath(points: Array<{ x: number; y: number }>): string {
  if (!points.length) return ""
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"} ${round(point.x)} ${round(point.y)}`)
    .join(" ")
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

/** Longueur approximative d'une polyligne (pour révéler les arêtes proportionnellement). */
export function polylineLength(points: Array<{ x: number; y: number }>): number {
  let length = 0
  for (let i = 1; i < points.length; i += 1) {
    const dx = points[i]!.x - points[i - 1]!.x
    const dy = points[i]!.y - points[i - 1]!.y
    length += Math.hypot(dx, dy)
  }
  return length
}

/** Point situé à une fraction `t` (0..1) de la longueur d'une polyligne. */
export function pointAlongPolyline(
  points: Array<{ x: number; y: number }>,
  t: number,
): { x: number; y: number; angle: number } {
  if (!points.length) return { x: 0, y: 0, angle: 0 }
  if (points.length === 1) return { x: points[0]!.x, y: points[0]!.y, angle: 0 }
  const total = polylineLength(points)
  if (total <= 0.0001) return { x: points[0]!.x, y: points[0]!.y, angle: 0 }
  const target = Math.min(1, Math.max(0, t)) * total
  let walked = 0
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!
    const b = points[i]!
    const segment = Math.hypot(b.x - a.x, b.y - a.y)
    if (walked + segment >= target || i === points.length - 1) {
      const local = segment > 0.0001 ? (target - walked) / segment : 0
      return {
        x: a.x + (b.x - a.x) * local,
        y: a.y + (b.y - a.y) * local,
        angle: Math.atan2(b.y - a.y, b.x - a.x),
      }
    }
    walked += segment
  }
  const last = points[points.length - 1]!
  return { x: last.x, y: last.y, angle: 0 }
}
