import type {
  CompiledBoardCommand,
  CompiledLecture,
  DraftBoardCommand,
  Language,
  LiveAnswerSegment,
  NarrationBookmark,
} from "../contracts"
import { planBoardLayout, type LayoutSeedTracked } from "../layout"
import {
  animationDurationForSpeechSlot,
  buildInterruptionContext,
  defaultAnimationFor,
  resolveBoardStyle,
  type InterruptionContext,
} from "../timeline"
import type { AssetStore } from "./asset-store"
import { sanitizeSpeechText } from "./ssml"
import { AudioCacheManager } from "./audio-cache"
import {
  clampVoicePitch,
  clampVoiceRate,
  commandMark,
  renderCommandAssets,
  synthesizeMarkedSpeech,
} from "./course-preparation"
import type { LLMScriptGenerator } from "./llm-script-generator"
import { baseLanguageFromLocale, type VoiceRecognitionEngine } from "./voice-recognition"
import { voiceCandidates } from "./voice-catalog"
import type { VoiceGenerationEngine } from "./voice-generation"

/**
 * LiveTutorEngine (côté worker)
 *
 * Une question LIVE suit toujours le même chemin :
 *   audio WAV → STT Gemini (langue détectée) → contexte complet du cours au
 *   playhead gelé (chapitre, scène, beat, phrases déjà dites, tableau visible)
 *   → réponse pédagogique du LLM (segments + commandes LIVE) → validation
 *   scientifique → rendu RDKit/ELK → disposition dans les zones libres du
 *   tableau (sans recouvrir le cours) → synthèse vocale segment par segment.
 *
 * Les segments sont émis progressivement (`onProgress`) : le worker les publie
 * dans Supabase au fur et à mesure, et le navigateur peut commencer à jouer la
 * réponse pendant que la suite se prépare.
 */

export interface LiveTutorDeps {
  generator: Pick<LLMScriptGenerator, "generateLiveAnswer">
  voice: VoiceGenerationEngine
  store: AssetStore
  recognizer: Pick<VoiceRecognitionEngine, "recognize">
  now?: () => number
}

export interface LiveQuestionInput {
  lecture: CompiledLecture
  playheadMs: number
  questionText?: string
  questionAudioBase64?: string
  questionAudioMime?: string
  /** Commandes LIVE déjà archivées sur le tableau (visibles, couche live). */
  archivedLiveCommands?: CompiledBoardCommand[]
  /** Tag court pour préfixer les identifiants LIVE (unicité entre réponses). */
  idTag?: string
  preferredVoiceName?: string
}

export type LiveStage = "transcribing" | "thinking" | "speaking" | "finalizing"

export interface LiveTutorProgress {
  stage: LiveStage
  questionText?: string
  detectedLanguage?: string | null
  answerLanguage?: Language
  segment?: LiveAnswerSegment
  segments?: LiveAnswerSegment[]
  checkQuestion?: string | null
}

export interface LiveLatency {
  sttMs: number
  llmMs: number
  firstSegmentMs: number | null
  totalMs: number
}

export interface LiveAnswerResult {
  questionText: string
  detectedLanguage: string | null
  answerLanguage: Language
  segments: LiveAnswerSegment[]
  checkQuestion: string | null
  model: string
  context: InterruptionContext
  latency: LiveLatency
  warnings: string[]
}

function sanitizeTag(raw: string | undefined, nowMs: number): string {
  const cleaned = (raw ?? "").replace(/[^A-Za-z0-9]/g, "").toLowerCase().slice(0, 8)
  if (cleaned) return cleaned
  return `r${Math.floor(nowMs % 1_679_616_000).toString(36)}`
}

function clampBookmark(atMs: number, durationMs: number): number {
  return Math.max(0, Math.min(Math.max(0, durationMs - 1), Math.round(atMs)))
}

function remapTarget(id: string, idMap: Map<string, string>): string {
  return idMap.get(id) ?? id
}

