import {
  CompiledLectureSchema,
  PIPELINE_VERSION,
  SCHEMA_VERSION,
  type CompiledBeat,
  type CompiledBoardCommand,
  type CompiledChapter,
  type CompiledChunk,
  type CompiledLecture,
  type CompiledScene,
  type DraftBoardCommand,
  type GeneratedScript,
  type JobProgress,
  type Language,
  type MoleculeAsset,
  type NarrationBookmark,
  type PathwayLayoutAsset,
  type ScriptBeat,
  type SourceBlock,
  type SourceMaterial,
  type StudentLevel,
} from "../contracts"
import { hashContent } from "../hash"
import { planBoardLayout } from "../layout"
import { moleculeCacheKey, pathwayCacheKey } from "../cache-keys"
import { getPathway } from "../pathways"
import {
  animationDurationForSpeechSlot,
  defaultAnimationFor,
  groundCommand,
  resolveBoardStyle,
} from "../timeline"
import type { AssetStore } from "./asset-store"
import { AudioCacheManager, type CachedSpeech } from "./audio-cache"
import type { LLMJsonAttachment } from "./gemini"
import type { LLMScriptGenerator } from "./llm-script-generator"
import { ELK_ENGINE_VERSION, layoutPathway } from "./pathway-layout"
import { RDKIT_ENGINE_VERSION, renderMoleculeSvg } from "./molecular-renderer"
import { sanitizeSpeechText, buildSsml, splitSpeechIntoSegments } from "./ssml"
import {
  VOICE_ENGINE_VERSION,
  VoiceGenerationEngine,
} from "./voice-generation"
import { buildVoiceProfile, isVoiceUnavailableError, voiceCandidates, type VoiceCandidate } from "./voice-catalog"
import { concatWavPieces } from "./wav"

/**
 * CoursePreparationEngine
 *
 * Transforme un cours source en une `CompiledLecture` prête à être lue :
 *   1. génération + validation scientifique du script (LLMScriptGenerator) ;
 *   2. rendu des assets côté worker (RDKit → SVG, ELK → disposition) ;
 *   3. synthèse vocale beat par beat avec bookmarks mesurés (Gemini TTS),
 *      cache par contenu, repli de voix si une voix est refusée ;
 *   4. concaténation des beats en chunks (une scène = un chunk audio) et
 *      projection des bookmarks en horodatages absolus ;
 *   5. plan de disposition du tableau (aucun chevauchement) et manifeste
 *      déterministe, validé par `CompiledLectureSchema`.
 *
 * Aucune durée n'est estimée : chaque commande est déclenchée à l'offset
 * mesuré de son bookmark, et le playhead de la timeline est le temps audio.
 */

export const DEFAULT_BEAT_GAP_MS = 220
/** Bornes les appels Gemini TTS simultanés pour un cours long. */
export const MAX_BEAT_TTS_CONCURRENCY = 4
export const AUDIO_SAMPLE_RATE = 16_000
export const AUDIO_CHANNELS = 1
export const BEAT_MARK_PREFIX = "beat:"
export const COMMAND_MARK_PREFIX = "cmd:"

export function beatMark(beatId: string): string {
  return `${BEAT_MARK_PREFIX}${beatId}`
}

export function commandMark(commandId: string): string {
  return `${COMMAND_MARK_PREFIX}${commandId}`
}

export function clampVoiceRate(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0
  return Math.min(40, Math.max(-30, Math.round(value)))
}

export function clampVoicePitch(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0
  return Math.min(20, Math.max(-20, Math.round(value)))
}

export interface MarkedSpeech {
  speech: string
  startMark: string
  /** Marks des commandes avec leur cue parlé (extrait exact de `speech`). */
  cues: Array<{ mark: string; cue?: string }>
}

