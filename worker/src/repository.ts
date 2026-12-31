import type { SupabaseClient } from "@supabase/supabase-js"
import type { CompiledLecture, LiveAnswerSegment } from "@/lib/live-tutor/contracts"

/**
 * Accès base de données du worker (clé service_role : contourne RLS).
 * Le worker ne fait jamais confiance au payload pour l'appartenance : les
 * identifiants viennent de la file `live_course_jobs` créée par les routes API
 * après vérification d'authentification et de propriété.
 */

export type WorkerJobKind = "prepare_course" | "answer_question"

export interface WorkerJob {
  id: string
  userId: string
  courseId: string
  kind: WorkerJobKind
  payload: Record<string, unknown>
  attempts: number
}

export interface CourseRecord {
  id: string
  userId: string
  sourceId: string | null
  title: string
  language: string
  level: string
  status: "preparing" | "ready" | "failed"
  lecture: unknown | null
  model: string | null
  error?: string | null
}

export interface SessionRecord {
  id: string
  userId: string
  courseId: string
  status: "active" | "ended"
  playheadMs: number
  archivedLive: unknown
}

export interface QuestionPatch {
  status?: "queued" | "transcribing" | "thinking" | "speaking" | "completed" | "failed"
  text?: string | null
  transcript?: string | null
  detectedLanguage?: string | null
  answerLanguage?: string | null
  segments?: LiveAnswerSegment[]
  checkQuestion?: string | null
  error?: string | null
  latency?: Record<string, number> | null
  completed?: boolean
}

export interface SessionEventInput {
  userId: string
  sessionId: string
  questionId?: string | null
  type: string
  payload: Record<string, unknown>
}

export interface JobPatch {
  step?: string
  percent?: number
  detail?: string | null
}

export interface WorkerRepository {
  claimJob(workerId: string): Promise<WorkerJob | null>
  heartbeat(jobId: string, workerId: string): Promise<void>
  updateJob(jobId: string, workerId: string, patch: JobPatch): Promise<void>
  completeJob(jobId: string, workerId: string): Promise<void>
  failJob(jobId: string, workerId: string, error: string): Promise<void>
  loadCourse(courseId: string): Promise<CourseRecord | null>
  markCourseReady(courseId: string, input: { lecture: CompiledLecture; model: string }): Promise<void>
  markCourseFailed(courseId: string, error: string): Promise<void>
  loadSession(sessionId: string): Promise<SessionRecord | null>
  updateQuestion(questionId: string, patch: QuestionPatch): Promise<void>
  insertEvent(input: SessionEventInput): Promise<void>
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
  return {}
}

export function mapJobRow(row: Record<string, unknown>): WorkerJob {
  const kind = row.kind === "answer_question" ? "answer_question" : "prepare_course"
  return {
    id: String(row.id),
    userId: String(row.user_id),
    courseId: String(row.course_id),
    kind,
    payload: asRecord(row.payload),
    attempts: Number(row.attempts ?? 0),
  }
}

export class SupabaseWorkerRepository implements WorkerRepository {
  private readonly client: SupabaseClient
  private readonly staleSeconds: number

  constructor(client: SupabaseClient, options: { staleSeconds?: number } = {}) {
    this.client = client
    this.staleSeconds = options.staleSeconds ?? 300
  }

  async claimJob(workerId: string): Promise<WorkerJob | null> {
    const { data, error } = await this.client.rpc("claim_live_course_job", {
      p_worker_id: workerId,
      p_stale_seconds: this.staleSeconds,
    })
    if (error) throw new Error(`Réservation de job impossible : ${error.message}`)
    const row = Array.isArray(data) ? data[0] : data
    if (!row) return null
    return mapJobRow(row as Record<string, unknown>)
  }

  async heartbeat(jobId: string, workerId: string): Promise<void> {
    const { error } = await this.client
      .from("live_course_jobs")
      .update({ locked_at: new Date().toISOString() })
      .eq("id", jobId)
      .eq("worker_id", workerId)
    if (error) throw new Error(`Verrou du job ${jobId} non prolongé : ${error.message}`)
  }

  async updateJob(jobId: string, workerId: string, patch: JobPatch): Promise<void> {
    const row: Record<string, unknown> = { locked_at: new Date().toISOString() }
    if (patch.step !== undefined) row.step = patch.step
    if (patch.percent !== undefined) row.percent = Math.max(0, Math.min(100, Math.round(patch.percent)))
    if (patch.detail !== undefined) row.detail = patch.detail
    const { error } = await this.client
      .from("live_course_jobs")
      .update(row)
      .eq("id", jobId)
      .eq("worker_id", workerId)
    if (error) throw new Error(`Progression du job ${jobId} non enregistrée : ${error.message}`)
  }

