import { NextResponse } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import {
  CompiledBoardCommandSchema,
  LiveAnswerSegmentSchema,
  LiveAssetsBundleSchema,
  type CompiledBoardCommand,
  type CompiledLecture,
  type CourseSummary,
  type HydratedLecture,
  type JobProgress,
  type LiveAssetsBundle,
  type LiveTutorConfig,
  type QuestionView,
  type SignedAnswerSegment,
} from "../contracts"
import { createClient } from "@/lib/supabase/server"
import { requireTutorUserId, tutorHasPremiumAccess } from "@/lib/tutor-server"
import { geminiApiKeys } from "./gemini"
import { createLiveAdminClient, SupabaseAssetStore, type AssetStore } from "./asset-store"
import { getWorkerConfig, probeWorker } from "./worker-client"

/**
 * Helpers des routes API `/api/live-tutor/*` (côté Next.js uniquement).
 *
 * Authentification : `requireTutorUserId` (session Supabase). Propriété : chaque
 * requête filtre sur `user_id = auth.uid()` avec le client Supabase de
 * l'utilisateur (RLS). Le client `service_role` n'est utilisé que pour signer
 * les URLs des assets (bucket privé) après vérification de propriété.
 */

/** Durée de validité des URLs signées (6 h) : un cours peut être long. */
export const SIGNED_URL_TTL_SECONDS = 6 * 60 * 60

export type UserSupabase = SupabaseClient

/** Client Supabase de l'utilisateur, non typé pour les tables `live_*`. */
export async function getUserDb(): Promise<UserSupabase> {
  const supabase = await createClient()
  return supabase as unknown as SupabaseClient
}

export function jsonError(error: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ error, ...(extra ?? {}) }, { status })
}

const LIVE_PUBLIC_BRAND_RE =
  /gemini|googleapis|generativelanguage|x-goog|deepmind|ai\s*studio|vertex\s*ai|\bgoogle\b/i

const DEFAULT_PUBLIC_ERROR = "Le service de traitement est temporairement indisponible. Réessaie dans un instant."

/** Empêche toute mention du fournisseur d'IA dans les messages renvoyés au navigateur. */
export function sanitizeLiveTutorPublicText(raw: unknown, fallback: string): string {
  if (typeof raw !== "string" || !raw.trim() || LIVE_PUBLIC_BRAND_RE.test(raw)) return fallback
  return raw
}

export type RequireLiveUserResult =
  | { userId: string; error: null }
  | { userId: null; error: NextResponse }

export async function requireLiveUser(): Promise<RequireLiveUserResult> {
  return requireTutorUserId()
}

export async function requireLivePremium(userId: string): Promise<NextResponse | null> {
  const premium = await tutorHasPremiumAccess(userId)
  if (!premium) return jsonError("premium-required", 403)
  return null
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = (await request.json()) as unknown
    if (!body || typeof body !== "object" || Array.isArray(body)) return null
    return body as Record<string, unknown>
  } catch {
    return null
  }
}

export function isMissingSchemaError(error: unknown): boolean {
  const record = (error ?? {}) as { code?: string; message?: string; details?: string }
  const text = `${record.message ?? ""} ${record.details ?? ""}`.toLowerCase()
  if (record.code === "42P01" || record.code === "PGRST205" || record.code === "PGRST202") return true
  return (
    text.includes("could not find the table") ||
    text.includes("does not exist") ||
    text.includes("schema cache")
  )
}

/** Transforme une erreur Supabase en réponse JSON (503 si la migration SQL manque). */
export function routeError(error: unknown, context: string) {
  const record = (error ?? {}) as { message?: string; code?: string }
  const message = record.message ?? (error instanceof Error ? error.message : String(error))
  console.error(`[live-tutor] ${context}:`, message)
  if (isMissingSchemaError(error)) {
    return jsonError("schema-missing", 503, {
      detail: "Exécutez supabase/live-tutor.sql dans l'éditeur SQL Supabase.",
    })
  }
  return jsonError("internal-error", 500, {
    detail: sanitizeLiveTutorPublicText(message.slice(0, 300), "Une erreur interne est survenue."),
  })
}

/** Store d'assets (service_role) ou null si Supabase Storage n'est pas configuré. */
export function createAssetStoreOrNull(): AssetStore | null {
  try {
    return new SupabaseAssetStore(createLiveAdminClient())
  } catch (error) {
    console.warn("[live-tutor] Stockage d'assets indisponible :", error instanceof Error ? error.message : error)
    return null
  }
}