export function buildMarkedSsml(input: {
  marked: MarkedSpeech
  candidate: VoiceCandidate
  language: Language
  rate: number
  pitch: number
}): string {
  const segments = splitSpeechIntoSegments(input.marked.speech, input.marked.startMark, input.marked.cues)
  if (!segments.length) {
    throw new Error("Narration vide après nettoyage.")
  }
  return buildSsml({
    voiceName: input.candidate.voiceName,
    locale: input.candidate.locale,
    language: input.language,
    rate: input.rate,
    pitch: input.pitch,
    segments,
  })
}

/**
 * Synthétise une prise de parole (beat de cours ou segment LIVE) avec cache
 * par contenu et repli de voix si la voix n'existe pas dans la région.
 */
export async function synthesizeMarkedSpeech(input: {
  marked: MarkedSpeech
  language: Language
  rate: number
  pitch: number
  candidates: VoiceCandidate[]
  voiceIndex: { value: number; fallbackUsed: boolean }
  cache: AudioCacheManager
}): Promise<BeatAudio> {
  let lastError: unknown = null
  for (let candidateIndex = input.voiceIndex.value; candidateIndex < input.candidates.length; candidateIndex += 1) {
    const candidate = input.candidates[candidateIndex]
    const ssml = buildMarkedSsml({
      marked: input.marked,
      candidate,
      language: input.language,
      rate: input.rate,
      pitch: input.pitch,
    })
    // Deux essais par voix : un bookmark perdu peut être transitoire, mais on
    // ne masque jamais une erreur réelle (clé, quota, réseau).
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const speech = await input.cache.getOrSynthesize(ssml)
        input.voiceIndex.value = candidateIndex
        input.voiceIndex.fallbackUsed = candidateIndex > 0
        return { speech, cacheKey: speech.cacheKey, candidate }
      } catch (error) {
        lastError = error
        if (attempt === 1 && (error as { name?: string })?.name === "MissingBookmarkError") continue
        if (isVoiceUnavailableError(error) && candidateIndex + 1 < input.candidates.length) {
          input.voiceIndex.value = candidateIndex + 1
          input.voiceIndex.fallbackUsed = true
          break
        }
        throw error
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "Synthèse vocale impossible"))
}

export function beatToMarkedSpeech(beat: ScriptBeat): MarkedSpeech {
  return {
    speech: beat.speech,
    startMark: beatMark(beat.id),
    cues: beat.commands.map((command) => ({ mark: commandMark(command.id), cue: command.cue })),
  }
}

export function synthesizeBeatWithFallback(input: {
  beat: ScriptBeat
  language: Language
  rate: number
  pitch: number
  candidates: VoiceCandidate[]
  voiceIndex: { value: number; fallbackUsed: boolean }
  cache: AudioCacheManager
}): Promise<BeatAudio> {
  return synthesizeMarkedSpeech({
    marked: beatToMarkedSpeech(input.beat),
    language: input.language,
    rate: input.rate,
    pitch: input.pitch,
    candidates: input.candidates,
    voiceIndex: input.voiceIndex,
    cache: input.cache,
  })
}

async function emit(
  onProgress: CoursePreparationDeps["onProgress"],
  step: string,
  percent: number,
  detail?: string,
): Promise<void> {
  if (!onProgress) return
  try {
    await onProgress({ step, percent: Math.max(0, Math.min(100, Math.round(percent))), detail })
  } catch {
    // Une erreur de suivi de progression ne doit jamais interrompre la compilation.
  }
}

// ---------------------------------------------------------------------------
// Assets (worker uniquement : RDKit + ELK)
// ---------------------------------------------------------------------------

export interface RenderedAssets {
  molecules: Record<string, MoleculeAsset>
  pathways: Record<string, PathwayLayoutAsset>
  assetIdByCommand: Map<string, string>
}

