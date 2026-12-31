import type {
  CompiledBoardCommand,
  CompiledLecture,
  Language,
} from "./contracts"
import {
  buildLectureIndex,
  deriveTimelineState,
  nextSeekPoint,
  previousSeekPoint,
  seekPoints,
  sortCompiledCommands,
  type InterruptionContext,
  type LectureIndex,
  type TimelineState,
} from "./timeline"
import { buildInterruptionContext } from "./timeline"

/**
 * LectureSynchronizationEngine
 *
 * Machine à états pure de la lecture d'un cours compilé. Elle ne connaît ni le
 * DOM ni Web Audio : une horloge (`now`) lui est injectée. Dans le navigateur,
 * l'horloge maîtresse est le temps audio (voir `audio-clock.ts`) : chaque frame
 * appelle `syncPosition(positionAudioMs)` pour recaler le playhead sur l'audio
 * réellement joué. En test, une horloge virtuelle suffit.
 *
 * Invariants :
 * - pause, reprise et seek ne modifient jamais l'état du tableau autrement que
 *   par le playhead : le tableau est toujours `deriveTimelineState(playhead)` ;
 * - une interruption LIVE capture un snapshot immuable et suspend le cours ;
 * - la reprise restaure exactement le playhead et le statut d'avant ;
 * - la couche LIVE est séparée (couche « live »), optionnellement archivée.
 */

export type SyncStatus = "idle" | "playing" | "paused" | "interrupted" | "ended"

export interface InterruptionSnapshot {
  playheadMs: number
  chunkId: string | null
  sceneId: string | null
  chapterId: string | null
  beatId: string | null
  /** Décalage dans le chunk audio actif (ms). */
  audioOffsetMs: number
  previousStatus: Exclude<SyncStatus, "interrupted">
  wasPlaying: boolean
  rate: number
  runningCommands: Array<{ id: string; progress: number }>
  visibleCommandIds: string[]
  capturedAt: string
}

export interface LiveLayerCommand {
  command: CompiledBoardCommand
  layer: "live"
}

export interface BoardItem {
  id: string
  type: CompiledBoardCommand["type"]
  command: CompiledBoardCommand
  layer: "lesson" | "live"
  phase: "drawing" | "done"
  progress: number
}

export interface LectureSyncOptions {
  /** Horloge en millisecondes (Date.now par défaut, horloge virtuelle en test). */
  now?: () => number
  initialPlayheadMs?: number
  initialRate?: number
}

export const MIN_RATE = 0.5
export const MAX_RATE = 2.5

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

export class LectureSynchronizationEngine {
  readonly lecture: CompiledLecture
  readonly index: LectureIndex
  readonly lessonCommands: CompiledBoardCommand[]
  readonly language: Language

  private readonly now: () => number
  private status: SyncStatus = "idle"
  private playheadMs = 0
  private anchorClockMs = 0
  private anchorPlayheadMs = 0
  private rate = 1
  private snapshot: InterruptionSnapshot | null = null

  /** Annotations LIVE archivées (toujours visibles, couche live). */
  private archivedLive: CompiledBoardCommand[] = []
  /** Commandes LIVE de la session en cours (horloge propre). */
  private activeLive: CompiledBoardCommand[] = []
  private livePlayheadMs = 0
  private liveActive = false

  constructor(lecture: CompiledLecture, options: LectureSyncOptions = {}) {
    this.lecture = lecture
    this.index = buildLectureIndex(lecture)
    this.lessonCommands = sortCompiledCommands(lecture.commands)
    this.language = lecture.language
    this.now = options.now ?? (() => Date.now())
    this.rate = clamp(options.initialRate ?? 1, MIN_RATE, MAX_RATE)
    this.playheadMs = clamp(options.initialPlayheadMs ?? 0, 0, this.index.durationMs)
    this.anchorClockMs = this.now()
    this.anchorPlayheadMs = this.playheadMs
  }

