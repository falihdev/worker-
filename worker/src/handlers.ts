import { z } from "zod"
import {
  CompiledBoardCommandSchema,
  CompiledLectureSchema,
  LanguageSchema,
  SourceBlockSchema,
  SourceMaterialInputSchema,
  StudentLevelSchema,
  type CompiledBoardCommand,
  type CompiledLecture,
  type LiveAnswerSegment,
} from "@/lib/live-tutor/contracts"
import { CoursePreparationEngine } from "@/lib/live-tutor/server/course-preparation"
import { LiveTutorEngine } from "@/lib/live-tutor/server/live-tutor-engine"
import type { LLMJsonAttachment } from "@/lib/live-tutor/server/gemini"
import type { LLMScriptGenerator } from "@/lib/live-tutor/server/llm-script-generator"
import { sha256Hex } from "@/lib/live-tutor/hash"
import type { AssetStore } from "@/lib/live-tutor/server/asset-store"
import type { VoiceGenerationEngine } from "@/lib/live-tutor/server/voice-generation"
import type { VoiceRecognitionEngine } from "@/lib/live-tutor/server/voice-recognition"
import { errorMessage, type WorkerLogger } from "./logger"
import type { WorkerJob, WorkerRepository } from "./repository"

/**
 * Exécution des jobs du worker, indépendante de Supabase et du réseau :
 * les handlers reçoivent un `WorkerRepository` et les moteurs, ce qui permet
 * de les tester avec un dépôt mémoire (voir `handlers.test.ts`).
 *
 * Chaque job est pris dans la file par `claim_live_course_job` (SKIP LOCKED).
 * Les mises à jour de progression sont publiées dans `live_course_jobs` /
 * `live_questions` / `live_courses` : le navigateur les suit par Realtime
 * (et par sondage de secours).
 */

export const PrepareJobPayloadSchema = z
  .object({
    sourceId: z.string().min(1).max(64).optional(),
    courseId: z.string().min(1).max(64),
    title: z.string().min(2).max(160),
    language: LanguageSchema,
    level: StudentLevelSchema,
    blocks: z.array(SourceBlockSchema).max(12).default([]),
    materials: z.array(SourceMaterialInputSchema).max(80).optional(),
    voiceRate: z.number().min(-30).max(40).optional(),
    voicePitch: z.number().min(-20).max(20).optional(),
    preferredVoiceName: z.string().min(1).max(120).optional(),
  })
  .refine((value) => value.blocks.length > 0 || (value.materials?.length ?? 0) > 0, {
    message: "Au moins un bloc de texte ou une pièce jointe est requis",
    path: ["blocks"],
  })
export type PrepareJobPayload = z.infer<typeof PrepareJobPayloadSchema>

export const AnswerJobPayloadSchema = z.object({
  questionId: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(64),
  courseId: z.string().min(1).max(64),
  text: z.string().max(1500).nullable().optional(),
  audioBase64: z.string().max(8_000_000).nullable().optional(),
  audioMime: z.string().max(80).nullable().optional(),
  snapshot: z
    .object({
      playheadMs: z.number().min(0),
      chunkId: z.string().max(80).nullable().optional(),
      beatId: z.string().max(80).nullable().optional(),
    })
    .default({ playheadMs: 0 }),
  idTag: z.string().max(24).optional(),
})
export type AnswerJobPayload = z.infer<typeof AnswerJobPayloadSchema>

export type JobOutcome =
  | { ok: true; jobId: string; kind: WorkerJob["kind"] }
  | { ok: false; jobId: string; kind: WorkerJob["kind"]; error: string }

export interface PrepareJobDeps {
  repo: WorkerRepository
  generator: Pick<LLMScriptGenerator, "generateScript"> &
    Partial<Pick<LLMScriptGenerator, "releaseAttachments">>
  voice: VoiceGenerationEngine
  store: AssetStore
  logger: WorkerLogger
  now?: () => Date
}

export interface AnswerJobDeps {
  repo: WorkerRepository
  liveEngine: Pick<LiveTutorEngine, "answer">
  voice: VoiceGenerationEngine
  recognizer: Pick<VoiceRecognitionEngine, "recognize"> & Partial<Pick<VoiceRecognitionEngine, "isConfigured">>
  store: AssetStore
  logger: WorkerLogger
}

export const GEMINI_TTS_NOT_CONFIGURED =
  "La synthèse vocale n'est pas configurée sur le serveur de traitement."
export const GEMINI_STT_NOT_CONFIGURED =
  "La reconnaissance vocale n'est pas configurée sur le serveur de traitement."

