import {
  BOARD_HEIGHT,
  BOARD_WIDTH,
  type ArrowPoint,
  type Box,
  type DraftBoardCommand,
  type Language,
} from "./contracts"
import { resolveBoardStyle } from "./timeline"

/**
 * Planificateur de disposition du tableau (repère canonique 1600 × 900).
 *
 * Le LLM propose des coordonnées ; ce module déterministe les borne, évite les
 * chevauchements des objets présents simultanément, accroche les flèches aux
 * boîtes réellement dessinées et efface les objets concernés par un ERASE.
 * Aucun hasard : deux compilations du même script donnent le même plan.
 */

export const LAYOUT_MARGIN = 44
export const LAYOUT_GAP = 12

export interface PlannedPlacement {
  position: { x: number; y: number; w: number; h: number }
  /** Boîte peinte (null pour ARROW, CIRCLE, HIGHLIGHT, ERASE). */
  box: Box | null
  /** Points résolus pour une flèche. */
  arrow?: { from: ArrowPoint; to: ArrowPoint }
  moved: boolean
}

export interface LayoutPlan {
  placements: Map<string, PlannedPlacement>
  warnings: string[]
}

const SOLID_TYPES = new Set([
  "TEXT",
  "TITLE",
  "FORMULA",
  "REACTION",
  "MOLECULE",
  "PATHWAY",
  "IMAGE",
  "ANNOTATION",
])

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

/** Estime la largeur/hauteur d'un objet texte ou Scientifique. */
export function estimateCommandSize(
  command: DraftBoardCommand,
  language: Language,
): { maxWidth: number; prefWidth: number; w: number; h: number } {
  const style = resolveBoardStyle(command.style, command.type, language)
  const rtl = language === "ar"
  const charFactor = rtl ? 0.52 : 0.5

  if (command.type === "TITLE") {
    const maxWidth = 1400
    const text = command.content
    const prefWidth = Math.ceil(text.length * style.fontSize * charFactor * 1.02) + 36
    const w = clamp(command.position.w ?? prefWidth, 200, maxWidth)
    const charsPerLine = Math.max(8, Math.floor((w - 28) / (style.fontSize * charFactor)))
    const lines = Math.max(1, Math.ceil(text.length / charsPerLine))
    const h = command.position.h ?? Math.ceil(lines * style.fontSize * 1.18 + 22)
    return { maxWidth, prefWidth, w, h }
  }

  if (command.type === "TEXT" || command.type === "ANNOTATION") {
    const maxWidth = command.type === "TEXT" ? 680 : 380
    const text = command.type === "TEXT" ? command.content : command.content.text
    const prefWidth = Math.ceil(Math.max(...text.split("\n").map((line) => line.length), 1) * style.fontSize * charFactor) + 28
    const w = clamp(command.position.w ?? prefWidth, command.type === "ANNOTATION" ? 140 : 180, maxWidth)
    const charsPerLine = Math.max(6, Math.floor((w - 24) / (style.fontSize * charFactor)))
    const lines = text
      .split("\n")
      .reduce((total, line) => total + Math.max(1, Math.ceil(line.length / charsPerLine)), 0)
    const h = command.position.h ?? Math.ceil(lines * style.fontSize * 1.38 + 16)
    return { maxWidth, prefWidth, w, h }
  }

  if (command.type === "FORMULA" || command.type === "REACTION") {
    const maxWidth = 1360
    const approxChar = style.fontSize * (command.type === "REACTION" ? 0.62 : 0.54)
    const prefWidth = Math.ceil(command.content.length * approxChar) + 44
    const w = clamp(command.position.w ?? prefWidth, 180, maxWidth)
    const h = command.position.h ?? Math.ceil(style.fontSize * 1.75 + 22)
    return { maxWidth, prefWidth, w, h }
  }

  if (command.type === "MOLECULE") {
    const w = clamp(command.position.w ?? 360, 200, 620)
    const h = clamp(command.position.h ?? 250, 160, 460)
    return { maxWidth: 620, prefWidth: 360, w, h }
  }

  if (command.type === "PATHWAY") {
    const w = clamp(command.position.w ?? 720, 420, 980)
    const h = clamp(command.position.h ?? 430, 280, 680)
    return { maxWidth: 980, prefWidth: 720, w, h }
  }

  if (command.type === "IMAGE") {
    const w = clamp(command.position.w ?? 380, 120, 900)
    const h = clamp(command.position.h ?? 260, 90, 700)
    return { maxWidth: 900, prefWidth: 380, w, h }
  }

  return { maxWidth: 300, prefWidth: 300, w: 300, h: 200 }
}