export async function renderCommandAssets(
  commands: DraftBoardCommand[],
  store: AssetStore,
): Promise<RenderedAssets> {
  const molecules: Record<string, MoleculeAsset> = {}
  const pathways: Record<string, PathwayLayoutAsset> = {}
  const assetIdByCommand = new Map<string, string>()

  for (const command of commands) {
    if (command.type === "MOLECULE") {
      const width = command.position.w ?? 360
      const height = command.position.h ?? 250
      const cacheKey = await moleculeCacheKey({
        smiles: command.content.smiles,
        highlightAtoms: command.content.highlightAtoms,
        highlightBonds: command.content.highlightBonds,
        highlightGroups: command.content.highlightGroups,
        width,
        height,
        engineVersion: RDKIT_ENGINE_VERSION,
      })
      const existing = await store.find("svg", cacheKey)
      if (existing) {
        const bytes = await store.download(existing.storagePath)
        molecules[command.id] = {
          svg: Buffer.from(bytes).toString("utf8"),
          width: Number(existing.metadata.width ?? width),
          height: Number(existing.metadata.height ?? height),
          smiles: String(existing.metadata.smiles ?? command.content.smiles),
        }
        assetIdByCommand.set(command.id, existing.id)
        continue
      }
      const rendered = await renderMoleculeSvg(command.content, width, height)
      const saved = await store.save({
        kind: "svg",
        cacheKey,
        bytes: Buffer.from(rendered.svg, "utf8"),
        mimeType: "image/svg+xml",
        metadata: {
          width: rendered.width,
          height: rendered.height,
          smiles: rendered.canonicalSmiles,
          atomCount: rendered.atomCount,
        },
      })
      molecules[command.id] = {
        svg: rendered.svg,
        width: rendered.width,
        height: rendered.height,
        smiles: rendered.canonicalSmiles,
      }
      assetIdByCommand.set(command.id, saved.id)
    } else if (command.type === "PATHWAY") {
      const pathway = getPathway(command.content.pathwayId)
      const targetWidth = command.position.w ?? 900
      const targetHeight = command.position.h ?? 500
      const cacheKey = await pathwayCacheKey({
        pathway,
        targetWidth,
        targetHeight,
        engineVersion: ELK_ENGINE_VERSION,
      })
      const existing = await store.find("json", cacheKey)
      let bundle: PathwayLayoutAsset
      let assetId: string
      if (existing) {
        const bytes = await store.download(existing.storagePath)
        bundle = JSON.parse(Buffer.from(bytes).toString("utf8")) as PathwayLayoutAsset
        assetId = existing.id
      } else {
        const layout = await layoutPathway(pathway, { targetWidth, targetHeight })
        bundle = { pathway, layout }
        const saved = await store.save({
          kind: "json",
          cacheKey,
          bytes: Buffer.from(JSON.stringify(bundle), "utf8"),
          mimeType: "application/json",
          metadata: { pathwayId: pathway.id, pathwayVersion: pathway.version, targetWidth, targetHeight },
        })
        assetId = saved.id
      }
      pathways[command.id] = bundle
      assetIdByCommand.set(command.id, assetId)
    }
  }
  return { molecules, pathways, assetIdByCommand }
}

// ---------------------------------------------------------------------------
// Synthèse vocale d'un beat avec cache + repli de voix
// ---------------------------------------------------------------------------

export interface BeatAudio {
  speech: CachedSpeech
  cacheKey: string
  candidate: VoiceCandidate
}

interface PendingCommand {
  draft: DraftBoardCommand
  beatId: string
  chapterId: string
  sceneId: string
  triggerAtMs: number
  beatEndMs: number
  order: number
}

/**
 * Durée d'animation calée sur la tranche de parole mesurée entre le
 * déclenchement d'une commande et le cue suivant (ou la fin du beat).
 */
