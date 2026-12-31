import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import os from "node:os"
import { GeminiClient, geminiApiKeys } from "@/lib/live-tutor/server/gemini"
import {
  geminiSttModelCandidates,
  geminiTtsModelCandidates,
  getGeminiAudioCredentials,
} from "@/lib/live-tutor/server/gemini-audio"
import { LLMScriptGenerator } from "@/lib/live-tutor/server/llm-script-generator"
import { LiveTutorEngine } from "@/lib/live-tutor/server/live-tutor-engine"
import {
  SupabaseAssetStore,
  createLiveAdminClient,
} from "@/lib/live-tutor/server/asset-store"
import { VoiceGenerationEngine } from "@/lib/live-tutor/server/voice-generation"
import { VoiceRecognitionEngine } from "@/lib/live-tutor/server/voice-recognition"
import { GEMINI_STT_NOT_CONFIGURED, GEMINI_TTS_NOT_CONFIGURED, runAnswerJob, runPrepareJob } from "./handlers"
import { createLogger, errorMessage } from "./logger"
import { SupabaseWorkerRepository, type WorkerJob } from "./repository"

/**
 * Worker Docker du Medical AI Live Tutor.
 *
 * Processus Node long : il réserve les jobs de `live_course_jobs` via la RPC
 * atomique `claim_live_course_job`, exécute la compilation des cours et les
 * réponses LIVE (Gemini LLM + Gemini TTS/STT, RDKit, ELK, Storage Supabase),
 * puis publie les résultats en base (suivis en Realtime par le navigateur).
 *
 * Points d'entrée :
 *   GET  /health  → état du worker (sans secret)
 *   POST /wake    → réveille immédiatement la boucle de réservation
 *                   (en-tête `x-worker-secret` si LIVE_TUTOR_WORKER_SECRET est défini)
 */

const logger = createLogger()

interface WorkerConfig {
  port: number
  workerId: string
  secret: string
  pollMs: number
  staleSeconds: number
  heartbeatMs: number
}

function readConfig(): WorkerConfig {
  const rawPort = process.env.WORKER_PORT ?? process.env.PORT ?? "8787"
  const port = Number.parseInt(rawPort, 10)
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`WORKER_PORT invalide : ${rawPort}`)
  }
  const rawPoll = Number.parseInt(process.env.LIVE_TUTOR_POLL_MS ?? "2500", 10)
  const rawStale = Number.parseInt(process.env.LIVE_TUTOR_JOB_STALE_SECONDS ?? "300", 10)
  const host = os.hostname().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "worker"
  const suffix = randomBytes(3).toString("hex")
  return {
    port,
    workerId: (process.env.LIVE_TUTOR_WORKER_ID ?? `${host}-${suffix}`).slice(0, 64),
    secret: (process.env.LIVE_TUTOR_WORKER_SECRET ?? "").trim(),
    pollMs: Number.isFinite(rawPoll) && rawPoll >= 250 ? rawPoll : 2500,
    staleSeconds: Number.isFinite(rawStale) && rawStale >= 60 ? rawStale : 300,
    heartbeatMs: 30_000,
  }
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  })
  res.end(payload)
}