function boxesOverlap(a: Box, b: Box, gap = LAYOUT_GAP): boolean {
  return !(
    a.x + a.w + gap <= b.x ||
    b.x + b.w + gap <= a.x ||
    a.y + a.h + gap <= b.y ||
    b.y + b.h + gap <= a.y
  )
}

function isInsideBounds(box: Box): boolean {
  return (
    box.x >= LAYOUT_MARGIN &&
    box.y >= LAYOUT_MARGIN &&
    box.x + box.w <= BOARD_WIDTH - LAYOUT_MARGIN &&
    box.y + box.h <= BOARD_HEIGHT - LAYOUT_MARGIN
  )
}

function fits(box: Box, occupied: Box[]): boolean {
  if (!isInsideBounds(box)) return false
  return !occupied.some((other) => boxesOverlap(box, other))
}

/** Recherche en spirale déterministe d'une position libre autour de la requête. */
function findFreeSpot(requested: Box, occupied: Box[]): Box | null {
  if (fits(requested, occupied)) return requested
  const step = 40
  const maxRadius = 880
  for (let radius = step; radius <= maxRadius; radius += step) {
    const steps = Math.max(1, Math.round(radius / step))
    for (let i = -steps; i <= steps; i += 1) {
      const j = steps - Math.abs(i)
      const offsets: Array<[number, number]> = j === 0 ? [[i, 0]] : [[i, j], [i, -j]]
      for (const [dx, dy] of offsets) {
        const candidate: Box = {
          ...requested,
          x: requested.x + dx * step,
          y: requested.y + dy * step,
        }
        if (!isInsideBounds(candidate)) continue
        if (!occupied.some((other) => boxesOverlap(candidate, other))) return candidate
      }
    }
  }
  // Dernier recours : balayage complet de la grille (occupation dense).
  for (let y = LAYOUT_MARGIN; y + requested.h <= BOARD_HEIGHT - LAYOUT_MARGIN; y += step) {
    for (let x = LAYOUT_MARGIN; x + requested.w <= BOARD_WIDTH - LAYOUT_MARGIN; x += step) {
      const candidate: Box = { ...requested, x, y }
      if (!occupied.some((other) => boxesOverlap(candidate, other))) return candidate
    }
  }
  return null
}

function clampToBoard(box: Box): Box {
  const w = Math.min(box.w, BOARD_WIDTH - LAYOUT_MARGIN * 2)
  const h = Math.min(box.h, BOARD_HEIGHT - LAYOUT_MARGIN * 2)
  return {
    w,
    h,
    x: clamp(box.x, LAYOUT_MARGIN, BOARD_WIDTH - LAYOUT_MARGIN - w),
    y: clamp(box.y, LAYOUT_MARGIN, BOARD_HEIGHT - LAYOUT_MARGIN - h),
  }
}

function pointInside(box: Box, point: ArrowPoint, padding: number): boolean {
  return (
    point.x >= box.x - padding &&
    point.x <= box.x + box.w + padding &&
    point.y >= box.y - padding &&
    point.y <= box.y + box.h + padding
  )
}

/** Projette un point sur le bord de la boîte, le long du rayon centre → point. */
function projectToBoxEdge(box: Box, point: ArrowPoint): ArrowPoint {
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  let dx = point.x - cx
  let dy = point.y - cy
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) return { x: cx, y: box.y }
  // Normalise pour intersecter le rectangle.
  const scaleX = dx !== 0 ? box.w / 2 / Math.abs(dx) : Number.POSITIVE_INFINITY
  const scaleY = dy !== 0 ? box.h / 2 / Math.abs(dy) : Number.POSITIVE_INFINITY
  const scale = Math.min(scaleX, scaleY)
  dx *= scale
  dy *= scale
  const x = clamp(cx + dx, box.x, box.x + box.w)
  const y = clamp(cy + dy, box.y, box.y + box.h)
  return { x: Math.round(x), y: Math.round(y) }
}