function remapCommand(command: DraftBoardCommand, newId: string, idMap: Map<string, string>): DraftBoardCommand {
  const base = { ...command, id: newId, layer: "live" as const }
  switch (command.type) {
    case "CIRCLE":
    case "HIGHLIGHT":
      return {
        ...base,
        type: command.type,
        content: { ...command.content, targetCommandId: remapTarget(command.content.targetCommandId, idMap) },
      } as DraftBoardCommand
    case "ANNOTATION":
      return {
        ...base,
        type: "ANNOTATION",
        content: {
          ...command.content,
          targetCommandId: command.content.targetCommandId
            ? remapTarget(command.content.targetCommandId, idMap)
            : undefined,
        },
      } as DraftBoardCommand
    case "ERASE":
      return {
        ...base,
        type: "ERASE",
        content: {
          scope: command.content.scope ?? "live",
          targetCommandIds: command.content.targetCommandIds?.map((id) => remapTarget(id, idMap)),
        },
      } as DraftBoardCommand
    default:
      return base as DraftBoardCommand
  }
}

function referencedTargets(command: DraftBoardCommand): string[] {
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

export class LiveTutorEngine {
  private readonly deps: LiveTutorDeps
  private readonly now: () => number

  constructor(deps: LiveTutorDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
  }

  async answer(
    input: LiveQuestionInput,
    onProgress?: (progress: LiveTutorProgress) => void | Promise<void>,
  ): Promise<LiveAnswerResult> {
    const startedAt = this.now()
    const report = async (progress: LiveTutorProgress) => {
      if (!onProgress) return
      await onProgress(progress)
    }

    // 1) Transcription éventuelle (WAV PCM 16 bits mono 16 kHz).
    let questionText = (input.questionText ?? "").trim()
    let detectedLanguage: string | null = null
    let sttMs = 0
    if (input.questionAudioBase64) {
      await report({ stage: "transcribing" })
      const t0 = this.now()
      const recognition = await this.deps.recognizer.recognize({
        audioBase64: input.questionAudioBase64,
        courseLanguage: input.lecture.language,
        mimeType: input.questionAudioMime,
      })
      sttMs = Math.max(0, this.now() - t0)
      questionText = recognition.text.trim()
      detectedLanguage = recognition.language
    } else if (detectedLanguage === null && input.questionText) {
      // Langue détectée par heuristique dans LLMScriptGenerator.
      detectedLanguage = null
    }
    if (!questionText) throw new Error("Question vide : ni texte ni audio exploitable.")
    const languageHint = detectedLanguage ? baseLanguageFromLocale(detectedLanguage) : null

    // 2) Contexte d'interruption + réponse du LLM.
    await report({ stage: "thinking", questionText, detectedLanguage })
    const context = buildInterruptionContext(
      input.lecture,
      Math.max(0, Math.min(input.lecture.durationMs, input.playheadMs)),
      input.archivedLiveCommands ?? [],
    )
    const llmStart = this.now()
    const generated = await this.deps.generator.generateLiveAnswer({
      question: questionText,
      courseTitle: input.lecture.title,
      courseLanguage: input.lecture.language,
      level: input.lecture.level,
      context,
      questionLanguageHint: languageHint,
    })
    const llmMs = Math.max(0, this.now() - llmStart)
    const { draft, answerLanguage, model } = generated
    await report({ stage: "speaking", questionText, detectedLanguage, answerLanguage })

    // 3) Assets (RDKit/ELK) pour toutes les commandes LIVE de la réponse.
    const rawCommandsBySegment = draft.segments.map((segment) => segment.commands)
    const allRawCommands = rawCommandsBySegment.flat()
    const assets = await renderCommandAssets(allRawCommands, this.deps.store)

    // 4) Identifiants compilés uniques (préfixés) et remappage des cibles.
    const tag = sanitizeTag(input.idTag, startedAt)
    const idMap = new Map<string, string>()
    let nextId = 1
    for (const command of allRawCommands) {
      if (!idMap.has(command.id)) {
        idMap.set(command.id, `live-${tag}-${nextId}`)
        nextId += 1
      }
    }
    const remappedBySegment: DraftBoardCommand[][] = rawCommandsBySegment.map((commands) =>
      commands.map((command) => remapCommand(command, idMap.get(command.id)!, idMap)),
    )

    // 5) Disposition dans les zones libres du tableau (le cours est figé).
    const seedTracked: LayoutSeedTracked[] = context.board
      .filter((item): item is typeof item & { box: NonNullable<typeof item.box> } => item.box !== null)
      .map((item) => ({ commandId: item.id, box: item.box, layer: item.layer }))
    const orderedForLayout = remappedBySegment.flat()
    const plan = planBoardLayout(orderedForLayout, input.lecture.language, { seedTracked })
    const warnings: string[] = plan.warnings.map((warning) => `LIVE : ${warning}`)

    // 6) Synthèse vocale segment par segment, avec bookmarks réels.
    const cache = new AudioCacheManager(this.deps.store, this.deps.voice)
    const rate = clampVoiceRate(input.lecture.voice.rate)
    const pitch = clampVoicePitch(input.lecture.voice.pitch)
    const preferred =
      input.preferredVoiceName ??
      (answerLanguage === input.lecture.language ? input.lecture.voice.voiceName : undefined)
    const candidates = voiceCandidates(answerLanguage, preferred)
    const voiceIndex = { value: 0, fallbackUsed: false }

    const segments: LiveAnswerSegment[] = []
    const liveCommands: CompiledBoardCommand[] = []
    const triggerById = new Map<string, number>()
    let liveCursorMs = 0
    let firstSegmentMs: number | null = null

    for (let segmentIndex = 0; segmentIndex < draft.segments.length; segmentIndex += 1) {
      const rawSegment = draft.segments[segmentIndex]
      const remapped = remappedBySegment[segmentIndex]
      const startMark = `beat:seg-${segmentIndex}`
      const speech = sanitizeSpeechText(rawSegment.speech)
      const marked = {
        speech,
        startMark,
        cues: rawSegment.commands.map((command, commandIndex) => ({
          mark: commandMark(remapped[commandIndex].id),
          cue: command.cue,
        })),
      }
      const audio = await synthesizeMarkedSpeech({
        marked,
        language: answerLanguage,
        rate,
        pitch,
        candidates,
        voiceIndex,
        cache,
      })
      const durationMs = audio.speech.durationMs
      const maxAt = Math.max(0, durationMs - 1)

      // Bookmarks du segment (relatifs au début du segment audio).
      const segmentBookmarks: NarrationBookmark[] = audio.speech.bookmarks
        .map((bookmark) => {
          const atMs = clampBookmark(bookmark.atMs, durationMs)
          if (bookmark.mark === startMark) return { ...bookmark, atMs, kind: "beat" as const }
          if (bookmark.mark.startsWith("cmd:")) {
            return {
              ...bookmark,
              atMs,
              kind: "command" as const,
              commandId: bookmark.mark.slice(4),
            }
          }
          return { ...bookmark, atMs }
        })
        .sort((a, b) => a.atMs - b.atMs)

      // Horodatages absolus dans la couche LIVE (curseur cumulé des segments).
      for (const command of remapped) {
        const bookmark = segmentBookmarks.find((item) => item.kind === "command" && item.commandId === command.id)
        const localAt = clampBookmark(bookmark?.atMs ?? 0, durationMs)
        triggerById.set(command.id, liveCursorMs + localAt)
      }
      // Une cible est toujours déclenchée avant la commande qui la référence.
      for (const command of remapped) {
        const own = triggerById.get(command.id) ?? liveCursorMs
        let trigger = own
        for (const targetId of referencedTargets(command)) {
          const targetTrigger = triggerById.get(targetId)
          if (targetTrigger !== undefined && targetTrigger > trigger) trigger = targetTrigger
        }
        if (trigger !== own) triggerById.set(command.id, Math.min(liveCursorMs + maxAt, trigger))
      }

      const segmentAssets: LiveAnswerSegment["assets"] = { molecules: {}, pathways: {} }
      const segmentTriggers = [...new Set(
        remapped.map((command) => Math.round(triggerById.get(command.id) ?? liveCursorMs)),
      )].sort((a, b) => a - b)
      const segmentEndMs = liveCursorMs + durationMs
      const compiledSegmentCommands: CompiledBoardCommand[] = remapped.map((command, commandIndex) => {
        const rawCommand = rawSegment.commands[commandIndex]
        const placement = plan.placements.get(command.id)
        const position = placement
          ? { ...placement.position }
          : { x: command.position.x, y: command.position.y, w: command.position.w ?? 200, h: command.position.h ?? 80 }
        const box = placement?.box ? { ...placement.box } : null
        const defaultAnim = defaultAnimationFor(command.type)
        const ownTrigger = Math.round(triggerById.get(command.id) ?? liveCursorMs)
        const slotEnd = segmentTriggers.find((value) => value > ownTrigger) ?? segmentEndMs
        const resolvedAnimation = {
          type: command.animation?.type ?? defaultAnim.type,
          durationMs: animationDurationForSpeechSlot(slotEnd - ownTrigger, command.type),
        }
        const resolvedStyle = resolveBoardStyle(command.style, command.type, input.lecture.language)
        const { cue: _cue, layer: _layer, ...rest } = command
        void _cue
        void _layer
        const compiled: CompiledBoardCommand = {
          ...rest,
          layer: "live",
          position,
          box,
          triggerAtMs: Math.max(liveCursorMs, Math.round(triggerById.get(command.id) ?? liveCursorMs)),
          durationMs: resolvedAnimation.durationMs,
          resolvedStyle,
          resolvedAnimation,
        }
        const assetId = assets.assetIdByCommand.get(rawCommand.id)
        if (assetId) compiled.assetId = assetId
        if (command.type === "MOLECULE" && assets.molecules[rawCommand.id]) {
          segmentAssets.molecules[command.id] = assets.molecules[rawCommand.id]
        }
        if (command.type === "PATHWAY" && assets.pathways[rawCommand.id]) {
          segmentAssets.pathways[command.id] = assets.pathways[rawCommand.id]
        }
        return compiled
      })

      // Audio du segment stocké comme asset téléchargeable (URL signée par l'API).
      const stored = await this.deps.store.save({
        kind: "answer_audio",
        cacheKey: audio.cacheKey,
        bytes: audio.speech.audio,
        mimeType: "audio/wav",
        metadata: { durationMs, voiceName: audio.speech.voiceName, answerLanguage },
      })

      const segment: LiveAnswerSegment = {
        index: segmentIndex,
        kind: rawSegment.kind,
        transcript: speech,
        audioAssetId: stored.storagePath,
        audioDurationMs: durationMs,
        bookmarks: segmentBookmarks,
        commands: compiledSegmentCommands,
        assets: segmentAssets,
      }
      segments.push(segment)
      liveCommands.push(...compiledSegmentCommands)
      liveCursorMs += durationMs
      if (firstSegmentMs === null) firstSegmentMs = Math.max(0, this.now() - startedAt)
      await report({
        stage: "speaking",
        questionText,
        detectedLanguage,
        answerLanguage,
        segment,
      })
    }

    if (voiceIndex.fallbackUsed) {
      warnings.push(`Voix de repli utilisée pour la réponse : ${candidates[voiceIndex.value]?.voiceName ?? "?"}`)
    }
    const checkQuestion = draft.checkQuestion?.trim() ? draft.checkQuestion.trim() : null
    const totalMs = Math.max(0, this.now() - startedAt)
    await report({
      stage: "finalizing",
      questionText,
      detectedLanguage,
      answerLanguage,
      segments,
      checkQuestion,
    })

    return {
      questionText,
      detectedLanguage,
      answerLanguage,
      segments,
      checkQuestion,
      model,
      context,
      latency: { sttMs, llmMs, firstSegmentMs, totalMs },
      warnings,
    }
  }
}
