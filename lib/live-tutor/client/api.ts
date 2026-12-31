import { sha256Hex } from "../hash"
import type {
  CompiledBoardCommand,
  CourseSummary,
  HydratedLecture,
  JobProgress,
  LiveAssetsBundle,
  LiveTutorConfig,
  QuestionView,
  SourceMaterialInput,
} from "../contracts"

/**
 * Client HTTP typé du Medical AI Live Tutor (navigateur uniquement).
 * Toutes les routes sont authentifiées par cookie de session Supabase.
 */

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
  liveAssets: LiveAssetsBundle
  activeQuestionId: string | null
  createdAt: string
  updatedAt: string
}

export interface CourseJobView {
  id: string
  status: string
  step: string
  percent: number
  detail: string | null
  error: string | null
  updatedAt: string | null
  progress: JobProgress | null
}

export interface CourseDetailResponse {
  course: CourseSummary
  lecture: HydratedLecture | null
  job: CourseJobView | null
  session: SessionView | null
}

export interface SourceSummary {
  id: string
  title: string
  language: string
  level: string
  createdAt: string
  blockCount: number
  materialCount?: number
  charCount: number
  voiceRate: number
  voicePitch: number
}

export interface CreateSourceInput {
  title: string
  language: "fr" | "ar" | "en"
  level: "L1" | "L2" | "L3" | "M1" | "M2"
  blocks: Array<{ label: string; page?: number; text: string }>
  materials?: SourceMaterialInput[]
  voiceRate?: number
  voicePitch?: number
}

export interface AskQuestionInput {
  text?: string
  audioBase64?: string
  audioMime?: string
  snapshot?: { playheadMs: number; chunkId?: string | null; beatId?: string | null }
}

export interface PatchSessionInput {
  playheadMs: number
  chapterId?: string | null
  sceneId?: string | null
  beatId?: string | null
  playbackRate?: number
  liveSnapshot?: Record<string, unknown>
  status?: "active" | "ended"
}

export class LiveTutorApiError extends Error {
  readonly code: string
  readonly status: number
  readonly detail?: string
  constructor(code: string, status: number, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "LiveTutorApiError"
    this.code = code
    this.status = status
    this.detail = detail
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
        ...(init?.headers ?? {}),
      },
    })
  } catch {
    throw new LiveTutorApiError("network-error", 0, "Connexion au serveur impossible.")
  }
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!response.ok) {
    const code = typeof data?.error === "string" ? data.error : `http-${response.status}`
    const detail = typeof data?.detail === "string" ? data.detail : undefined
    throw new LiveTutorApiError(code, response.status, detail)
  }
  return (data ?? {}) as T
}

const ERROR_LABELS: Record<string, string> = {
  "network-error": "Connexion au serveur impossible. Vérifiez votre réseau puis réessayez.",
  unauthorized: "Votre session a expiré. Reconnectez-vous pour continuer.",
  "premium-required": "Le Medical AI Live Tutor nécessite un abonnement actif au Tuteur IA.",
  "schema-missing": "La base du Live Tutor n'est pas initialisée : exécutez supabase/live-tutor.sql.",
  "internal-error": "Une erreur serveur est survenue. Réessayez dans un instant.",
  "not-found": "Cet élément n'existe plus (ou ne vous appartient pas).",
  "bad-request": "Requête invalide.",
  "validation-error": "Les données envoyées sont invalides.",
  "source-too-large": "Le cours dépasse 160 000 caractères : découpez-le en plusieurs imports.",
  "empty-source": "Ajoutez au moins un bloc de texte exploitable.",
  "course-not-ready": "Le cours n'est pas encore prêt : attendez la fin de sa préparation.",
  "session-ended": "Cette session de lecture est terminée. Rouvrez le cours pour continuer.",
  "question-in-progress": "Une réponse du professeur est déjà en cours. Patientez quelques secondes.",
  "rate-limited": "Limite de 60 questions LIVE par heure atteinte. Réessayez plus tard.",
  "question-too-short": "La question est trop courte.",
  "micro-denied": "Accès au microphone refusé. Autorisez le micro dans votre navigateur puis réessayez.",
  "micro-not-found": "Aucun microphone détecté sur cet appareil.",
  "micro-unavailable": "L'enregistrement vocal n'est pas disponible dans ce navigateur.",
  "micro-empty": "Aucun son n'a été enregistré. Rapprochez-vous du microphone.",
  "micro-error": "L'enregistrement a échoué. Réessayez.",
  "audio-unavailable": "L'audio du cours n'a pas pu être chargé. Vérifiez votre connexion puis rechargez la page.",
  "audio-decode-error": "Le navigateur n'a pas pu décoder l'audio du cours.",
  "webaudio-unavailable": "L'audio n'est pas disponible dans ce navigateur. Essayez un navigateur récent.",
  "audio-blocked": "Le navigateur a bloqué le démarrage automatique de l'audio. Cliquez sur « Lancer la lecture ».",
  "material-invalid-chunk": "Un morceau du fichier est invalide. Réessayez l'import.",
  "material-too-large": "Ce fichier dépasse la taille maximale de 50 Mo.",
  "material-hash-mismatch": "Le fichier a été altéré pendant le transfert. Réessayez l'import.",
  "forbidden-material-path": "Fichier de matériel non autorisé.",
  "upload-material": "Le téléversement du fichier a échoué. Vérifiez votre connexion puis réessayez.",
  "convert-unavailable": "La conversion de ce format est momentanément indisponible. Essayez un autre format (PDF, image, DOCX, PPTX, ODT, TXT).",
  "convert-failed": "Ce document n'a pas pu être converti en pages lisibles.",
  "convert-job-lost": "La conversion a été interrompue. Réessayez l'import.",
  "convert-timeout": "La conversion a dépassé le délai maximal (5 minutes). Réessayez ou découpez le document.",
  upstream: "Le service de conversion ne répond pas. Réessayez dans un instant.",
  "format": "Format de fichier non pris en charge.",
  "size": "Fichier trop volumineux (50 Mo maximum).",
  "read": "Impossible de lire ce fichier sur votre appareil.",
  "encrypted": "Ce document est protégé par un mot de passe : retirez-le avant l'import.",
  "corrupt": "Ce document est corrompu ou illisible.",
  "convert": "Conversion impossible pour ce document.",
  "convertfailed": "La conversion de ce document a échoué.",
  "converttimeout": "La conversion a dépassé le délai maximal (5 minutes).",
}

