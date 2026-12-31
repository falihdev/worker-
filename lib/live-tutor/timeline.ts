import {
  PIPELINE_VERSION,
  type BoardAnimationType,
  type BoardCommandType,
  type BoardStyle,
  type CompiledBeat,
  type CompiledBoardCommand,
  type CompiledChapter,
  type CompiledChunk,
  type CompiledLecture,
  type CompiledScene,
  type DraftBoardCommand,
  type Grounding,
  type Language,
  type ResolvedBoardStyle,
} from "./contracts"

/**
 * Journal déterministe : l'état du tableau est une fonction pure de
 * `(temps de lecture, commandes compilées, chunks)`. Aucune animation locale
 * ne décide de son propre horodatage — c'est ce qui garantit qu'un seek, une
 * pause ou une reprise reconstruisent exactement le même tableau.
 */

export const DEFAULT_PALETTE = {
  ink: "#1f2a44",
  blue: "#1d4ed8",
  teal: "#0f766e",
  red: "#b91c1c",
  amber: "#b45309",
  green: "#15803d",
  violet: "#6d28d9",
  muted: "#64748b",
} as const

const DEFAULT_FONT_BY_LANGUAGE: Record<Language, ResolvedBoardStyle["font"]> = {
  fr: "caveat",
  en: "caveat",
  ar: "amiri",
}

export function resolveBoardStyle(
  style: BoardStyle | undefined,
  type: BoardCommandType,
  language: Language,
): ResolvedBoardStyle {
  const isTitle = type === "TITLE"
  const isAnnotation = type === "ANNOTATION"
  const isFormula = type === "FORMULA" || type === "REACTION"
  const defaultSize = isTitle ? 64 : isAnnotation ? 26 : isFormula ? 40 : 34
  const defaultFont = DEFAULT_FONT_BY_LANGUAGE[language]
  const prefersHandwriting = style?.handwriting ?? !isFormula
  const font = style?.font ?? (prefersHandwriting ? defaultFont : "sans")

  return {
    color:
      style?.color ??
      (type === "TITLE" ? DEFAULT_PALETTE.ink : type === "ANNOTATION" ? DEFAULT_PALETTE.blue : DEFAULT_PALETTE.ink),
    accent: style?.accent ?? DEFAULT_PALETTE.teal,
    fill: style?.fill,
    fontSize: style?.fontSize ?? defaultSize,
    handwriting: style?.handwriting ?? !isFormula,
    font,
    strokeWidth: style?.strokeWidth ?? (isTitle ? 5 : isAnnotation ? 2.5 : 3.5),
    roughness: style?.roughness ?? 1.25,
    align: style?.align ?? "left",
  }
}

export function defaultAnimationFor(type: BoardCommandType): { type: BoardAnimationType; durationMs: number } {
  switch (type) {
    case "TEXT":
    case "TITLE":
    case "ANNOTATION":
      return { type: "write", durationMs: 1600 }
    case "FORMULA":
    case "REACTION":
      return { type: "fade", durationMs: 700 }
    case "MOLECULE":
    case "PATHWAY":
    case "IMAGE":
      return { type: "fade", durationMs: 900 }
    case "ARROW":
    case "CIRCLE":
    case "HIGHLIGHT":
      return { type: "draw", durationMs: 750 }
    case "ERASE":
      return { type: "fade", durationMs: 350 }
  }
}

export const MIN_COMMAND_ANIMATION_MS = 200
export const MAX_WRITING_ANIMATION_MS = 8000

/**
 * Calcule la durée d'animation à partir de l'intervalle de parole mesuré qui
 * suit le déclenchement de la commande (jusqu'au cue suivant ou à la fin du
 * beat). L'écriture manuscrite suit ainsi le rythme réel de la voix, au lieu
 * d'une durée fixe qui finit trop tôt ou trop tard.
 */
export function animationDurationForSpeechSlot(
  slotMs: number,
  type: BoardCommandType,
): number {
  const defaultAnim = defaultAnimationFor(type)
  const boundedSlot = Math.max(0, Math.round(Number.isFinite(slotMs) ? slotMs : 0))
  const isWriting = defaultAnim.type === "write"
  const ideal = isWriting
    ? Math.min(MAX_WRITING_ANIMATION_MS, boundedSlot)
    : Math.min(defaultAnim.durationMs, boundedSlot)
  return Math.max(MIN_COMMAND_ANIMATION_MS, Math.min(ideal, Math.max(MIN_COMMAND_ANIMATION_MS, boundedSlot)))
}

export function groundCommand(
  command: DraftBoardCommand,
  beatSourceRefs: string[],
): DraftBoardCommand {
  if (command.grounding) return command
  return {
    ...command,
    grounding: { kind: "source", sourceRefs: beatSourceRefs } satisfies Grounding,
  }
}