function animationDurationsForSpeechSlots(
  ordered: PendingCommand[],
  beatEndByBeatId: Map<string, number>,
): Map<string, number> {
  const triggersByBeat = new Map<string, number[]>()
  for (const entry of ordered) {
    const list = triggersByBeat.get(entry.beatId) ?? []
    list.push(entry.triggerAtMs)
    triggersByBeat.set(entry.beatId, list)
  }
  const durations = new Map<string, number>()
  for (const entry of ordered) {
    const triggers = [...new Set(triggersByBeat.get(entry.beatId) ?? [])].sort((a, b) => a - b)
    const nextTrigger = triggers.find((value) => value > entry.triggerAtMs)
    const slotEnd = nextTrigger ?? beatEndByBeatId.get(entry.beatId) ?? entry.beatEndMs
    durations.set(
      entry.draft.id,
      animationDurationForSpeechSlot(Math.max(0, slotEnd - entry.triggerAtMs), entry.draft.type),
    )
  }
  return durations
}

function referencedTargetIds(command: DraftBoardCommand): string[] {
  switch (command.type) {
    case "CIRCLE":
    case "HIGHLIGHT":
      return [command.content.targetCommandId]
    case "ANNOTATION":
      return command.content.targetCommandId ? [command.content.targetCommandId] : []
    case "ERASE":
      return command.content.targetCommandIds ?? []
    default:
      return []
  }
}

export interface CompileLectureInput {
  script: GeneratedScript
  beatAudios: Map<string, BeatAudio>
  assets: RenderedAssets
  validation: { warnings: string[]; repaired: boolean; sourceCoverage: number }
  options: CompileCourseOptions
  voice: { candidate: VoiceCandidate; fallbackUsed: boolean }
  cache: Pick<AudioCacheManager, "storeChunk">
}

export interface CompileCourseOptions {
  title?: string
  language: Language
  level: StudentLevel
  sourceHash: string
  voiceRate?: number
  voicePitch?: number
  preferredVoiceName?: string
  now?: () => Date
  onProgress?: (progress: JobProgress) => void | Promise<void>
}

function bookmarkKindAndIds(bookmark: NarrationBookmark): NarrationBookmark {
  if (bookmark.mark.startsWith(BEAT_MARK_PREFIX)) {
    return { ...bookmark, kind: "beat", beatId: bookmark.mark.slice(BEAT_MARK_PREFIX.length), commandId: undefined }
  }
  if (bookmark.mark.startsWith(COMMAND_MARK_PREFIX)) {
    return {
      ...bookmark,
      kind: "command",
      commandId: bookmark.mark.slice(COMMAND_MARK_PREFIX.length),
      beatId: bookmark.beatId,
    }
  }
  return bookmark
}

/**
 * Compile un script + les audios de beats déjà synthétisés en `CompiledLecture`.
 * Séparé de la synthèse pour pouvoir tester la projection bookmarks → timeline
 * avec le synthétiseur déterministe des fixtures.
 */