/** Message français lisible pour une erreur d'API ou d'enregistrement. */
export function describeApiError(error: unknown): string {
  if (error instanceof LiveTutorApiError) {
    if (error.code === "validation-error" || error.code === "internal-error") {
      return error.detail ? `${ERROR_LABELS[error.code]} (${error.detail})` : ERROR_LABELS[error.code]
    }
    return ERROR_LABELS[error.code] ?? error.detail ?? error.code
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "")
    if (ERROR_LABELS[code]) return ERROR_LABELS[code]
  }
  if (error instanceof Error && error.message) return error.message
  return "Une erreur inattendue est survenue."
}

function errorCode(error: unknown): string {
  if (error instanceof LiveTutorApiError) return error.code
  if (error && typeof error === "object" && "code" in error) return String((error as { code?: unknown }).code ?? "")
  return ""
}

export { errorCode as liveErrorCode }

export async function fetchLiveConfig(): Promise<LiveTutorConfig> {
  const data = await request<{ config: LiveTutorConfig }>("/api/live-tutor/config")
  return data.config
}

/** Réveille le worker depuis l'interface (le secret reste côté serveur). */
export async function wakeLiveTutorWorker(): Promise<{ workerWoken: boolean }> {
  return request("/api/live-tutor/worker/wake", { method: "POST" })
}

/** Passage signé vers le Live Tutor pour une idée + son explication détaillée. */
export async function createLiveTutorHandoff(input: { title: string; context: string }): Promise<string> {
  const data = await request<{ handoff: string }>("/api/live-tutor/handoff", {
    method: "POST",
    body: JSON.stringify(input),
  })
  return data.handoff
}

export async function listSources(): Promise<SourceSummary[]> {
  const data = await request<{ sources: SourceSummary[] }>("/api/live-tutor/sources")
  return data.sources
}

export async function createSource(
  input: CreateSourceInput,
): Promise<{ course: CourseSummary; jobId: string; workerWoken: boolean }> {
  return request("/api/live-tutor/sources", { method: "POST", body: JSON.stringify(input) })
}

export async function listCourses(): Promise<CourseSummary[]> {
  const data = await request<{ courses: CourseSummary[] }>("/api/live-tutor/courses")
  return data.courses
}

export async function getCourse(id: string): Promise<CourseDetailResponse> {
  return request(`/api/live-tutor/courses/${encodeURIComponent(id)}`)
}

export async function deleteCourse(id: string): Promise<void> {
  await request(`/api/live-tutor/courses/${encodeURIComponent(id)}`, { method: "DELETE" })
}

export async function listSessions(courseId?: string): Promise<SessionView[]> {
  const query = courseId ? `?courseId=${encodeURIComponent(courseId)}` : ""
  const data = await request<{ sessions: SessionView[] }>(`/api/live-tutor/sessions${query}`)
  return data.sessions
}

export async function createSession(courseId: string): Promise<SessionView> {
  const data = await request<{ session: SessionView }>("/api/live-tutor/sessions", {
    method: "POST",
    body: JSON.stringify({ courseId }),
  })
  return data.session
}