// ---------------------------------------------------------------------------
// Accès indexé à la timeline
// ---------------------------------------------------------------------------

export interface LectureIndex {
  sortedChunks: CompiledChunk[]
  sortedScenes: CompiledScene[]
  sortedChapters: CompiledChapter[]
  sortedBeats: CompiledBeat[]
  chunksById: Map<string, CompiledChunk>
  scenesById: Map<string, CompiledScene>
  chaptersById: Map<string, CompiledChapter>
  beatsById: Map<string, CompiledBeat>
  durationMs: number
  language: Language
}

export function buildLectureIndex(
  lecture: Pick<CompiledLecture, "chunks" | "scenes" | "chapters" | "beats" | "durationMs" | "language">,
): LectureIndex {
  const sortedChunks = [...lecture.chunks].sort((a, b) => a.startMs - b.startMs)
  const sortedScenes = [...lecture.scenes].sort((a, b) => a.startMs - b.startMs)
  const sortedChapters = [...lecture.chapters].sort((a, b) => a.startMs - b.startMs)
  const sortedBeats = [...lecture.beats].sort((a, b) => a.startMs - b.startMs)
  return {
    sortedChunks,
    sortedScenes,
    sortedChapters,
    sortedBeats,
    chunksById: new Map(sortedChunks.map((item) => [item.id, item])),
    scenesById: new Map(sortedScenes.map((item) => [item.id, item])),
    chaptersById: new Map(sortedChapters.map((item) => [item.id, item])),
    beatsById: new Map(sortedBeats.map((item) => [item.id, item])),
    durationMs: Math.max(0, lecture.durationMs),
    language: lecture.language,
  }
}

/** Dernier élément dont le startMs <= t (ou le premier si t précède tout). */
export function findActiveByStart<T extends { startMs: number; endMs?: number }>(
  items: T[],
  playheadMs: number,
): T | null {
  if (!items.length) return null
  let candidate: T | null = null
  for (const item of items) {
    if (item.startMs <= playheadMs) candidate = item
    else break
  }
  if (candidate) return candidate
  return items[0] ?? null
}

/** Chunk dont l'intervalle [startMs, endMs) contient t, sinon le plus proche. */
export function findChunkAt(chunks: CompiledChunk[], playheadMs: number): CompiledChunk | null {
  if (!chunks.length) return null
  for (const chunk of chunks) {
    if (playheadMs >= chunk.startMs && playheadMs < chunk.endMs) return chunk
  }
  const last = chunks[chunks.length - 1]
  if (playheadMs >= last.endMs) return last
  const first = chunks[0]
  if (playheadMs < first.startMs) return first
  // Trou éventuel entre deux chunks : le prochain chunk est celui à venir.
  return chunks.find((chunk) => chunk.startMs > playheadMs) ?? last
}

export function findBeatAt(beats: CompiledBeat[], playheadMs: number): CompiledBeat | null {
  if (!beats.length) return null
  const candidate = findActiveByStart(beats, playheadMs)
  if (!candidate) return null
  return candidate
}

// ---------------------------------------------------------------------------
// État dérivé du tableau
// ---------------------------------------------------------------------------

export type CommandPhase = "pending" | "drawing" | "done" | "erased"

export interface CommandState {
  id: string
  index: number
  command: CompiledBoardCommand
  phase: CommandPhase
  /** 0..1 ; vaut 1 pour une commande terminée, 0 pour une commande future. */
  progress: number
  /** Vrai si la commande est déclenchée à ce playhead et n'est pas effacée. */
  triggered: boolean
  /** Vrai si elle doit être peinte sur le tableau. */
  visible: boolean
  erasedById: string | null
}

export interface TimelineState {
  playheadMs: number
  durationMs: number
  activeChunk: CompiledChunk | null
  activeScene: CompiledScene | null
  activeChapter: CompiledChapter | null
  currentBeat: CompiledBeat | null
  currentBeatProgress: number
  states: CommandState[]
  /** Commandes visibles dans l'ordre de création (ordre de peinture). */
  visibleCommands: CommandState[]
  /** Commandes en cours d'animation. */
  runningCommands: CommandState[]
  erasedIds: string[]
}

function isEraseMatching(
  erase: CompiledBoardCommand,
  candidate: CompiledBoardCommand,
): boolean {
  if (candidate.type === "ERASE") return false
  const content = erase.content as { targetCommandIds?: string[]; scope?: "lesson" | "live" | "all" }
  if (content.targetCommandIds?.includes(candidate.id)) return true
  if (!content.targetCommandIds?.length && content.scope) {
    if (content.scope === "all") return true
    return content.scope === candidate.layer
  }
  return false
}