function errorText(error: unknown): string {
  const message = errorMessage(error)
  return message.length > 2000 ? `${message.slice(0, 1997)}...` : message
}

/** Sérialise les mises à jour de progression (le worker peut en émettre plusieurs par seconde). */
function createProgressWriter(repo: WorkerRepository, jobId: string, workerId: string, logger: WorkerLogger) {
  let lastStep = ""
  let lastPercent = -1
  let lastDetail = ""
  return async (progress: { step: string; percent: number; detail?: string }) => {
    const percent = Math.round(progress.percent)
    const detail = progress.detail ?? ""
    if (progress.step === lastStep && percent === lastPercent && detail === lastDetail) return
    lastStep = progress.step
    lastPercent = percent
    lastDetail = detail
    try {
      await repo.updateJob(jobId, workerId, { step: progress.step, percent, detail: detail || null })
    } catch (error) {
      logger.warn("Progression du job non enregistrée", { jobId, error: errorText(error) })
    }
  }
}

async function finishJobFailed(
  repo: WorkerRepository,
  jobId: string,
  workerId: string,
  error: string,
  logger: WorkerLogger,
) {
  try {
    await repo.failJob(jobId, workerId, error)
  } catch (failure) {
    logger.error("Impossible de marquer le job en échec", { jobId, error: errorText(failure) })
  }
}

export async function runPrepareJob(
  job: WorkerJob,
  workerId: string,
  deps: PrepareJobDeps,
): Promise<JobOutcome> {
  let payload: PrepareJobPayload | null = null
  try {
    payload = PrepareJobPayloadSchema.parse(job.payload)
    if (!deps.voice.isConfigured()) throw new Error(GEMINI_TTS_NOT_CONFIGURED)

    const writeProgress = createProgressWriter(deps.repo, job.id, workerId, deps.logger)
    await writeProgress({ step: "queued", percent: 1, detail: "Préparation du cours…" })

    try {
      // Téléchargement du matériel importé depuis Storage, puis vérification
      // d'intégrité avant transmission à la Files API de Gemini.
      const attachments: LLMJsonAttachment[] = []
      const materials = (payload.materials ?? []).map((material, index) => ({
        ...material,
        id: `m${index + 1}`,
      }))
      if (materials.length) {
        await writeProgress({
          step: "reading_materials",
          percent: 3,
          detail: `Lecture de ${materials.length} pièce(s) jointe(s)…`,
        })
        for (const material of materials) {
          const bytes = await deps.store.download(material.storagePath)
          if (bytes.byteLength !== material.sizeBytes) {
            throw new Error(`Taille incorrecte pour ${material.name} : attendu ${material.sizeBytes}, reçu ${bytes.byteLength}.`)
          }
          const digest = await sha256Hex(bytes)
          if (digest.toLowerCase() !== material.sha256.toLowerCase()) {
            throw new Error(`Empreinte SHA-256 incorrecte pour ${material.name}.`)
          }
          attachments.push({ name: material.name, mimeType: material.mimeType, bytes })
        }
      }

      const engine = new CoursePreparationEngine({
        generator: deps.generator,
        voice: deps.voice,
        store: deps.store,
        now: deps.now,
        onProgress: (progress) => writeProgress(progress),
      })

      const result = await engine.prepare({
        title: payload.title,
        language: payload.language,
        level: payload.level,
        blocks: payload.blocks,
        ...(materials.length ? { materials } : {}),
        ...(attachments.length ? { attachments } : {}),
        voiceRate: payload.voiceRate,
        voicePitch: payload.voicePitch,
        preferredVoiceName: payload.preferredVoiceName,
      })

      await deps.repo.markCourseReady(payload.courseId, { lecture: result.lecture, model: result.model })
      await deps.repo.completeJob(job.id, workerId)
      deps.logger.info("Cours compilé", {
        jobId: job.id,
        courseId: payload.courseId,
        chunks: result.lecture.chunks.length,
        durationMs: result.lecture.durationMs,
        model: result.model,
        repaired: result.repaired,
        materials: materials.length,
      })
      return { ok: true, jobId: job.id, kind: job.kind }
    } finally {
      // Fichiers Files API supprimés en cas de succès comme d'échec.
      try {
        await deps.generator.releaseAttachments?.()
      } catch (error) {
        deps.logger.warn("Nettoyage des pièces jointes Gemini impossible", { jobId: job.id, error: errorText(error) })
      }
    }
  } catch (error) {
    const message = errorText(error)
    if (payload) {
      try {
        await deps.repo.markCourseFailed(payload.courseId, message)
      } catch (failure) {
        deps.logger.error("Impossible de marquer le cours en échec", {
          jobId: job.id,
          error: errorText(failure),
        })
      }
    }
    await finishJobFailed(deps.repo, job.id, workerId, message, deps.logger)
    deps.logger.error("Échec de la préparation du cours", { jobId: job.id, error: message })
    return { ok: false, jobId: job.id, kind: job.kind, error: message }
  }
}