export async function patchSession(
  id: string,
  patch: PatchSessionInput,
  options: { keepalive?: boolean } = {},
): Promise<SessionView | null> {
  try {
    const data = await request<{ session: SessionView }>(`/api/live-tutor/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
      keepalive: options.keepalive ?? false,
    })
    return data.session
  } catch (error) {
    // La sauvegarde de session est best-effort : on ne casse jamais la lecture.
    if (!options.keepalive) {
      console.warn("[live-tutor] Session non sauvegardée :", error instanceof Error ? error.message : error)
    }
    return null
  }
}

export async function listQuestions(sessionId: string): Promise<QuestionView[]> {
  const data = await request<{ questions: QuestionView[] }>(
    `/api/live-tutor/sessions/${encodeURIComponent(sessionId)}/questions`,
  )
  return data.questions
}

export async function askQuestion(
  sessionId: string,
  input: AskQuestionInput,
): Promise<{ question: QuestionView; workerWoken: boolean }> {
  return request(`/api/live-tutor/sessions/${encodeURIComponent(sessionId)}/questions`, {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export async function getQuestion(id: string): Promise<QuestionView> {
  const data = await request<{ question: QuestionView }>(`/api/live-tutor/questions/${encodeURIComponent(id)}`)
  return data.question
}

// ---------------------------------------------------------------------------
// Matériel importé (Storage) & conversion des formats legacy
// ---------------------------------------------------------------------------

/** Taille brute maximale d'un morceau (base64 × 4/3 sous la limite Vercel). */
export const MATERIAL_CHUNK_BYTES = 2_800_000
const CONVERT_POLL_MS = 1_500

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  const STEP = 0x8000
  for (let offset = 0; offset < bytes.length; offset += STEP) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + STEP)))
  }
  return btoa(parts.join(""))
}

function makeSessionId(): string {
  const bytes = new Uint8Array(16)
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * Téléverse un fichier de matériel dans `live-tutor-assets` et renvoie son
 * descripteur (`SourceMaterialInput`) à transmettre à `createSource`.
 *
 * Les fichiers > 2,8 Mo sont découpés en morceaux JSON assemblés côté serveur.
 * L'empreinte SHA-256 est calculée côté navigateur puis revérifiée côté serveur.
 */
export async function uploadMaterial(input: {
  name: string
  mimeType: string
  bytes: Uint8Array
  signal?: AbortSignal
  onProgress?: (ratio: number) => void
}): Promise<SourceMaterialInput> {
  const sha256 = await sha256Hex(input.bytes)
  const chunkCount = Math.max(1, Math.ceil(input.bytes.byteLength / MATERIAL_CHUNK_BYTES))
  const uploadId = chunkCount > 1 ? makeSessionId() : ""
  let material: SourceMaterialInput | null = null

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const slice = input.bytes.subarray(
      chunkIndex * MATERIAL_CHUNK_BYTES,
      (chunkIndex + 1) * MATERIAL_CHUNK_BYTES,
    )
    const data = await request<{ material?: SourceMaterialInput }>("/api/live-tutor/material", {
      method: "POST",
      signal: input.signal,
      body: JSON.stringify({
        ...(uploadId
          ? { uploadId, chunkIndex, chunkCount }
          : { name: input.name, mimeType: input.mimeType, sizeBytes: input.bytes.byteLength, sha256 }),
        dataBase64: bytesToBase64(slice),
      }),
    })
    if (data.material) material = data.material
    input.onProgress?.((chunkIndex + 1) / chunkCount)
  }
  if (!material) throw new LiveTutorApiError("upload-material", 500)
  return material
}

/** Supprime des objets de matériel (annulation, retrait d'un fichier, échec). */
export async function deleteMaterial(storagePaths: string[]): Promise<void> {
  const unique = Array.from(new Set(storagePaths.filter(Boolean)))
  if (!unique.length) return
  try {
    await request("/api/live-tutor/material", {
      method: "DELETE",
      body: JSON.stringify({ storagePaths: unique }),
    })
  } catch (error) {
    console.warn("[live-tutor] Matériel non supprimé :", describeApiError(error))
  }
}

/** Réveil anticipé du micro-service LibreOffice (sans quota du Tuteur IA). */
export async function warmConvert(signal?: AbortSignal): Promise<void> {
  try {
    await request("/api/live-tutor/convert/warm", { signal })
  } catch {
    // Réveil best-effort : l'upload réveillera le service si nécessaire.
  }
}

export async function convertLegacyChunk(input: {
  sessionId: string
  name: string
  chunkIndex: number
  chunkCount: number
  dataBase64: string
  signal?: AbortSignal
}): Promise<{ pending?: boolean; jobId?: string }> {
  return request("/api/live-tutor/convert", {
    method: "POST",
    signal: input.signal,
    body: JSON.stringify(input),
  })
}

export async function convertLegacyPoll(input: {
  jobId: string
  sessionId?: string
  page: number
  signal?: AbortSignal
}): Promise<{
  pending?: boolean
  materials?: SourceMaterialInput[]
  nextPage?: number
  pageCount?: number
  done?: boolean
}> {
  return request("/api/live-tutor/convert", {
    method: "POST",
    signal: input.signal,
    body: JSON.stringify(input),
  })
}

/** Délai de sondage entre deux lots de pages converties. */
export const CONVERT_POLL_INTERVAL_MS = CONVERT_POLL_MS