export async function hydrateLecture(
  lecture: CompiledLecture,
  store: AssetStore | null,
): Promise<HydratedLecture> {
  const audioUrls: Record<string, string> = {}
  const imageUrls: Record<string, string> = {}
  if (store) {
    const audioKeys = Object.keys(lecture.assets.audio)
    await Promise.all(
      audioKeys.map(async (storagePath) => {
        try {
          audioUrls[storagePath] = await store.signedUrl(storagePath, SIGNED_URL_TTL_SECONDS)
        } catch (error) {
          console.warn(
            `[live-tutor] URL audio impossible pour ${storagePath}:`,
            error instanceof Error ? error.message : error,
          )
        }
      }),
    )
    const imageKeys = Object.keys(lecture.assets.images)
    await Promise.all(
      imageKeys.map(async (key) => {
        try {
          const storagePath = key.includes("/") ? key : (await store.findById(key))?.storagePath
          if (storagePath) imageUrls[key] = await store.signedUrl(storagePath, SIGNED_URL_TTL_SECONDS)
        } catch (error) {
          console.warn(
            `[live-tutor] URL image impossible pour ${key}:`,
            error instanceof Error ? error.message : error,
          )
        }
      }),
    )
  }
  return { ...lecture, media: { audioUrls, imageUrls } }
}

export interface QuestionLatencyView {
  sttMs?: number
  llmMs?: number
  firstSegmentMs?: number
  totalMs?: number
}

function parseLatency(raw: unknown): QuestionLatencyView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const result: QuestionLatencyView = {}
  for (const key of ["sttMs", "llmMs", "firstSegmentMs", "totalMs"] as const) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value)) result[key] = value
  }
  return Object.keys(result).length ? result : null
}

export async function mapQuestionRow(
  row: Record<string, unknown>,
  store: AssetStore | null,
): Promise<QuestionView> {
  const rawSegments = Array.isArray(row.segments) ? row.segments : []
  const segments: SignedAnswerSegment[] = []
  const urlCache = new Map<string, string>()
  for (const raw of rawSegments) {
    const parsed = LiveAnswerSegmentSchema.safeParse(raw)
    if (!parsed.success) continue
    let audioUrl = ""
    if (store) {
      const assetId = parsed.data.audioAssetId
      let cached = urlCache.get(assetId)
      if (cached === undefined) {
        try {
          cached = await store.signedUrl(assetId, SIGNED_URL_TTL_SECONDS)
        } catch (error) {
          console.warn(
            `[live-tutor] URL de réponse impossible pour ${assetId}:`,
            error instanceof Error ? error.message : error,
          )
          cached = ""
        }
        urlCache.set(assetId, cached)
      }
      audioUrl = cached
    }
    segments.push({ ...parsed.data, audioUrl })
  }
  segments.sort((a, b) => a.index - b.index)
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    courseId: String(row.course_id),
    text: typeof row.text === "string" && row.text ? row.text : null,
    transcript: typeof row.transcript === "string" && row.transcript ? row.transcript : null,
    detectedLanguage: typeof row.detected_language === "string" && row.detected_language ? row.detected_language : null,
    status: row.status as QuestionView["status"],
    segments,
    checkQuestion: typeof row.check_question === "string" && row.check_question ? row.check_question : null,
    error: row.error ? sanitizeLiveTutorPublicText(row.error, DEFAULT_PUBLIC_ERROR) : null,
    createdAt: String(row.created_at),
    latency: parseLatency(row.latency),
  }
}

export function mapJobProgress(job: Record<string, unknown> | null | undefined): JobProgress | null {
  if (!job) return null
  const step = typeof job.step === "string" ? job.step : "queued"
  const percent = Number(job.percent ?? 0)
  const detail = job.detail
    ? sanitizeLiveTutorPublicText(job.detail, "Préparation du cours en cours…")
    : undefined
  return {
    step,
    percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0,
    ...(detail ? { detail } : {}),
  }
}