  // -------------------------------------------------------------------------
  // Lecture
  // -------------------------------------------------------------------------

  getStatus(): SyncStatus {
    // Matérialise la fin de lecture si l'horloge a dépassé la durée.
    if (this.status === "playing") this.getPlayheadMs()
    return this.status
  }

  getRate(): number {
    return this.rate
  }

  getDurationMs(): number {
    return this.index.durationMs
  }

  getPlayheadMs(): number {
    if (this.status !== "playing") return this.playheadMs
    const elapsed = Math.max(0, this.now() - this.anchorClockMs) * this.rate
    const candidate = this.anchorPlayheadMs + elapsed
    if (candidate >= this.index.durationMs) {
      this.playheadMs = this.index.durationMs
      this.anchorPlayheadMs = this.playheadMs
      this.anchorClockMs = this.now()
      this.status = "ended"
      return this.playheadMs
    }
    return candidate
  }

  /** Reçoit la position mesurée par l'horloge audio maîtresse. */
  syncPosition(measuredMs: number): void {
    if (this.status !== "playing") return
    const position = clamp(measuredMs, 0, this.index.durationMs)
    this.anchorPlayheadMs = position
    this.anchorClockMs = this.now()
    if (position >= this.index.durationMs) {
      this.playheadMs = this.index.durationMs
      this.status = "ended"
    }
  }

  play(): boolean {
    if (this.status === "interrupted") return false
    if (this.status === "playing") return true
    if (this.playheadMs >= this.index.durationMs) {
      this.playheadMs = 0
    }
    this.anchorPlayheadMs = this.playheadMs
    this.anchorClockMs = this.now()
    this.status = "playing"
    return true
  }

  pause(): boolean {
    if (this.status !== "playing") return this.status === "paused" || this.status === "idle"
    const position = this.getPlayheadMs()
    this.playheadMs = position
    if (this.status === "playing") this.status = "paused"
    return true
  }

  toggle(): boolean {
    const status = this.getStatus()
    if (status === "playing") return this.pause()
    return this.play()
  }

  seek(targetMs: number): boolean {
    if (this.status === "interrupted") return false
    const target = clamp(targetMs, 0, this.index.durationMs)
    this.playheadMs = target
    this.anchorPlayheadMs = target
    this.anchorClockMs = this.now()
    if (target >= this.index.durationMs) {
      this.status = "ended"
    } else if (this.status === "ended") {
      this.status = "paused"
    } else if (this.status === "idle") {
      this.status = target > 0 ? "paused" : "idle"
    }
    return true
  }

  /** Avance/recule de `deltaMs` (négatif = retour). */
  stepBy(deltaMs: number): boolean {
    if (this.status === "interrupted") return false
    return this.seek(this.getPlayheadMs() + deltaMs)
  }

  setRate(rate: number): number {
    if (this.status === "playing") {
      this.anchorPlayheadMs = this.getPlayheadMs()
      this.anchorClockMs = this.now()
      this.playheadMs = this.anchorPlayheadMs
    }
    this.rate = clamp(rate, MIN_RATE, MAX_RATE)
    return this.rate
  }

  nextScene(): boolean {
    if (this.status === "interrupted") return false
    const points = seekPoints(this.lecture)
    const target = nextSeekPoint(points, this.getPlayheadMs())
    if (target === null) return false
    return this.seek(target)
  }

  previousScene(): boolean {
    if (this.status === "interrupted") return false
    const points = seekPoints(this.lecture)
    const target = previousSeekPoint(points, this.getPlayheadMs())
    return this.seek(target ?? 0)
  }

  // -------------------------------------------------------------------------
  // État du tableau
  // -------------------------------------------------------------------------

  deriveAt(playheadMs: number): TimelineState {
    return deriveTimelineState(this.lessonCommands, this.index, playheadMs)
  }

  getTimelineState(): TimelineState {
    return this.deriveAt(this.getPlayheadMs())
  }