/**
 * Calcule l'état complet du tableau à `playheadMs`.
 *
 * Invariants :
 * - une commande non-ERASE n'est jamais visible avant `triggerAtMs` ;
 * - son avancement est exactement `(playhead - trigger) / duration` borné [0,1] ;
 * - un ERASE masque les commandes antérieures qu'il cible, et seulement elles ;
 * - la fonction est pure : seek, reprise et rechargement donnent le même état.
 */
export function deriveTimelineState(
  commands: CompiledBoardCommand[],
  index: LectureIndex,
  playheadMs: number,
): TimelineState {
  const durationMs = index.durationMs
  const t = Math.min(Math.max(0, Number.isFinite(playheadMs) ? playheadMs : 0), durationMs)
  const activeChunk = findChunkAt(index.sortedChunks, t)
  const activeScene = activeChunk
    ? index.scenesById.get(activeChunk.sceneId) ?? findActiveByStart(index.sortedScenes, t)
    : findActiveByStart(index.sortedScenes, t)
  const activeChapter = activeScene
    ? index.chaptersById.get(activeScene.chapterId) ?? findActiveByStart(index.sortedChapters, t)
    : findActiveByStart(index.sortedChapters, t)
  const currentBeat = findBeatAt(index.sortedBeats, t)
  let currentBeatProgress = 0
  if (currentBeat) {
    const span = Math.max(1, currentBeat.endMs - currentBeat.startMs)
    currentBeatProgress = Math.min(1, Math.max(0, (t - currentBeat.startMs) / span))
  }

  // Les commandes sont déjà triées par (triggerAtMs, ordre de compilation).
  const states: CommandState[] = commands.map((command, position) => {
    const isErase = command.type === "ERASE"
    const triggered = t >= command.triggerAtMs
    const end = command.triggerAtMs + command.durationMs
    let progress = 0
    let phase: CommandPhase = "pending"
    if (triggered) {
      if (command.durationMs <= 0 || t >= end) {
        progress = 1
        phase = "done"
      } else {
        progress = Math.min(1, Math.max(0, (t - command.triggerAtMs) / command.durationMs))
        phase = "drawing"
      }
    }
    return {
      id: command.id,
      index: position,
      command,
      phase,
      progress,
      triggered,
      visible: triggered && !isErase,
      erasedById: null,
    }
  })

  // Applique les effacements dans l'ordre temporel.
  for (let i = 0; i < states.length; i += 1) {
    const eraseState = states[i]
    if (eraseState.command.type !== "ERASE" || !eraseState.triggered) continue
    for (let j = 0; j < i; j += 1) {
      const target = states[j]
      if (!target.visible) continue
      if (isEraseMatching(eraseState.command, target.command)) {
        target.visible = false
        target.phase = "erased"
        target.erasedById = eraseState.command.id
      }
    }
    eraseState.visible = false
    eraseState.phase = "done"
  }

  const visibleCommands = states.filter((state) => state.visible)
  const runningCommands = states.filter(
    (state) => state.visible && state.phase === "drawing" && state.progress < 1,
  )
  return {
    playheadMs: t,
    durationMs,
    activeChunk,
    activeScene,
    activeChapter,
    currentBeat,
    currentBeatProgress,
    states,
    visibleCommands,
    runningCommands,
    erasedIds: states.filter((state) => state.phase === "erased").map((state) => state.id),
  }
}

/** Commandes triées de manière stable pour la timeline. */
export function sortCompiledCommands(commands: CompiledBoardCommand[]): CompiledBoardCommand[] {
  return commands
    .map((command, index) => ({ command, index }))
    .sort((a, b) => a.command.triggerAtMs - b.command.triggerAtMs || a.index - b.index)
    .map((entry) => entry.command)
}

/** Points de navigation (début de chaque scène + début de chaque chapitre). */
export function seekPoints(lecture: Pick<CompiledLecture, "scenes" | "chapters">): Array<{ ms: number; label: string }> {
  const points = new Map<number, string>()
  for (const chapter of lecture.chapters) points.set(chapter.startMs, chapter.title)
  for (const scene of lecture.scenes) {
    if (!points.has(scene.startMs)) points.set(scene.startMs, scene.title)
  }
  return [...points.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ms, label]) => ({ ms, label }))
}

export function nextSeekPoint(points: Array<{ ms: number }>, currentMs: number, epsilonMs = 400): number | null {
  for (const point of points) {
    if (point.ms > currentMs + epsilonMs) return point.ms
  }
  return null
}

