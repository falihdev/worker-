import {
  deleteGeminiFiles,
  GEMINI_BASE,
  uploadToGemini,
  waitForActiveFile,
} from "../../gemini-files"
import { sha256Hex } from "../hash"

/**
 * Client Gemini REST pour le worker (génération JSON + pièces jointes).
 *
 * Cascade de modèles et de clés, sans SDK : chaque modèle a son propre seau de
 * quota. En cas de 429/503/5xx ou de réponse illisible, on essaie le modèle
 * suivant ; les modèles en échec sont mis en refroidissement quelques secondes.
 *
 * Les pièces jointes (matériel importé) sont téléversées sur la Files API avec
 * la clé du seau courant et mises en cache par clé + SHA-256 pour les tentatives
 * de réparation. `releaseUploads()` nettoie les fichiers à la fin du job.
 */

export interface LLMJsonAttachment {
  name: string
  mimeType: string
  bytes: Uint8Array
}

export interface LLMJsonRequest {
  system: string
  prompt: string
  attachments?: LLMJsonAttachment[]
  maxOutputTokens?: number
  temperature?: number
  signal?: AbortSignal
  /** Progression des téléversements Files API (pour ne pas figer l'UI à 5 %). */
  onUploadProgress?: (done: number, total: number) => void
  /** Journalisation des échecs de la cascade (sans secret). */
  onAttemptError?: (info: {
    model: string
    durationMs: number
    detail: string
    retryable: boolean
  }) => void
}

export interface LLMJsonResponse {
  text: string
  model: string
}

export interface LLMClient {
  generateJson(request: LLMJsonRequest): Promise<LLMJsonResponse>
  releaseUploads?(): Promise<void>
}

const LITE_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
]
const STANDARD_MODELS = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.8-flash"]
const COOLDOWN_MS = 45_000
const UPLOAD_CACHE_TTL_MS = 15 * 60_000
const UPLOAD_CACHE_MAX = 24
const UPLOAD_BATCH_SIZE = 4
const UPLOAD_FILE_TIMEOUT_MS = 60_000
/** Budget supplémentaire par lot de téléversements, au-delà du timeout de génération. */
const UPLOAD_BATCH_BUDGET_MS = 45_000

export function geminiModelCandidates(): string[] {
  const configured = (process.env.GEMINI_MODEL ?? "").trim()
  const allowed = configured.toLowerCase().includes("flash") && !/(?:^|-)pro(?:-|$)/i.test(configured) ? configured : ""
  return Array.from(new Set([allowed, ...LITE_MODELS, ...STANDARD_MODELS].filter(Boolean)))
}

export function geminiApiKeys(): string[] {
  const keys = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    ...(process.env.GEMINI_API_KEYS ?? "").split(/[,\s]+/),
  ]
    .map((value) => (value ?? "").trim())
    .filter(Boolean)
  return Array.from(new Set(keys))
}

interface CachedUpload {
  apiKey: string
  name: string
  uri: string
  expiresAt: number
}