interface TrackedBox {
  commandId: string
  oldBox: Box
  finalBox: Box
  layer: DraftBoardCommand["layer"]
}

function snapArrowEndpoint(
  commandId: string,
  point: ArrowPoint,
  tracked: TrackedBox[],
  padding = 34,
): ArrowPoint | null {
  let best: { entry: TrackedBox; distance: number } | null = null
  for (const entry of tracked) {
    if (entry.commandId === commandId) continue
    if (!pointInside(entry.oldBox, point, padding)) continue
    const cx = entry.oldBox.x + entry.oldBox.w / 2
    const cy = entry.oldBox.y + entry.oldBox.h / 2
    const distance = Math.hypot(point.x - cx, point.y - cy)
    if (!best || distance < best.distance) best = { entry, distance }
  }
  if (!best) return null
  return projectToBoxEdge(best.entry.finalBox, point)
}

function targetTracked(tracked: TrackedBox[], commandId: string): TrackedBox | null {
  for (let i = tracked.length - 1; i >= 0; i -= 1) {
    if (tracked[i].commandId === commandId) return tracked[i]
  }
  return null
}

/**
 * Planifie toutes les commandes. Les commandes doivent être fournies dans leur
 * ordre temporel (ordre de la timeline).
 */
export interface LayoutSeedTracked {
  commandId: string
  box: Box
  layer: "lesson" | "live"
}

export interface LayoutOptions {
  /** Boîtes déjà occupées (ex. tableau du cours avant une réponse LIVE). */
  seedTracked?: LayoutSeedTracked[]
}