  getLiveState(): TimelineState {
    if (!this.activeLive.length) {
      return deriveTimelineState([], { ...this.index, durationMs: Number.MAX_SAFE_INTEGER }, 0)
    }
    return deriveTimelineState(
      this.activeLive,
      { ...this.index, durationMs: Number.MAX_SAFE_INTEGER },
      this.livePlayheadMs,
    )
  }

  /**
   * Couche LIVE complète : commandes archivées (terminées) + commandes de la
   * session LIVE en cours (animées selon `livePlayheadMs`).
   */
  getLiveLayer(): BoardItem[] {
    const items: BoardItem[] = []
    const liveState = this.getLiveState()
    for (const entry of liveState.visibleCommands) {
      items.push({
        id: entry.command.id,
        type: entry.command.type,
        command: entry.command,
        layer: "live",
        phase: entry.phase === "done" ? "done" : "drawing",
        progress: entry.progress,
      })
    }
    for (const command of this.archivedLive) {
      if (command.type === "ERASE") continue
      items.push({
        id: command.id,
        type: command.type,
        command,
        layer: "live",
        phase: "done",
        progress: 1,
      })
    }
    return items
  }

  getLessonLayer(playheadMs: number): BoardItem[] {
    const state = this.deriveAt(playheadMs)
    return state.visibleCommands.map((entry) => ({
      id: entry.command.id,
      type: entry.command.type,
      command: entry.command,
      layer: "lesson" as const,
      phase: entry.phase === "done" ? ("done" as const) : ("drawing" as const),
      progress: entry.progress,
    }))
  }

  /** Toutes les commandes visibles (leçon + LIVE) pour le rendu du tableau. */
  getBoard(playheadOverride?: number): BoardItem[] {
    const playhead = playheadOverride ?? this.getPlayheadMs()
    const lesson = this.getLessonLayer(playhead)
    const live = this.getLiveLayer()
    return [...lesson, ...live]
  }

  // -------------------------------------------------------------------------
  // LIVE : interruption, réponses, reprise exacte
  // -------------------------------------------------------------------------

  isInterrupted(): boolean {
    return this.status === "interrupted"
  }

  isLiveActive(): boolean {
    return this.liveActive
  }

  getLivePlayheadMs(): number {
    return this.livePlayheadMs
  }

  /**
   * Suspend immédiatement le cours et capture le snapshot d'interruption.
   * Idempotent tant que l'interruption n'est pas terminée.
   */
  interrupt(): InterruptionSnapshot {
    if (this.status === "interrupted" && this.snapshot) return this.snapshot
    const current = this.getPlayheadMs()
    // `getPlayheadMs` a pu basculer en « ended ».
    const previousStatus = this.status === "playing" ? "playing" : this.status
    this.playheadMs = current
    const state = this.deriveAt(current)
    const chunk = state.activeChunk
    const snapshot: InterruptionSnapshot = {
      playheadMs: current,
      chunkId: chunk?.id ?? null,
      sceneId: state.activeScene?.id ?? null,
      chapterId: state.activeChapter?.id ?? null,
      beatId: state.currentBeat?.id ?? null,
      audioOffsetMs: chunk ? Math.max(0, current - chunk.startMs) : 0,
      previousStatus: previousStatus === "interrupted" ? "paused" : previousStatus,
      wasPlaying: previousStatus === "playing",
      rate: this.rate,
      runningCommands: state.runningCommands.map((entry) => ({
        id: entry.id,
        progress: entry.progress,
      })),
      visibleCommandIds: state.visibleCommands.map((entry) => entry.id),
      capturedAt: new Date(this.now()).toISOString(),
    }
    this.snapshot = snapshot
    this.status = "interrupted"
    this.liveActive = true
    this.livePlayheadMs = 0
    this.activeLive = []
    return snapshot
  }

  getSnapshot(): InterruptionSnapshot | null {
    return this.snapshot
  }