async function readBody(req: IncomingMessage, limitBytes = 4096): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(new Error("Corps de requête trop volumineux"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

async function main() {
  const config = readConfig()

  const geminiKeys = geminiApiKeys()
  const audio = getGeminiAudioCredentials()
  const ttsModels = geminiTtsModelCandidates()
  const sttModels = geminiSttModelCandidates()
  if (!config.secret) {
    logger.warn(
      "LIVE_TUTOR_WORKER_SECRET n'est pas défini : /wake acceptera les appels sans en-tête (à réserver au développement).",
    )
  }

  let admin: ReturnType<typeof createLiveAdminClient>
  try {
    admin = createLiveAdminClient()
  } catch (error) {
    logger.error(errorMessage(error))
    process.exit(1)
  }

  const store = new SupabaseAssetStore(admin)
  const repo = new SupabaseWorkerRepository(admin, { staleSeconds: config.staleSeconds })
  const llm = new GeminiClient({
    onAttemptError: (info) =>
      logger.warn("Tentative Gemini infructueuse", {
        model: info.model,
        durationMs: info.durationMs,
        retryable: info.retryable,
        detail: info.detail.slice(0, 240),
      }),
  })
  const generator = new LLMScriptGenerator(llm)
  const voice = new VoiceGenerationEngine()
  const recognizer = new VoiceRecognitionEngine()
  const liveEngine = new LiveTutorEngine({ generator, voice, store, recognizer })

  if (!audio) {
    logger.warn(
      "Gemini audio (TTS/STT) non configuré : les jobs échoueront jusqu'à renseignement de GEMINI_API_KEY (ou GEMINI_API_KEYS).",
      {
        ttsError: GEMINI_TTS_NOT_CONFIGURED,
        sttError: GEMINI_STT_NOT_CONFIGURED,
      },
    )
  }
  if (!geminiKeys.length) {
    logger.warn("Gemini non configuré : renseignez GEMINI_API_KEY ou GEMINI_API_KEYS.")
  }
  logger.info("Worker Live Tutor démarré", {
    workerId: config.workerId,
    port: config.port,
    pollMs: config.pollMs,
    staleSeconds: config.staleSeconds,
    gemini: geminiKeys.length > 0,
    geminiTts: Boolean(audio),
    geminiStt: Boolean(audio),
    ttsModels,
    sttModels,
  })

  const state = {
    busy: false,
    currentJobId: null as string | null,
    currentJobKind: null as string | null,
    startedAt: new Date().toISOString(),
    lastJobAt: null as string | null,
    lastError: null as string | null,
    processed: 0,
  }

  let stopping = false
  let wakePending = false
  let wakeResolver: (() => void) | null = null

  function wake() {
    if (wakeResolver) {
      const resolve = wakeResolver
      wakeResolver = null
      resolve()
    } else {
      wakePending = true
    }
  }

  async function sleepOrWake(ms: number): Promise<void> {
    if (wakePending) {
      wakePending = false
      return
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        if (wakeResolver === finish) wakeResolver = null
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      wakeResolver = finish
    })
  }

  async function processJob(job: WorkerJob) {
    state.busy = true
    state.currentJobId = job.id
    state.currentJobKind = job.kind
    state.lastJobAt = new Date().toISOString()
    const heartbeat = setInterval(() => {
      repo.heartbeat(job.id, config.workerId).catch((error) => {
        logger.warn("Heartbeat du job non enregistré", { jobId: job.id, error: errorMessage(error) })
      })
    }, config.heartbeatMs)
    if (typeof heartbeat.unref === "function") heartbeat.unref()
    try {
      if (job.kind === "prepare_course") {
        const outcome = await runPrepareJob(job, config.workerId, { repo, generator, voice, store, logger })
        if (!outcome.ok) state.lastError = outcome.error
      } else {
        const outcome = await runAnswerJob(job, config.workerId, {
          repo,
          liveEngine,
          voice,
          recognizer,
          store,
          logger,
        })
        if (!outcome.ok) state.lastError = outcome.error
      }
      state.processed += 1
    } catch (error) {
      // Filet de sécurité : les handlers gèrent déjà leurs erreurs, mais une
      // erreur inattendue ne doit jamais bloquer la boucle de travail.
      const message = errorMessage(error)
      state.lastError = message
      logger.error("Erreur inattendue pendant un job", { jobId: job.id, kind: job.kind, error: message })
      await repo.failJob(job.id, config.workerId, message).catch(() => undefined)
    } finally {
      clearInterval(heartbeat)
      state.busy = false
      state.currentJobId = null
      state.currentJobKind = null
    }
  }

  async function loop() {
    while (!stopping) {
      let job: WorkerJob | null = null
      try {
        job = await repo.claimJob(config.workerId)
      } catch (error) {
        state.lastError = errorMessage(error)
        logger.error("Réservation de job impossible", { error: state.lastError })
      }
      if (stopping) break
      if (!job) {
        await sleepOrWake(config.pollMs)
        continue
      }
      await processJob(job)
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`)
      if (url.pathname === "/health" && req.method === "GET") {
        // Réponse minimale : aucune capacité, modèle ni erreur interne n'est exposé.
        sendJson(res, 200, { ok: true, busy: state.busy })
        return
      }
      if (url.pathname === "/wake") {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "method-not-allowed" })
          return
        }
        // Le corps est ignoré ; on le consomme pour libérer la connexion.
        await readBody(req).catch(() => undefined)
        if (config.secret) {
          const provided = String(req.headers["x-worker-secret"] ?? "").trim()
          if (provided !== config.secret) {
            sendJson(res, 401, { ok: false, error: "unauthorized" })
            return
          }
        }
        wake()
        sendJson(res, 200, { ok: true, waking: true })
        return
      }
      sendJson(res, 404, { ok: false, error: "not-found" })
    } catch (error) {
      logger.error("Erreur HTTP du worker", { error: errorMessage(error) })
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal-error" })
      else res.end()
    }
  })

  function shutdown(signal: string) {
    if (stopping) return
    stopping = true
    logger.info("Arrêt du worker demandé", { signal })
    wake()
    server.close(() => {
      logger.info("Serveur HTTP fermé")
    })
    // Laisse le job en cours se terminer au plus 20 s, puis sort.
    const timer = setTimeout(() => process.exit(0), 20_000)
    if (typeof timer.unref === "function") timer.unref()
    void (async () => {
      while (state.busy) await new Promise((resolve) => setTimeout(resolve, 200))
      clearTimeout(timer)
      server.close()
      process.exit(0)
    })()
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"))
  process.on("SIGINT", () => shutdown("SIGINT"))

  server.listen(config.port, "0.0.0.0", () => {
    logger.info("Serveur HTTP du worker à l'écoute", { port: config.port })
  })

  void loop()
}

main().catch((error) => {
  logger.error("Le worker n'a pas pu démarrer", { error: errorMessage(error) })
  process.exit(1)
})