export function planBoardLayout(
  commands: DraftBoardCommand[],
  language: Language,
  options: LayoutOptions = {},
): LayoutPlan {
  const placements = new Map<string, PlannedPlacement>()
  const warnings: string[] = []
  const occupied: Box[] = []
  const tracked: TrackedBox[] = []
  const seen = new Set<string>()
  for (const seed of options.seedTracked ?? []) {
    const box = { ...seed.box }
    occupied.push(box)
    tracked.push({ commandId: seed.commandId, oldBox: box, finalBox: box, layer: seed.layer })
  }

  for (const command of commands) {
    if (seen.has(command.id)) {
      warnings.push(`Identifiant de commande dupliqué ignoré : ${command.id}`)
      continue
    }
    seen.add(command.id)

    // --- Commandes sans boîte propre -------------------------------------
    if (command.type === "ERASE") {
      const content = command.content
      const keep: Box[] = []
      const remainingTracked: TrackedBox[] = []
      for (const entry of tracked) {
        const target = targetTracked(tracked, entry.commandId)
        if (!target) continue
        const erased =
          Boolean(content.targetCommandIds?.includes(entry.commandId)) ||
          (!content.targetCommandIds?.length &&
            Boolean(content.scope) &&
            (content.scope === "all" || content.scope === entry.layer))
        if (!erased) {
          keep.push(entry.finalBox)
          remainingTracked.push(entry)
        }
      }
      occupied.length = 0
      occupied.push(...keep)
      tracked.length = 0
      tracked.push(...remainingTracked)
      placements.set(command.id, {
        position: { x: 0, y: 0, w: 0, h: 0 },
        box: null,
        moved: false,
      })
      continue
    }

    if (command.type === "CIRCLE" || command.type === "HIGHLIGHT") {
      const target = targetTracked(tracked, command.content.targetCommandId)
      if (!target) {
        warnings.push(`Cible introuvable pour ${command.type} ${command.id}`)
        placements.set(command.id, {
          position: { x: 0, y: 0, w: 0, h: 0 },
          box: null,
          moved: false,
        })
      } else {
        placements.set(command.id, {
          position: { ...target.finalBox },
          box: null,
          moved: false,
        })
      }
      continue
    }

    if (command.type === "ARROW") {
      let from = { ...command.content.from }
      let to = { ...command.content.to }
      const snappedFrom = snapArrowEndpoint(command.id, from, tracked)
      if (snappedFrom) from = snappedFrom
      const snappedTo = snapArrowEndpoint(command.id, to, tracked)
      if (snappedTo) to = snappedTo
      from = {
        x: clamp(from.x, 0, BOARD_WIDTH),
        y: clamp(from.y, 0, BOARD_HEIGHT),
      }
      to = {
        x: clamp(to.x, 0, BOARD_WIDTH),
        y: clamp(to.y, 0, BOARD_HEIGHT),
      }
      const x = Math.min(from.x, to.x)
      const y = Math.min(from.y, to.y)
      placements.set(command.id, {
        position: {
          x,
          y,
          w: Math.max(20, Math.abs(to.x - from.x)),
          h: Math.max(20, Math.abs(to.y - from.y)),
        },
        box: null,
        arrow: { from, to },
        moved: false,
      })
      continue
    }

    // --- Objets solides ---------------------------------------------------
    const size = estimateCommandSize(command, language)
    let requested: Box = {
      x: command.position.x,
      y: command.position.y,
      w: command.position.w ?? size.w,
      h: command.position.h ?? size.h,
    }

    // Une annotation attachée se place autour de sa cible.
    if (command.type === "ANNOTATION" && command.content.targetCommandId && command.content.placement !== "free") {
      const target = targetTracked(tracked, command.content.targetCommandId)
      if (target) {
        const placement = command.content.placement ?? "below"
        const t = target.finalBox
        if (placement === "above") requested = { ...requested, x: t.x, y: t.y - requested.h - 14 }
        else if (placement === "left") requested = { ...requested, x: t.x - requested.w - 18, y: t.y + 8 }
        else if (placement === "right") requested = { ...requested, x: t.x + t.w + 18, y: t.y + 8 }
        else requested = { ...requested, x: t.x, y: t.y + t.h + 14 }
      }
    }

    requested = clampToBoard(requested)
    const resolved = findFreeSpot(requested, occupied)
    if (!resolved) {
      warnings.push(`Aucune position libre pour ${command.id} (${command.type}) : chevauchement possible.`)
    }
    const finalBox = resolved ?? requested
    const moved =
      finalBox.x !== requested.x || finalBox.y !== requested.y || finalBox.w !== requested.w || finalBox.h !== requested.h

    occupied.push(finalBox)
    if (SOLID_TYPES.has(command.type)) {
      tracked.push({
        commandId: command.id,
        oldBox: {
          x: command.position.x,
          y: command.position.y,
          w: command.position.w ?? size.w,
          h: command.position.h ?? size.h,
        },
        finalBox,
        layer: command.layer ?? "lesson",
      })
    }
    placements.set(command.id, {
      position: { ...finalBox },
      box: { ...finalBox },
      moved,
    })
  }

  return { placements, warnings }
}

/** Vérifie a posteriori qu'aucun objet visible simultanément ne se chevauche. */
export function findOverlaps(
  commands: Array<{ id: string; triggerAtMs: number; box: Box | null; type: string; layer: string }>,
): Array<[string, string]> {
  const overlaps: Array<[string, string]> = []
  const visible = commands
    .filter((command) => command.box && !["ARROW", "CIRCLE", "HIGHLIGHT", "ERASE"].includes(command.type))
    .sort((a, b) => a.triggerAtMs - b.triggerAtMs)
  for (let i = 0; i < visible.length; i += 1) {
    for (let j = i + 1; j < visible.length; j += 1) {
      const a = visible[i]
      const b = visible[j]
      // Une couche LIVE peut recouvrir le cours : ce n'est pas un défaut de plan.
      if (a.layer !== b.layer) continue
      if (boxesOverlap(a.box!, b.box!, 4)) overlaps.push([a.id, b.id])
    }
  }
  return overlaps
}