export async function compileScriptToLecture(input: CompileLectureInput): Promise<CompiledLecture> {
  const { script, beatAudios, assets, options } = input
  const language = options.language
  const rate = clampVoiceRate(options.voiceRate)
  const pitch = clampVoicePitch(options.voicePitch)
  const timestamp = (options.now ? options.now() : new Date()).toISOString()

  const compiledBeats: CompiledBeat[] = []
  const compiledScenes: CompiledScene[] = []
  const compiledChapters: CompiledChapter[] = []
  const compiledChunks: CompiledChunk[] = []
  const pendingCommands: PendingCommand[] = []
  const audioAssets: CompiledLecture["assets"]["audio"] = {}

  let cursorMs = 0
  let beatIndexGlobal = 0
  let sceneIndexGlobal = 0
  let commandOrder = 0
  const beatEndByBeatId = new Map<string, number>()
  const seenBeatIds = new Set<string>()
  const seenSceneIds = new Set<string>()
  const seenChapterIds = new Set<string>()

  for (let chapterIndex = 0; chapterIndex < script.chapters.length; chapterIndex += 1) {
    const chapter = script.chapters[chapterIndex]
    if (seenChapterIds.has(chapter.id)) throw new Error(`Identifiant de chapitre dupliqué : ${chapter.id}`)
    seenChapterIds.add(chapter.id)
    const chapterStartMs = cursorMs
    const chapterSceneIds: string[] = []

    for (const scene of chapter.scenes) {
      if (seenSceneIds.has(scene.id)) throw new Error(`Identifiant de scène dupliqué : ${scene.id}`)
      seenSceneIds.add(scene.id)
      const sceneStartMs = cursorMs
      const chunkId = `chunk-${scene.id}`

      // 1) Prépare les morceaux audio de la scène.
      const rawBeats: Array<{
        beat: ScriptBeat
        audio: BeatAudio
        gapAfterMs: number
      }> = []
      for (const beat of scene.beats) {
        if (seenBeatIds.has(beat.id)) throw new Error(`Identifiant de beat dupliqué : ${beat.id}`)
        seenBeatIds.add(beat.id)
        const audio = beatAudios.get(beat.id)
        if (!audio) throw new Error(`Audio manquant pour le beat ${beat.id}`)
        rawBeats.push({ beat, audio, gapAfterMs: beat.pauseAfterMs ?? DEFAULT_BEAT_GAP_MS })
      }
      const joined = concatWavPieces(rawBeats.map((entry) => ({ wav: entry.audio.speech.audio, gapAfterMs: entry.gapAfterMs })))
      const chunkStartMs = cursorMs
      const chunkDurationMs = joined.durationMs
      const chunkEndMs = chunkStartMs + chunkDurationMs

      // 2) Projette bookmarks et commandes dans la timeline absolue.
      const sceneBeatIds: string[] = []
      const chunkBookmarks: NarrationBookmark[] = []
      for (let i = 0; i < rawBeats.length; i += 1) {
        const { beat, audio } = rawBeats[i]
        const offsetMs = joined.offsetsMs[i] ?? 0
        const speech = audio.speech
        const maxAt = Math.max(0, chunkDurationMs - 1)
        const localBookmarks = speech.bookmarks
          .map((bookmark) => {
            const normalized = bookmarkKindAndIds(bookmark)
            return { ...normalized, atMs: Math.max(0, Math.min(maxAt, Math.round(offsetMs + bookmark.atMs))) }
          })
          .sort((a, b) => a.atMs - b.atMs)
        chunkBookmarks.push(...localBookmarks)
        const beatStartInChunk = localBookmarks.find((bookmark) => bookmark.kind === "beat" && bookmark.beatId === beat.id)?.atMs ?? Math.min(maxAt, offsetMs)
        const beatEndInChunk = Math.max(beatStartInChunk, Math.min(chunkDurationMs, Math.round(offsetMs + speech.durationMs)))
        const beatStartMs = chunkStartMs + beatStartInChunk
        const beatEndMs = chunkStartMs + beatEndInChunk
        beatEndByBeatId.set(beat.id, beatEndMs)

        const compiledBeat: CompiledBeat = {
          id: beat.id,
          sceneId: scene.id,
          chapterId: chapter.id,
          index: beatIndexGlobal,
          speech: sanitizeSpeechText(beat.speech),
          sourceRefs: [...beat.sourceRefs],
          chunkId,
          startMs: beatStartMs,
          endMs: beatEndMs,
          bookmarkAtMs: beatStartMs,
        }
        beatIndexGlobal += 1
        compiledBeats.push(compiledBeat)
        sceneBeatIds.push(beat.id)

        for (const command of beat.commands) {
          const mark = commandMark(command.id)
          const bookmark = localBookmarks.find((item) => item.mark === mark)
          const atInChunk = bookmark ? bookmark.atMs : Math.min(maxAt, offsetMs)
          pendingCommands.push({
            draft: groundCommand(command, beat.sourceRefs),
            beatId: beat.id,
            chapterId: chapter.id,
            sceneId: scene.id,
            triggerAtMs: chunkStartMs + atInChunk,
            beatEndMs,
            order: commandOrder,
          })
          commandOrder += 1
        }
      }
      chunkBookmarks.sort((a, b) => a.atMs - b.atMs)

      // 3) Stocke le chunk audio (cache par contenu).
      const stored = await input.cache.storeChunk({
        audio: joined.wav,
        beatKeys: rawBeats.map((entry) => entry.audio.cacheKey),
        gapsMs: rawBeats.map((entry) => entry.gapAfterMs),
        engineVersion: VOICE_ENGINE_VERSION,
        sampleRate: AUDIO_SAMPLE_RATE,
        channels: AUDIO_CHANNELS,
        durationMs: chunkDurationMs,
      })
      const audioAssetId = stored.asset.storagePath
      audioAssets[audioAssetId] = { durationMs: chunkDurationMs, mimeType: "audio/wav" }

      compiledChunks.push({
        id: chunkId,
        sceneId: scene.id,
        chapterId: chapter.id,
        title: scene.title,
        beatIds: sceneBeatIds,
        audioAssetId,
        startMs: chunkStartMs,
        durationMs: chunkDurationMs,
        endMs: chunkEndMs,
        transcript: rawBeats.map((entry) => sanitizeSpeechText(entry.beat.speech)).join(" "),
        bookmarks: chunkBookmarks,
      })
      compiledScenes.push({
        id: scene.id,
        chapterId: chapter.id,
        title: scene.title,
        index: sceneIndexGlobal,
        startMs: sceneStartMs,
        endMs: chunkEndMs,
        chunkId,
        beatIds: sceneBeatIds,
      })
      sceneIndexGlobal += 1
      chapterSceneIds.push(scene.id)
      cursorMs = chunkEndMs
    }

    compiledChapters.push({
      id: chapter.id,
      title: chapter.title,
      summary: chapter.summary,
      index: chapterIndex,
      startMs: chapterStartMs,
      endMs: cursorMs,
      sceneIds: chapterSceneIds,
    })
  }

  // 4) Ordonne les commandes dans le temps et garantit qu'une cible est
  //    toujours déclenchée avant la commande qui la référence.
  const triggerById = new Map<string, number>()
  for (const pending of pendingCommands) triggerById.set(pending.draft.id, pending.triggerAtMs)
  for (const pending of pendingCommands) {
    const own = triggerById.get(pending.draft.id) ?? pending.triggerAtMs
    let trigger = own
    for (const targetId of referencedTargetIds(pending.draft)) {
      const targetTrigger = triggerById.get(targetId)
      if (targetTrigger !== undefined && targetTrigger > trigger) trigger = targetTrigger
    }
    if (trigger !== own) triggerById.set(pending.draft.id, trigger)
  }
  for (const pending of pendingCommands) {
    pending.triggerAtMs = Math.max(0, Math.round(triggerById.get(pending.draft.id) ?? pending.triggerAtMs))
  }
  const ordered = [...pendingCommands].sort((a, b) => a.triggerAtMs - b.triggerAtMs || a.order - b.order)
  const animationDurations = animationDurationsForSpeechSlots(ordered, beatEndByBeatId)

  // 5) Plan de disposition du tableau (aucun chevauchement, ordre chronologique).
  const plan = planBoardLayout(
    ordered.map((entry) => entry.draft),
    language,
  )

  const compiledCommands: CompiledBoardCommand[] = ordered.map((pending) => {
    const raw = pending.draft
    const placement = plan.placements.get(raw.id)
    const fallbackSize = { w: raw.position.w ?? 200, h: raw.position.h ?? 80 }
    const position = placement
      ? { ...placement.position }
      : { x: raw.position.x, y: raw.position.y, ...fallbackSize }
    const box = placement?.box ? { ...placement.box } : null
    const defaultAnim = defaultAnimationFor(raw.type)
    const resolvedAnimation = {
      type: raw.animation?.type ?? defaultAnim.type,
      durationMs: animationDurations.get(raw.id) ?? defaultAnim.durationMs,
    }
    const resolvedStyle = resolveBoardStyle(raw.style, raw.type, language)
    const { cue: _cue, layer: _layer, ...rest } = raw
    void _cue
    void _layer
    const compiled: CompiledBoardCommand = {
      ...rest,
      layer: "lesson",
      position,
      box,
      triggerAtMs: pending.triggerAtMs,
      durationMs: resolvedAnimation.durationMs,
      resolvedStyle,
      resolvedAnimation,
    }
    const assetId = assets.assetIdByCommand.get(raw.id)
    if (assetId) compiled.assetId = assetId
    return compiled
  })

  const warnings = [
    ...input.validation.warnings,
    ...plan.warnings,
    ...(input.voice.fallbackUsed ? [`Voix de repli utilisée : ${input.voice.candidate.voiceName}`] : []),
  ]

  const lecture: CompiledLecture = {
    schemaVersion: SCHEMA_VERSION,
    pipelineVersion: PIPELINE_VERSION,
    title: input.options.title ?? script.title,
    language,
    level: input.options.level,
    sourceHash: input.options.sourceHash,
    voice: buildVoiceProfile(input.voice.candidate, {
      rate,
      pitch,
      fallbackUsed: input.voice.fallbackUsed,
    }),
    chapters: compiledChapters,
    scenes: compiledScenes,
    beats: compiledBeats,
    chunks: compiledChunks,
    commands: compiledCommands,
    assets: {
      molecules: assets.molecules,
      pathways: assets.pathways,
      images: {},
      audio: audioAssets,
    },
    validation: {
      passed: true,
      errors: [],
      warnings,
      repaired: input.validation.repaired,
      sourceCoverage: input.validation.sourceCoverage,
      checkedAt: timestamp,
    },
    durationMs: cursorMs,
    compiledAt: timestamp,
  }
  return CompiledLectureSchema.parse(lecture)
}