export function parseArchivedLiveCommands(raw: unknown): CompiledBoardCommand[] {
  if (!Array.isArray(raw)) return []
  const commands: CompiledBoardCommand[] = []
  for (const item of raw) {
    const parsed = CompiledBoardCommandSchema.safeParse(item)
    if (!parsed.success) continue
    // Seules les annotations LIVE non-ERASE peuvent être archivées sur le tableau.
    if (parsed.data.layer !== "live" || parsed.data.type === "ERASE") continue
    commands.push(parsed.data)
  }
  return commands.slice(-60)
}

export async function runAnswerJob(
  job: WorkerJob,
  workerId: string,
  deps: AnswerJobDeps,
): Promise<JobOutcome> {
  let payload: AnswerJobPayload | null = null
  const safeUpdateQuestion = async (questionId: string, patch: Parameters<WorkerRepository["updateQuestion"]>[1]) => {
    try {
      await deps.repo.updateQuestion(questionId, patch)
    } catch (error) {
      deps.logger.warn("Mise à jour de la question non enregistrée", { jobId: job.id, error: errorText(error) })
    }
  }

  try {
    payload = AnswerJobPayloadSchema.parse(job.payload)
    if (!deps.voice.isConfigured()) throw new Error(GEMINI_TTS_NOT_CONFIGURED)

    const trimmedText = payload.text?.trim() ?? ""
    const hasAudio = Boolean(payload.audioBase64)
    if (!trimmedText && !hasAudio) throw new Error("Question vide : ni texte ni audio exploitable.")
    if (hasAudio && deps.recognizer.isConfigured && !deps.recognizer.isConfigured()) {
      throw new Error(GEMINI_STT_NOT_CONFIGURED)
    }

    const course = await deps.repo.loadCourse(payload.courseId)
    if (!course) throw new Error("Cours introuvable pour cette question LIVE.")
    if (course.status !== "ready" || !course.lecture) {
      throw new Error("Le cours n'est pas encore prêt : impossible de répondre à la question.")
    }
    let lecture: CompiledLecture
    try {
      lecture = CompiledLectureSchema.parse(course.lecture)
    } catch (error) {
      throw new Error(`Manifeste de cours invalide : ${errorMessage(error)}`)
    }

    const session = await deps.repo.loadSession(payload.sessionId)
    const archivedLiveCommands = parseArchivedLiveCommands(session?.archivedLive)

    await safeUpdateQuestion(payload.questionId, {
      status: hasAudio ? "transcribing" : "thinking",
      text: trimmedText || null,
      transcript: trimmedText || null,
    })
    await deps.repo.updateJob(job.id, workerId, {
      step: hasAudio ? "transcribing" : "thinking",
      percent: 10,
      detail: hasAudio ? "Transcription de la question…" : "Analyse de la question…",
    })

    const segments: LiveAnswerSegment[] = []
    let lastStage = ""

    const result = await deps.liveEngine.answer(
      {
        lecture,
        playheadMs: Math.max(0, Math.min(lecture.durationMs, payload.snapshot.playheadMs)),
        questionText: trimmedText || undefined,
        questionAudioBase64: payload.audioBase64 ?? undefined,
        questionAudioMime: payload.audioMime ?? undefined,
        archivedLiveCommands,
        idTag: payload.idTag,
      },
      async (progress) => {
        const questionText = progress.questionText?.trim()
        if (progress.stage === "transcribing") {
          if (lastStage !== "transcribing") {
            lastStage = "transcribing"
            await safeUpdateQuestion(payload!.questionId, { status: "transcribing" })
            await deps.repo
              .updateJob(job.id, workerId, { step: "transcribing", percent: 15, detail: "Transcription de la question…" })
              .catch(() => undefined)
          }
          return
        }
        if (progress.stage === "thinking") {
          if (lastStage !== "thinking") {
            lastStage = "thinking"
            await safeUpdateQuestion(payload!.questionId, {
              status: "thinking",
              ...(questionText ? { text: questionText, transcript: questionText } : {}),
              ...(progress.detectedLanguage !== undefined
                ? { detectedLanguage: progress.detectedLanguage }
                : {}),
            })
            await deps.repo
              .updateJob(job.id, workerId, {
                step: "thinking",
                percent: 35,
                detail: "Recherche de la réponse pédagogique…",
              })
              .catch(() => undefined)
          }
          return
        }
        if (progress.stage === "speaking") {
          if (progress.segment) {
            segments.push(progress.segment)
            const percent = Math.min(92, 55 + segments.length * 12)
            await safeUpdateQuestion(payload!.questionId, {
              status: "speaking",
              segments: [...segments],
              ...(questionText ? { text: questionText, transcript: questionText } : {}),
              ...(progress.detectedLanguage !== undefined
                ? { detectedLanguage: progress.detectedLanguage }
                : {}),
              ...(progress.answerLanguage ? { answerLanguage: progress.answerLanguage } : {}),
            })
            await deps.repo
              .updateJob(job.id, workerId, {
                step: "speaking",
                percent,
                detail: `Réponse vocale prête (${segments.length} segment${segments.length > 1 ? "s" : ""})`,
              })
              .catch(() => undefined)
          } else if (lastStage !== "speaking") {
            lastStage = "speaking"
            await safeUpdateQuestion(payload!.questionId, {
              status: "speaking",
              ...(questionText ? { text: questionText, transcript: questionText } : {}),
              ...(progress.detectedLanguage !== undefined
                ? { detectedLanguage: progress.detectedLanguage }
                : {}),
              ...(progress.answerLanguage ? { answerLanguage: progress.answerLanguage } : {}),
            })
            await deps.repo
              .updateJob(job.id, workerId, { step: "speaking", percent: 55, detail: "Synthèse vocale de la réponse…" })
              .catch(() => undefined)
          }
          return
        }
        if (progress.stage === "finalizing") {
          await safeUpdateQuestion(payload!.questionId, {
            status: "speaking",
            segments: progress.segments ?? segments,
            checkQuestion: progress.checkQuestion ?? null,
            ...(questionText ? { text: questionText, transcript: questionText } : {}),
            ...(progress.detectedLanguage !== undefined
              ? { detectedLanguage: progress.detectedLanguage }
              : {}),
            ...(progress.answerLanguage ? { answerLanguage: progress.answerLanguage } : {}),
          })
          await deps.repo
            .updateJob(job.id, workerId, { step: "compiling", percent: 96, detail: "Finalisation de la réponse…" })
            .catch(() => undefined)
        }
      },
    )
    const latency: Record<string, number> = {
      sttMs: Math.round(result.latency.sttMs),
      llmMs: Math.round(result.latency.llmMs),
      totalMs: Math.round(result.latency.totalMs),
    }
    if (result.latency.firstSegmentMs !== null) latency.firstSegmentMs = Math.round(result.latency.firstSegmentMs)

    await deps.repo.updateQuestion(payload.questionId, {
      status: "completed",
      text: result.questionText,
      transcript: result.questionText,
      detectedLanguage: result.detectedLanguage,
      answerLanguage: result.answerLanguage,
      segments: result.segments,
      checkQuestion: result.checkQuestion,
      error: null,
      latency,
      completed: true,
    })
    await deps.repo.completeJob(job.id, workerId)
    await deps.repo
      .insertEvent({
        userId: course.userId,
        sessionId: payload.sessionId,
        questionId: payload.questionId,
        type: "answer_completed",
        payload: {
          segments: result.segments.length,
          answerLanguage: result.answerLanguage,
          totalMs: latency.totalMs,
          warnings: result.warnings,
        },
      })
      .catch((error) => {
        deps.logger.warn("Événement answer_completed non enregistré", { jobId: job.id, error: errorText(error) })
      })
    deps.logger.info("Réponse LIVE produite", {
      jobId: job.id,
      questionId: payload.questionId,
      segments: result.segments.length,
      answerLanguage: result.answerLanguage,
      totalMs: latency.totalMs,
    })
    return { ok: true, jobId: job.id, kind: job.kind }
  } catch (error) {
    const message = errorText(error)
    if (payload) {
      await safeUpdateQuestion(payload.questionId, { status: "failed", error: message, completed: true })
      const session = await deps.repo.loadSession(payload.sessionId).catch(() => null)
      if (session) {
        await deps.repo
          .insertEvent({
            userId: session.userId,
            sessionId: payload.sessionId,
            questionId: payload.questionId,
            type: "answer_failed",
            payload: { error: message },
          })
          .catch(() => undefined)
      }
    }
    await finishJobFailed(deps.repo, job.id, workerId, message, deps.logger)
    deps.logger.error("Échec de la réponse LIVE", { jobId: job.id, error: message })
    return { ok: false, jobId: job.id, kind: job.kind, error: message }
  }
}