function absoluteFileUri(name: string, uri?: string): string {
  if (uri && /^https?:\/\//i.test(uri)) return uri
  const clean = name.replace(/^\/+/, "")
  return `${GEMINI_BASE}/v1beta/${clean}`
}

/** Borne un appel Files API (sans signal natif) et propage l'annulation du job. */
async function guarded<T>(promise: Promise<T>, signal?: AbortSignal, ms = UPLOAD_FILE_TIMEOUT_MS): Promise<T> {
  if (signal?.aborted) throw new Error("aborted")
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Téléversement de pièce jointe expiré")), ms)
        onAbort = () => reject(new Error("aborted"))
        signal?.addEventListener("abort", onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener("abort", onAbort)
  }
}

export class GeminiClient implements LLMClient {
  private readonly cooldown = new Map<string, number>()
  /** Combinaisons modèle×clé refusées pour cause d'argument invalide (400). */
  private readonly invalidCombos = new Set<string>()
  private readonly uploads = new Map<string, CachedUpload>()
  private readonly keys: () => string[]
  private readonly models: () => string[]
  private readonly timeoutMs: number
  private readonly onAttemptError?: LLMJsonRequest["onAttemptError"]

  constructor(
    options: {
      keys?: string[]
      models?: string[]
      timeoutMs?: number
      onAttemptError?: LLMJsonRequest["onAttemptError"]
    } = {},
  ) {
    const fixedKeys = options.keys
    const fixedModels = options.models
    this.keys = fixedKeys?.length ? () => fixedKeys : geminiApiKeys
    this.models = fixedModels?.length ? () => fixedModels : geminiModelCandidates
    this.timeoutMs = options.timeoutMs ?? 90_000
    this.onAttemptError = options.onAttemptError
  }

  isConfigured(): boolean {
    return this.keys().length > 0
  }

  async generateJson(request: LLMJsonRequest): Promise<LLMJsonResponse> {
    const keys = this.keys()
    if (!keys.length) {
      throw new Error("Gemini n'est pas configuré : renseignez GEMINI_API_KEY (ou GEMINI_API_KEYS).")
    }
    const models = this.models()
    const failures: string[] = []
    // Une clé × un modèle = un seau de quota ; on alterne modèle puis clé.
    for (const model of models) {
      for (let slot = 0; slot < keys.length; slot += 1) {
        const id = `${model}#${slot}`
        if (this.invalidCombos.has(id)) continue
        const until = this.cooldown.get(id) ?? 0
        if (until > Date.now()) continue
        const startedAt = Date.now()
        const result = await this.attempt(keys[slot], model, request)
        if (result.ok) return { text: result.text, model }
        failures.push(`${model}: ${result.detail}`)
        const info = {
          model,
          durationMs: Date.now() - startedAt,
          detail: result.detail,
          retryable: result.retryable,
        }
        request.onAttemptError?.(info)
        this.onAttemptError?.(info)
        if (!result.retryable) this.invalidCombos.add(id)
        else this.cooldown.set(id, Date.now() + COOLDOWN_MS)
        // Clé invalide (401/403) : inutile de réessayer cette clé sur ce modèle.
        if (result.authError) break
      }
    }
    throw new Error(`Gemini : aucun modèle disponible (${failures.slice(0, 6).join(" | ") || "tous en refroidissement"})`)
  }

  /** Suppression best-effort des fichiers Files API téléversés pour ce client. */
  async releaseUploads(): Promise<void> {
    const byKey = new Map<string, string[]>()
    for (const entry of this.uploads.values()) {
      const list = byKey.get(entry.apiKey) ?? []
      list.push(entry.name)
      byKey.set(entry.apiKey, list)
    }
    this.uploads.clear()
    await Promise.all([...byKey].map(([apiKey, names]) => deleteGeminiFiles(apiKey, names)))
  }

  private async attachmentParts(
    apiKey: string,
    attachments: LLMJsonAttachment[],
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void,
  ): Promise<Array<Record<string, unknown>>> {
    // L'ordre est conservé dans `parts`, mais les téléversements sont groupés
    // par lots pour éviter 24 allers-retours séquentiels (~70 s) avant génération.
    const prepared = await Promise.all(
      attachments.map(async (attachment) => ({
        attachment,
        digest: await sha256Hex(attachment.bytes),
      })),
    )
    const resolved = new Map<number, { name: string; uri: string; mimeType: string }>()
    let done = 0
    for (let start = 0; start < prepared.length; start += UPLOAD_BATCH_SIZE) {
      const batch = prepared.slice(start, start + UPLOAD_BATCH_SIZE)
      await Promise.all(
        batch.map(async (entry, offset) => {
          const index = start + offset
          const { attachment, digest } = entry
          const key = `${apiKey}#${digest}`
          let cached = this.uploads.get(key)
          if (cached && cached.expiresAt > Date.now()) {
            // LRU : rafraîchir l'entrée.
            this.uploads.delete(key)
            this.uploads.set(key, cached)
          } else {
            if (cached) await deleteGeminiFiles(apiKey, [cached.name])
            const file = await guarded(
              uploadToGemini(apiKey, {
                name: attachment.name,
                mimeType: attachment.mimeType,
                bytes: Buffer.from(attachment.bytes),
              }),
              signal,
            )
            if (!file.name) throw new Error("Réponse Files API sans nom de fichier")
            const active = await guarded(waitForActiveFile(apiKey, file.name), signal)
            cached = {
              apiKey,
              name: file.name,
              uri: absoluteFileUri(file.name, active.uri || file.uri),
              expiresAt: Date.now() + UPLOAD_CACHE_TTL_MS,
            }
            this.uploads.set(key, cached)
            while (this.uploads.size > UPLOAD_CACHE_MAX) {
              const oldestKey = this.uploads.keys().next().value
              if (!oldestKey) break
              const oldest = this.uploads.get(oldestKey)
              this.uploads.delete(oldestKey)
              if (oldest) await deleteGeminiFiles(oldest.apiKey, [oldest.name])
            }
          }
          resolved.set(index, { name: attachment.name, mimeType: attachment.mimeType, uri: cached.uri })
        }),
      )
      done += batch.length
      onProgress?.(done, prepared.length)
    }
    const parts: Array<Record<string, unknown>> = []
    for (let index = 0; index < prepared.length; index += 1) {
      const file = resolved.get(index)
      if (!file) continue
      parts.push({ text: `[Pièce jointe : ${file.name} | ${file.mimeType}]` })
      parts.push({
        file_data: {
          file_uri: file.uri,
          mime_type: file.mimeType,
        },
      })
    }
    return parts
  }

  private async attempt(
    apiKey: string,
    model: string,
    request: LLMJsonRequest,
  ): Promise<{ ok: true; text: string } | { ok: false; detail: string; retryable: boolean; authError?: boolean }> {
    const controller = new AbortController()
    // Un seul délai couvre téléversements ET génération : l'ancien timer de
    // 90 s expirait pendant les 24 uploads et abortait la requête avant même
    // qu'elle parte, sans jamais interrompre les uploads en cours.
    const uploadBatches = Math.ceil((request.attachments?.length ?? 0) / UPLOAD_BATCH_SIZE)
    const totalMs = this.timeoutMs + uploadBatches * UPLOAD_BATCH_BUDGET_MS
    const timer = setTimeout(() => controller.abort(), totalMs)
    const onAbort = () => controller.abort()
    request.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      let parts: Array<Record<string, unknown>> = [{ text: request.prompt }]
      if (request.attachments?.length) {
        try {
          parts = [
            ...parts,
            ...(await this.attachmentParts(
              apiKey,
              request.attachments,
              controller.signal,
              request.onUploadProgress,
            )),
          ]
        } catch (error) {
          const status = (error as { status?: number })?.status ?? 0
          return {
            ok: false,
            detail: `Pièce jointe : ${error instanceof Error ? error.message : String(error)}`,
            retryable: status === 429 || status >= 500 || status === 0,
            authError: status === 401 || status === 403,
          }
        }
      }
      const body: Record<string, unknown> = {
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: request.temperature ?? 0.35,
          maxOutputTokens: request.maxOutputTokens ?? 16_384,
          responseMimeType: "application/json",
          // Pas de `thinkingConfig` : `thinkingBudget: 0` provoque un HTTP 400
          // sur plusieurs modèles (gemini-flash-lite-latest, gemini-3.5-flash-lite).
        },
      }
      const response = await fetch(
        `${GEMINI_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      )
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 240)
        const retryable = response.status === 429 || response.status === 503 || response.status >= 500
        return {
          ok: false,
          detail: `HTTP ${response.status} ${detail}`,
          retryable,
          authError: response.status === 401 || response.status === 403,
        }
      }
      const data = (await response.json().catch(() => null)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>
      } | null
      const candidate = data?.candidates?.[0]
      const text = candidate?.content?.parts?.map((part) => part.text ?? "").join("").trim()
      if (!text || candidate?.finishReason === "MAX_TOKENS") {
        return { ok: false, detail: candidate?.finishReason ?? "réponse vide", retryable: true }
      }
      return { ok: true, text }
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
        retryable: true,
      }
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener("abort", onAbort)
    }
  }
}

/** Extrait un objet JSON d'une réponse modèle (retire fences et texte parasite). */
export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim()
  const start = trimmed.indexOf("{")
  const end = trimmed.lastIndexOf("}")
  if (start < 0 || end <= start) throw new Error("Réponse JSON introuvable")
  const slice = trimmed.slice(start, end + 1)
  try {
    return JSON.parse(slice)
  } catch {
    // Virgules finales fréquentes dans les sorties de modèle.
    const repaired = slice.replace(/,\s*([}\]])/g, "$1")
    return JSON.parse(repaired)
  }
}