// ---------------------------------------------------------------------------
// CoursePreparationEngine
// ---------------------------------------------------------------------------

export interface CoursePreparationInput {
  title: string
  language: Language
  level: StudentLevel
  blocks: SourceBlock[]
  /** Descripteurs du matériel importé (m1, m2…), ancrables dans `sourceRefs`. */
  materials?: SourceMaterial[]
  /** Octets des pièces jointes, dans le même ordre que `materials`. */
  attachments?: LLMJsonAttachment[]
  voiceRate?: number
  voicePitch?: number
  preferredVoiceName?: string
}

export interface CoursePreparationDeps {
  generator: Pick<LLMScriptGenerator, "generateScript">
  voice: VoiceGenerationEngine
  store: AssetStore
  onProgress?: (progress: JobProgress) => void | Promise<void>
  now?: () => Date
}

export interface CoursePreparationResult {
  lecture: CompiledLecture
  script: GeneratedScript
  model: string
  attempts: number
  repaired: boolean
}

function allScriptBeats(script: GeneratedScript): ScriptBeat[] {
  const beats: ScriptBeat[] = []
  for (const chapter of script.chapters) {
    for (const scene of chapter.scenes) {
      for (const beat of scene.beats) beats.push(beat)
    }
  }
  return beats
}

function allScriptDraftCommands(script: GeneratedScript): DraftBoardCommand[] {
  return allScriptBeats(script).flatMap((beat) => beat.commands)
}