export function mapCourseSummary(
  row: Record<string, unknown>,
  job?: Record<string, unknown> | null,
): CourseSummary {
  const summary: CourseSummary = {
    id: String(row.id),
    sourceId: String(row.source_id ?? ""),
    title: String(row.title ?? "Cours"),
    language: row.language as CourseSummary["language"],
    level: row.level as CourseSummary["level"],
    status: (row.status as CourseSummary["status"]) ?? "preparing",
    durationMs: Number(row.duration_ms ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    error: row.error ? sanitizeLiveTutorPublicText(row.error, DEFAULT_PUBLIC_ERROR) : null,
    latestJobId: typeof row.latest_job_id === "string" ? row.latest_job_id : null,
    progress: mapJobProgress(job),
  }
  return summary
}

export interface SessionView {
  id: string
  courseId: string
  status: "active" | "ended"
  playheadMs: number
  chapterId: string | null
  sceneId: string | null
  beatId: string | null
  playbackRate: number
  archivedLive: CompiledBoardCommand[]
  /** Assets (molécules, voies) des annotations LIVE archivées, persistés avec la session. */
  liveAssets: LiveAssetsBundle
  activeQuestionId: string | null
  createdAt: string
  updatedAt: string
}

const EMPTY_LIVE_ASSETS: LiveAssetsBundle = { molecules: {}, pathways: {} }

/** Ne conserve que les assets référencés par des commandes LIVE archivées. */
export function pruneLiveAssets(
  bundle: LiveAssetsBundle,
  commandIds: Iterable<string>,
): LiveAssetsBundle {
  const keep = new Set(commandIds)
  const molecules: LiveAssetsBundle["molecules"] = {}
  const pathways: LiveAssetsBundle["pathways"] = {}
  for (const [id, asset] of Object.entries(bundle.molecules)) {
    if (keep.has(id)) molecules[id] = asset
  }
  for (const [id, asset] of Object.entries(bundle.pathways)) {
    if (keep.has(id)) pathways[id] = asset
  }
  return { molecules, pathways }
}

export function mapSessionRow(row: Record<string, unknown>): SessionView {
  const rate = Number(row.playback_rate ?? 1)
  const archivedRaw = Array.isArray(row.archived_live) ? row.archived_live : []
  const archivedLive: CompiledBoardCommand[] = []
  for (const item of archivedRaw) {
    const parsed = CompiledBoardCommandSchema.safeParse(item)
    if (parsed.success && parsed.data.layer === "live" && parsed.data.type !== "ERASE") {
      archivedLive.push(parsed.data)
    }
  }
  let liveAssets: LiveAssetsBundle = EMPTY_LIVE_ASSETS
  const snapshot =
    row.live_snapshot && typeof row.live_snapshot === "object" && !Array.isArray(row.live_snapshot)
      ? (row.live_snapshot as Record<string, unknown>)
      : null
  if (snapshot && snapshot.liveAssets) {
    const parsedAssets = LiveAssetsBundleSchema.safeParse(snapshot.liveAssets)
    if (parsedAssets.success && archivedLive.length) {
      liveAssets = pruneLiveAssets(
        parsedAssets.data,
        archivedLive.map((command) => command.id),
      )
    }
  }
  return {
    id: String(row.id),
    courseId: String(row.course_id),
    status: row.status === "ended" ? "ended" : "active",
    playheadMs: Number(row.playhead_ms ?? 0),
    chapterId: typeof row.chapter_id === "string" ? row.chapter_id : null,
    sceneId: typeof row.scene_id === "string" ? row.scene_id : null,
    beatId: typeof row.beat_id === "string" ? row.beat_id : null,
    playbackRate: Number.isFinite(rate) ? rate : 1,
    archivedLive,
    liveAssets,
    activeQuestionId: typeof row.active_question_id === "string" ? row.active_question_id : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

/** Configuration affichée au client (aucun secret n'est renvoyé). */
export async function getLiveTutorConfig(): Promise<LiveTutorConfig> {
  const worker = await probeWorker()
  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "").trim()
  const supabaseSecret = (process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim()
  return {
    worker: { configured: worker.configured || getWorkerConfig().configured, reachable: worker.reachable },
    voice: { configured: geminiApiKeys().length > 0 },
    storage: { configured: Boolean(supabaseUrl && supabaseSecret) },
  }
}

/** Extrait les commandes LIVE archivées valides d'un snapshot de session. */
export function parseArchivedLive(raw: unknown): CompiledBoardCommand[] {
  if (!Array.isArray(raw)) return []
  const result: CompiledBoardCommand[] = []
  for (const item of raw) {
    const parsed = CompiledBoardCommandSchema.safeParse(item)
    if (parsed.success && parsed.data.layer === "live" && parsed.data.type !== "ERASE") {
      result.push(parsed.data)
    }
  }
  return result.slice(-60)
}

export function generateIdTag(): string {
  const bytes = new Uint8Array(4)
  crypto.getRandomValues(bytes)
  return `q${Array.from(bytes)
    .map((byte) => byte.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 8)}`
}