  /** Ajoute une commande LIVE compilée (horodatages relatifs à la couche LIVE). */
  addLiveCommands(commands: CompiledBoardCommand[]): void {
    if (!this.liveActive) return
    const existing = new Set(this.activeLive.map((command) => command.id))
    for (const command of commands) {
      if (existing.has(command.id)) continue
      this.activeLive.push({ ...command, layer: "live" })
      existing.add(command.id)
    }
    this.activeLive = sortCompiledCommands(this.activeLive)
  }

  /** Avance l'horloge de la couche LIVE (position audio de la réponse en cours). */
  syncLivePosition(ms: number): void {
    if (!this.liveActive) return
    this.livePlayheadMs = Math.max(0, ms)
  }

  /** Construit le contexte pédagogique au playhead gelé. */
  getInterruptionContext(): InterruptionContext {
    const playhead = this.snapshot?.playheadMs ?? this.playheadMs
    const extra = [...this.archivedLive, ...this.activeLive].filter((command) => command.layer === "live")
    return buildInterruptionContext(this.lecture, playhead, extra)
  }

  getInterruptionSnapshot(): InterruptionSnapshot | null {
    return this.snapshot
  }

  /**
   * Termine la séquence LIVE et reprend le cours exactement au playhead
   * capturé. `keepAdditions` archive les annotations LIVE sur le tableau.
   */
  finishLive(options: { keepAdditions: boolean }): InterruptionSnapshot | null {
    if (this.status !== "interrupted") return null
    const snapshot = this.snapshot
    if (options.keepAdditions) {
      const ids = new Set(this.archivedLive.map((command) => command.id))
      for (const command of this.activeLive) {
        if (!ids.has(command.id) && command.type !== "ERASE") this.archivedLive.push(command)
      }
    }
    this.activeLive = []
    this.livePlayheadMs = 0
    this.liveActive = false
    this.snapshot = null
    if (snapshot) {
      this.playheadMs = snapshot.playheadMs
      this.anchorPlayheadMs = snapshot.playheadMs
      this.anchorClockMs = this.now()
      this.rate = snapshot.rate
      if (snapshot.previousStatus === "playing") {
        this.status = snapshot.playheadMs >= this.index.durationMs ? "ended" : "playing"
      } else if (snapshot.previousStatus === "idle" && snapshot.playheadMs === 0) {
        this.status = "idle"
      } else if (snapshot.previousStatus === "ended" || snapshot.playheadMs >= this.index.durationMs) {
        this.status = "ended"
      } else {
        this.status = "paused"
      }
    }
    return snapshot
  }

  /** Annule la séquence LIVE sans archiver les ajouts. */
  cancelLive(): InterruptionSnapshot | null {
    return this.finishLive({ keepAdditions: false })
  }

  /** Restaure des annotations LIVE archivées (session rechargée). */
  restoreArchivedLive(commands: CompiledBoardCommand[]): void {
    const ids = new Set(this.archivedLive.map((command) => command.id))
    for (const command of commands) {
      if (command.type === "ERASE" || ids.has(command.id)) continue
      this.archivedLive.push({ ...command, layer: "live" })
      ids.add(command.id)
    }
  }

  getArchivedLive(): CompiledBoardCommand[] {
    return this.archivedLive.map((command) => ({ ...command }))
  }

  clearArchivedLive(): void {
    this.archivedLive = []
  }

  /** Sérialise l'état minimal à persister dans `live_sessions`. */
  exportSessionState(): {
    playheadMs: number
    status: SyncStatus
    rate: number
    snapshot: InterruptionSnapshot | null
    archivedLive: CompiledBoardCommand[]
  } {
    return {
      playheadMs: this.getPlayheadMs(),
      status: this.getStatus(),
      rate: this.rate,
      snapshot: this.snapshot,
      archivedLive: this.getArchivedLive(),
    }
  }
}