export class CoursePreparationEngine {
  private readonly deps: CoursePreparationDeps

  constructor(deps: CoursePreparationDeps) {
    this.deps = deps
  }

  async prepare(input: CoursePreparationInput): Promise<CoursePreparationResult> {
    const progress = (step: string, percent: number, detail?: string) =>
      emit(this.deps.onProgress, step, percent, detail)

    await progress("generating_script", 5, "Génération du script pédagogique…")
    const generated = await this.deps.generator.generateScript({
      title: input.title,
      language: input.language,
      level: input.level,
      blocks: input.blocks,
      ...(input.materials?.length ? { materials: input.materials } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      onProgress: (detail) => progress("generating_script", 5, detail),
    })
    await progress(
      "validating",
      38,
      `${generated.validation.stats.beats} beats, ${generated.validation.stats.commands} commandes validés`,
    )

    const drafts = allScriptDraftCommands(generated.script)
    await progress("rendering_assets", 42, "Rendu des molécules (RDKit) et des voies (ELK)…")
    const assets = await renderCommandAssets(drafts, this.deps.store)
    await progress(
      "rendering_assets",
      48,
      `${Object.keys(assets.molecules).length} molécule(s), ${Object.keys(assets.pathways).length} voie(s)`,
    )

    const cache = new AudioCacheManager(this.deps.store, this.deps.voice)
    const candidates = voiceCandidates(input.language, input.preferredVoiceName)
    const rate = clampVoiceRate(input.voiceRate)
    const pitch = clampVoicePitch(input.voicePitch)
    const voiceIndex = { value: 0, fallbackUsed: false }
    const beatAudios = new Map<string, BeatAudio>()
    const beats = allScriptBeats(generated.script)

    const totalBeats = Math.max(1, beats.length)
    let nextBeatIndex = 0
    let doneBeats = 0
    const workerCount = Math.min(MAX_BEAT_TTS_CONCURRENCY, beats.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextBeatIndex < beats.length) {
          const beat = beats[nextBeatIndex]
          nextBeatIndex += 1
          await progress(
            "synthesizing_voice",
            50 + (doneBeats / totalBeats) * 38,
            `Synthèse vocale ${doneBeats + 1}/${beats.length}…`,
          )
          const audio = await synthesizeBeatWithFallback({
            beat,
            language: input.language,
            rate,
            pitch,
            candidates,
            voiceIndex,
            cache,
          })
          beatAudios.set(beat.id, audio)
          doneBeats += 1
          await progress(
            "synthesizing_voice",
            50 + (doneBeats / totalBeats) * 38,
            `Synthèse vocale ${doneBeats}/${beats.length}…`,
          )
        }
      }),
    )
    await progress("synthesizing_voice", 89, `${beats.length} beat(s) synthétisés`)

    await progress("compiling", 93, "Assemblage des scènes et du plan du tableau…")
    const selectedCandidate = candidates[Math.min(voiceIndex.value, candidates.length - 1)]
    const sourceHash = await hashContent({
      title: input.title,
      language: input.language,
      level: input.level,
      blocks: input.blocks.map((block) => ({ label: block.label, page: block.page, text: block.text })),
      materials: (input.materials ?? []).map((material) => ({
        id: material.id,
        name: material.name,
        mimeType: material.mimeType,
        sizeBytes: material.sizeBytes,
        sha256: material.sha256,
      })),
    })
    const lecture = await compileScriptToLecture({
      script: generated.script,
      beatAudios,
      assets,
      validation: {
        warnings: generated.validation.warnings.map((warning) =>
          warning.path ? `[${warning.path}] ${warning.message}` : warning.message,
        ),
        repaired: generated.repaired,
        sourceCoverage: generated.validation.sourceCoverage,
      },
      options: {
        title: input.title,
        language: input.language,
        level: input.level,
        sourceHash,
        voiceRate: rate,
        voicePitch: pitch,
        now: this.deps.now,
      },
      voice: { candidate: selectedCandidate, fallbackUsed: voiceIndex.fallbackUsed },
      cache,
    })
    await progress("completed", 100, "Cours prêt à être lu")
    return {
      lecture,
      script: generated.script,
      model: generated.model,
      attempts: generated.attempts,
      repaired: generated.repaired,
    }
  }
}