  async completeJob(jobId: string, workerId: string): Promise<void> {
    const { error } = await this.client
      .from("live_course_jobs")
      .update({
        status: "completed",
        step: "completed",
        percent: 100,
        error: null,
        completed_at: new Date().toISOString(),
        locked_at: null,
      })
      .eq("id", jobId)
      .eq("worker_id", workerId)
    if (error) throw new Error(`Clôture du job ${jobId} impossible : ${error.message}`)
  }

  async failJob(jobId: string, workerId: string, errorText: string): Promise<void> {
    const { error } = await this.client
      .from("live_course_jobs")
      .update({
        status: "failed",
        error: errorText.slice(0, 2000),
        completed_at: new Date().toISOString(),
        locked_at: null,
      })
      .eq("id", jobId)
      .eq("worker_id", workerId)
    if (error) throw new Error(`Échec du job ${jobId} non enregistré : ${error.message}`)
  }

  async loadCourse(courseId: string): Promise<CourseRecord | null> {
    const { data, error } = await this.client
      .from("live_courses")
      .select("id, user_id, source_id, title, language, level, status, lecture, model, error")
      .eq("id", courseId)
      .maybeSingle()
    if (error) throw new Error(`Lecture du cours ${courseId} impossible : ${error.message}`)
    if (!data) return null
    const row = data as Record<string, unknown>
    return {
      id: String(row.id),
      userId: String(row.user_id),
      sourceId: row.source_id ? String(row.source_id) : null,
      title: String(row.title),
      language: String(row.language),
      level: String(row.level),
      status: row.status as CourseRecord["status"],
      lecture: row.lecture ?? null,
      model: row.model ? String(row.model) : null,
      error: row.error ? String(row.error) : null,
    }
  }

  async markCourseReady(courseId: string, input: { lecture: CompiledLecture; model: string }): Promise<void> {
    const { data, error } = await this.client
      .from("live_courses")
      .update({
        status: "ready",
        lecture: input.lecture,
        duration_ms: Math.round(input.lecture.durationMs),
        voice_name: input.lecture.voice.voiceName,
        model: input.model,
        error: null,
      })
      .eq("id", courseId)
      .select("id")
    if (error) throw new Error(`Enregistrement du cours ${courseId} impossible : ${error.message}`)
    // Cours supprimé pendant la préparation : le job se termine sans erreur.
    if (!data || data.length === 0) {
      throw new Error("Le cours a été supprimé pendant sa préparation.")
    }
  }

  async markCourseFailed(courseId: string, errorText: string): Promise<void> {
    const { error } = await this.client
      .from("live_courses")
      .update({ status: "failed", error: errorText.slice(0, 2000) })
      .eq("id", courseId)
      .neq("status", "ready")
    if (error) throw new Error(`Échec du cours ${courseId} non enregistré : ${error.message}`)
  }

  async loadSession(sessionId: string): Promise<SessionRecord | null> {
    const { data, error } = await this.client
      .from("live_sessions")
      .select("id, user_id, course_id, status, playhead_ms, archived_live")
      .eq("id", sessionId)
      .maybeSingle()
    if (error) throw new Error(`Lecture de la session ${sessionId} impossible : ${error.message}`)
    if (!data) return null
    const row = data as Record<string, unknown>
    return {
      id: String(row.id),
      userId: String(row.user_id),
      courseId: String(row.course_id),
      status: row.status === "ended" ? "ended" : "active",
      playheadMs: Number(row.playhead_ms ?? 0),
      archivedLive: row.archived_live ?? [],
    }
  }

  async updateQuestion(questionId: string, patch: QuestionPatch): Promise<void> {
    const row: Record<string, unknown> = {}
    if (patch.status !== undefined) row.status = patch.status
    if (patch.text !== undefined) row.text = patch.text
    if (patch.transcript !== undefined) row.transcript = patch.transcript
    if (patch.detectedLanguage !== undefined) row.detected_language = patch.detectedLanguage
    if (patch.answerLanguage !== undefined) row.answer_language = patch.answerLanguage
    if (patch.segments !== undefined) row.segments = patch.segments
    if (patch.checkQuestion !== undefined) row.check_question = patch.checkQuestion
    if (patch.error !== undefined) row.error = patch.error
    if (patch.latency !== undefined) row.latency = patch.latency
    if (patch.completed) row.completed_at = new Date().toISOString()
    if (!Object.keys(row).length) return
    const { error } = await this.client.from("live_questions").update(row).eq("id", questionId)
    if (error) throw new Error(`Mise à jour de la question ${questionId} impossible : ${error.message}`)
  }

  async insertEvent(input: SessionEventInput): Promise<void> {
    const { error } = await this.client.from("live_session_events").insert({
      user_id: input.userId,
      session_id: input.sessionId,
      question_id: input.questionId ?? null,
      type: input.type,
      payload: input.payload,
    })
    if (error) throw new Error(`Événement de session non enregistré : ${error.message}`)
  }
}