export function previousSeekPoint(points: Array<{ ms: number }>, currentMs: number, epsilonMs = 1200): number | null {
  let candidate: number | null = null
  for (const point of points) {
    if (point.ms < currentMs - epsilonMs) candidate = point.ms
    else break
  }
  return candidate ?? 0
}

export function formatTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, "0")}`
}

// ---------------------------------------------------------------------------
// Contexte pédagogique au moment d'une interruption
// ---------------------------------------------------------------------------

export interface InterruptionContext {
  pipelineVersion: string
  title: string
  language: Language
  playheadMs: number
  chapter: { id: string; title: string; summary: string } | null
  scene: { id: string; title: string } | null
  beat: { id: string; speech: string; progress: number } | null
  /** Dernières phrases déjà prononcées (avant l'interruption). */
  explainedBeats: Array<{ sceneTitle: string; speech: string }>
  /** Objets actuellement visibles sur le tableau. */
  board: Array<{
    id: string
    type: BoardCommandType
    summary: string
    box: { x: number; y: number; w: number; h: number } | null
    layer: "lesson" | "live"
  }>
  /** Chapitres déjà terminés ou entamés. */
  coveredChapters: string[]
}

function summarizeCommandContent(command: CompiledBoardCommand): string {
  switch (command.type) {
    case "TEXT":
    case "TITLE":
    case "FORMULA":
    case "REACTION":
      return String(command.content).slice(0, 180)
    case "MOLECULE": {
      const content = command.content as { smiles: string; label?: string }
      return content.label ? `${content.label} (${content.smiles})` : content.smiles
    }
    case "PATHWAY": {
      const content = command.content as { pathwayId: string; title?: string }
      return content.title ?? content.pathwayId
    }
    case "ARROW": {
      const content = command.content as { label?: string }
      return content.label ? `flèche: ${content.label}` : "flèche"
    }
    case "CIRCLE":
      return "entourage"
    case "ANNOTATION": {
      const content = command.content as { text: string }
      return content.text.slice(0, 160)
    }
    case "IMAGE": {
      const content = command.content as { alt?: string }
      return content.alt ?? "illustration"
    }
    case "HIGHLIGHT":
      return "surlignage"
    case "ERASE":
      return "effacement"
  }
}

/**
 * Construit le contexte compact transmis au LLM lors d'une question LIVE.
 * Calculé côté serveur/worker à partir du manifeste et du playhead : le client
 * ne peut pas injecter de faux contenu de cours.
 */
export function buildInterruptionContext(
  lecture: CompiledLecture,
  playheadMs: number,
  extraCommands: CompiledBoardCommand[] = [],
): InterruptionContext {
  const index = buildLectureIndex(lecture)
  const state = deriveTimelineState(lecture.commands, index, playheadMs)
  const currentBeat = state.currentBeat
  const explained = index.sortedBeats
    .filter((beat) => beat.startMs <= playheadMs)
    .slice(-10)
    .map((beat) => ({
      sceneTitle: index.scenesById.get(beat.sceneId)?.title ?? "",
      speech: beat.speech,
    }))

  const liveState = extraCommands.length
    ? deriveTimelineState(extraCommands, { ...index, durationMs: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER)
    : null

  const board = [
    ...state.visibleCommands.map((entry) => ({
      id: entry.command.id,
      type: entry.command.type,
      summary: summarizeCommandContent(entry.command),
      box: entry.command.box,
      layer: entry.command.layer,
    })),
    ...(liveState?.visibleCommands ?? []).map((entry) => ({
      id: entry.command.id,
      type: entry.command.type,
      summary: summarizeCommandContent(entry.command),
      box: entry.command.box,
      layer: entry.command.layer,
    })),
  ].slice(-28)

  const coveredChapters = lecture.chapters
    .filter((chapter) => chapter.startMs <= playheadMs)
    .map((chapter) => chapter.title)

  return {
    pipelineVersion: lecture.pipelineVersion,
    title: lecture.title,
    language: lecture.language,
    playheadMs,
    chapter: state.activeChapter
      ? {
          id: state.activeChapter.id,
          title: state.activeChapter.title,
          summary: state.activeChapter.summary,
        }
      : null,
    scene: state.activeScene ? { id: state.activeScene.id, title: state.activeScene.title } : null,
    beat: currentBeat
      ? { id: currentBeat.id, speech: currentBeat.speech, progress: state.currentBeatProgress }
      : null,
    explainedBeats: explained,
    board,
    coveredChapters,
  }
}

/** Date/heure stable pour les manifestes (injectable en test). */
export function compileTimestamp(now = new Date()): string {
  return now.toISOString()
}

export const ENGINE_VERSION_TAG = `live-tutor-${PIPELINE_VERSION}`
