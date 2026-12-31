import { describe, expect, it } from "vitest"
import {
  CompiledLectureSchema,
  type CompiledLecture,
  type SourceBlock,
} from "@/lib/live-tutor/contracts"
import { MemoryAssetStore, type AssetStore } from "@/lib/live-tutor/server/asset-store"
import { VoiceGenerationEngine } from "@/lib/live-tutor/server/voice-generation"
import { VoiceRecognitionEngine } from "@/lib/live-tutor/server/voice-recognition"
import { LLMScriptGenerator } from "@/lib/live-tutor/server/llm-script-generator"
import { LiveTutorEngine } from "@/lib/live-tutor/server/live-tutor-engine"
import { encodeMonoWav } from "@/lib/live-tutor/server/wav"
import { sha256Hex } from "@/lib/live-tutor/hash"
import type { LLMClient, LLMJsonRequest } from "@/lib/live-tutor/server/gemini"
import { fixtureBlocks, makeFixtureScript, makeFixtureSynthesizer } from "../../tests/live-tutor/fixtures"
import { createLogger } from "./logger"
import {
  GEMINI_STT_NOT_CONFIGURED,
  GEMINI_TTS_NOT_CONFIGURED,
  PrepareJobPayloadSchema,
  parseArchivedLiveCommands,
  runAnswerJob,
  runPrepareJob,
  type PrepareJobDeps,
} from "./handlers"
import type {
  CourseRecord,
  JobPatch,
  QuestionPatch,
  SessionEventInput,
  SessionRecord,
  WorkerJob,
  WorkerRepository,
} from "./repository"

const silentLogger = createLogger()
// Les tests ne doivent pas polluer la sortie : journal muet.
silentLogger.info = () => undefined
silentLogger.warn = () => undefined
silentLogger.error = () => undefined

class FakeLLM implements LLMClient {
  readonly requests: LLMJsonRequest[] = []
  released = 0
  private index = 0
  constructor(private readonly replies: string[]) {}
  async generateJson(request: LLMJsonRequest): Promise<{ text: string; model: string }> {
    this.requests.push(request)
    const reply = this.replies[Math.min(this.index, this.replies.length - 1)]
    this.index += 1
    return { text: reply, model: "fake-model" }
  }
  async releaseUploads(): Promise<void> {
    this.released += 1
  }
}

interface JobRow {
  id: string
  status: "queued" | "running" | "completed" | "failed"
  step: string
  percent: number
  detail: string | null
  error: string | null
}

interface QuestionRow {
  id: string
  status: string
  text: string | null
  transcript: string | null
  detectedLanguage: string | null
  answerLanguage: string | null
  segments: unknown[]
  checkQuestion: string | null
  error: string | null
  latency: Record<string, number> | null
  completed: boolean
}

class MemoryWorkerRepository implements WorkerRepository {
  jobs = new Map<string, JobRow>()
  courses = new Map<string, CourseRecord>()
  sessions = new Map<string, SessionRecord>()
  questions = new Map<string, QuestionRow>()
  events: SessionEventInput[] = []
  jobPatches: Array<{ jobId: string; patch: JobPatch }> = []
  questionPatches: Array<{ questionId: string; patch: QuestionPatch }> = []

  constructor(initial?: { jobs?: WorkerJob[]; courses?: CourseRecord[]; sessions?: SessionRecord[]; questions?: Array<{ id: string; courseId: string; sessionId: string }> }) {
    for (const job of initial?.jobs ?? []) {
      this.jobs.set(job.id, { id: job.id, status: "queued", step: "queued", percent: 0, detail: null, error: null })
    }
    for (const course of initial?.courses ?? []) this.courses.set(course.id, course)
    for (const session of initial?.sessions ?? []) this.sessions.set(session.id, session)
    for (const question of initial?.questions ?? []) {
      this.questions.set(question.id, {
        id: question.id,
        status: "queued",
        text: null,
        transcript: null,
        detectedLanguage: null,
        answerLanguage: null,
        segments: [],
        checkQuestion: null,
        error: null,
        latency: null,
        completed: false,
      })
    }
  }

  async claimJob(): Promise<WorkerJob | null> {
    return null
  }
  async heartbeat(): Promise<void> {}
  async updateJob(jobId: string, _workerId: string, patch: JobPatch): Promise<void> {
    this.jobPatches.push({ jobId, patch })
    const job = this.jobs.get(jobId)
    if (!job) return
    if (patch.step !== undefined) job.step = patch.step
    if (patch.percent !== undefined) job.percent = patch.percent
    if (patch.detail !== undefined) job.detail = patch.detail
  }
  async completeJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId)
    if (!job) return
    job.status = "completed"
    job.step = "completed"
    job.percent = 100
  }
  async failJob(jobId: string, _workerId: string, error: string): Promise<void> {
    const job = this.jobs.get(jobId)
    if (!job) return
    job.status = "failed"
    job.error = error
  }
  async loadCourse(courseId: string): Promise<CourseRecord | null> {
    return this.courses.get(courseId) ?? null
  }
  async markCourseReady(courseId: string, input: { lecture: CompiledLecture; model: string }): Promise<void> {
    const course = this.courses.get(courseId)
    if (!course) throw new Error("Le cours a été supprimé pendant sa préparation.")
    course.status = "ready"
    course.lecture = input.lecture
    course.model = input.model
    course.error = null
  }
  async markCourseFailed(courseId: string, error: string): Promise<void> {
    const course = this.courses.get(courseId)
    if (!course) return
    course.status = "failed"
    course.error = error
  }
  async loadSession(sessionId: string): Promise<SessionRecord | null> {
    return this.sessions.get(sessionId) ?? null
  }
  async updateQuestion(questionId: string, patch: QuestionPatch): Promise<void> {
    this.questionPatches.push({ questionId, patch })
    const row = this.questions.get(questionId)
    if (!row) return
    if (patch.status !== undefined) row.status = patch.status
    if (patch.text !== undefined) row.text = patch.text
    if (patch.transcript !== undefined) row.transcript = patch.transcript
    if (patch.detectedLanguage !== undefined) row.detectedLanguage = patch.detectedLanguage
    if (patch.answerLanguage !== undefined) row.answerLanguage = patch.answerLanguage
    if (patch.segments !== undefined) row.segments = patch.segments
    if (patch.checkQuestion !== undefined) row.checkQuestion = patch.checkQuestion
    if (patch.error !== undefined) row.error = patch.error
    if (patch.latency !== undefined) row.latency = patch.latency
    if (patch.completed) row.completed = true
  }
  async insertEvent(input: SessionEventInput): Promise<void> {
    this.events.push(input)
  }
}

const COURSE_ID = "11111111-1111-4111-8111-111111111111"
const SESSION_ID = "22222222-2222-4222-8222-222222222222"
const QUESTION_ID = "33333333-3333-4333-8333-333333333333"
const PREPARE_JOB_ID = "44444444-4444-4444-8444-444444444444"
const ANSWER_JOB_ID = "55555555-5555-4555-8555-555555555555"
const USER_ID = "66666666-6666-4666-8666-666666666666"

const liveDraftFr = {
  segments: [
    {
      kind: "direct",
      speech:
        "L'hexokinase transfère un groupement phosphate de l'ATP sur le glucose pour former le glucose-6-phosphate.",
      commands: [
        {
          id: "note-hk",
          type: "TEXT",
          position: { x: 900, y: 600, w: 520, h: 110 },
          content: "Hexokinase : glucose + ATP → glucose-6-phosphate",
          cue: "L'hexokinase",
          layer: "live",
          grounding: { kind: "source", sourceRefs: ["s1"] },
        },
        {
          id: "mol-glu",
          type: "MOLECULE",
          position: { x: 1040, y: 300, w: 340, h: 230 },
          content: { smiles: "OCC1OC(O)C(O)C(O)C1O", label: "Glucose" },
          cue: "sur le glucose",
          layer: "live",
        },
      ],
    },
  ],
  checkQuestion: "Quel enzyme catalyse cette étape ?",
}

function wavBase64(durationMs = 1200): string {
  const samples = Math.round((16_000 * durationMs) / 1000)
  return encodeMonoWav(new Float32Array(samples).fill(0.03), 16_000).toString("base64")
}

function prepareDeps(
  repo: MemoryWorkerRepository,
  store: AssetStore,
  synthCalls: Array<{ ssml: string; voiceName: string }>,
): PrepareJobDeps {
  const voice = new VoiceGenerationEngine({ synthesizer: makeFixtureSynthesizer().synthesizer })
  // On réutilise le synthétiseur du fixture via un wrapper qui compte les appels.
  const counting = new VoiceGenerationEngine({
    synthesizer: async (ssml, voiceName, timeoutMs) => {
      synthCalls.push({ ssml, voiceName })
      return voice.synthesize(ssml, { timeoutMs })
    },
  })
  return {
    repo,
    generator: new LLMScriptGenerator(new FakeLLM([JSON.stringify(makeFixtureScript())])),
    voice: counting,
    store,
    logger: silentLogger,
    now: () => new Date("2026-03-01T10:00:00.000Z"),
  }
}

describe("worker — handler prepare_course", () => {
  it("compile le cours, publie la progression et marque le cours prêt", async () => {
    const repo = new MemoryWorkerRepository({
      jobs: [{ id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload: {}, attempts: 1 }],
      courses: [
        {
          id: COURSE_ID,
          userId: USER_ID,
          sourceId: null,
          title: "Glycolyse",
          language: "fr",
          level: "L2",
          status: "preparing",
          lecture: null,
          model: null,
        },
      ],
    })
    const store = new MemoryAssetStore()
    const synthCalls: Array<{ ssml: string; voiceName: string }> = []
    const payload = PrepareJobPayloadSchema.parse({
      courseId: COURSE_ID,
      title: "Glycolyse",
      language: "fr",
      level: "L2",
      blocks: fixtureBlocks satisfies SourceBlock[],
    })
    const outcome = await runPrepareJob(
      { id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload, attempts: 1 },
      "worker-test",
      prepareDeps(repo, store, synthCalls),
    )
    expect(outcome).toEqual({ ok: true, jobId: PREPARE_JOB_ID, kind: "prepare_course" })

    const course = repo.courses.get(COURSE_ID)!
    expect(course.status).toBe("ready")
    expect(course.model).toBe("fake-model")
    expect(course.lecture).toBeTruthy()
    const lecture = CompiledLectureSchema.parse(course.lecture)
    expect(lecture.chunks.length).toBeGreaterThanOrEqual(2)
    expect(lecture.commands.some((command) => command.type === "PATHWAY")).toBe(true)
    expect(lecture.assets.audio[lecture.chunks[0].audioAssetId]).toBeTruthy()

    // Progression publiée dans la file de jobs (suivie en Realtime par le client).
    const steps = repo.jobPatches.map((entry) => entry.patch.step).filter(Boolean)
    expect(steps).toContain("generating_script")
    expect(steps).toContain("synthesizing_voice")
    expect(steps).toContain("compiling")
    expect(repo.jobs.get(PREPARE_JOB_ID)!.status).toBe("completed")
    expect(repo.jobs.get(PREPARE_JOB_ID)!.percent).toBe(100)
    expect(synthCalls.length).toBeGreaterThanOrEqual(4)
  })

  it("échoue proprement quand Gemini TTS n'est pas configuré (sans appel LLM)", async () => {
    const repo = new MemoryWorkerRepository({
      jobs: [{ id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload: {}, attempts: 1 }],
      courses: [
        {
          id: COURSE_ID,
          userId: USER_ID,
          sourceId: null,
          title: "Glycolyse",
          language: "fr",
          level: "L2",
          status: "preparing",
          lecture: null,
          model: null,
        },
      ],
    })
    let llmCalled = false
    const deps: PrepareJobDeps = {
      repo,
      generator: {
        generateScript: async () => {
          llmCalled = true
          throw new Error("ne doit pas être appelé")
        },
      },
      // Aucune clé Gemini : le moteur TTS est explicitement non configuré.
      voice: new VoiceGenerationEngine({ keys: [] }),
      store: new MemoryAssetStore(),
      logger: silentLogger,
    }
    const payload = PrepareJobPayloadSchema.parse({
      courseId: COURSE_ID,
      title: "Glycolyse",
      language: "fr",
      level: "L2",
      blocks: fixtureBlocks,
    })
    const outcome = await runPrepareJob(
      { id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload, attempts: 1 },
      "worker-test",
      deps,
    )
    expect(outcome.ok).toBe(false)
    expect(outcome.ok === false && outcome.error).toBe(GEMINI_TTS_NOT_CONFIGURED)
    expect(llmCalled).toBe(false)
    expect(repo.courses.get(COURSE_ID)!.status).toBe("failed")
    expect(repo.courses.get(COURSE_ID)!.error).toBe(GEMINI_TTS_NOT_CONFIGURED)
    expect(repo.jobs.get(PREPARE_JOB_ID)!.status).toBe("failed")
  })

  it("télécharge le matériel importé, vérifie son intégrité et le transmet au LLM", async () => {
    const repo = new MemoryWorkerRepository({
      jobs: [{ id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload: {}, attempts: 1 }],
      courses: [
        {
          id: COURSE_ID,
          userId: USER_ID,
          sourceId: null,
          title: "Glycolyse",
          language: "fr",
          level: "L2",
          status: "preparing",
          lecture: null,
          model: null,
        },
      ],
    })
    const bytes = new Uint8Array([137, 80, 78, 71])
    const sha256 = await sha256Hex(bytes)
    const storagePath = "source-material/user-1/uuid/page-1.png"
    const store = new MemoryAssetStore()
    store.putObject(storagePath, bytes)

    const script = makeFixtureScript()
    for (const chapter of script.chapters) {
      for (const scene of chapter.scenes) {
        for (const beat of scene.beats) beat.sourceRefs = ["m1"]
      }
    }
    const llm = new FakeLLM([JSON.stringify(script)])
    const deps: PrepareJobDeps = {
      ...prepareDeps(repo, store, []),
      generator: new LLMScriptGenerator(llm),
    }

    const payload = PrepareJobPayloadSchema.parse({
      courseId: COURSE_ID,
      title: "Glycolyse",
      language: "fr",
      level: "L2",
      blocks: [],
      materials: [
        {
          name: "page-1.png",
          mimeType: "image/png",
          sizeBytes: bytes.byteLength,
          sha256,
          storagePath,
        },
      ],
    })
    const outcome = await runPrepareJob(
      { id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload, attempts: 1 },
      "worker-test",
      deps,
    )
    expect(outcome.ok).toBe(true)
    expect(llm.requests).toHaveLength(1)
    expect(llm.requests[0].attachments).toEqual([
      { name: "page-1.png", mimeType: "image/png", bytes },
    ])
    expect(llm.requests[0].prompt).toContain("[m1] page-1.png")
    expect(llm.released).toBe(1)
    expect(repo.jobPatches.map((entry) => entry.patch.step)).toContain("reading_materials")
    expect(repo.courses.get(COURSE_ID)!.status).toBe("ready")
  })

  it("rejette un matériel corrompu ou de taille incorrecte avant tout appel LLM", async () => {
    const bytes = new Uint8Array([1, 2, 3])
    for (const bad of [
      { label: "taille", sizeBytes: 4, sha256: await sha256Hex(bytes) },
      { label: "sha256", sizeBytes: 3, sha256: "c".repeat(64) },
    ]) {
      const repo = new MemoryWorkerRepository({
        jobs: [{ id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload: {}, attempts: 1 }],
        courses: [
          {
            id: COURSE_ID,
            userId: USER_ID,
            sourceId: null,
            title: "Glycolyse",
            language: "fr",
            level: "L2",
            status: "preparing",
            lecture: null,
            model: null,
          },
        ],
      })
      const store = new MemoryAssetStore()
      store.putObject("source-material/user-1/uuid/bad.png", bytes)
      const llm = new FakeLLM([JSON.stringify(makeFixtureScript())])
      const deps: PrepareJobDeps = {
        ...prepareDeps(repo, store, []),
        generator: new LLMScriptGenerator(llm),
      }
      const payload = PrepareJobPayloadSchema.parse({
        courseId: COURSE_ID,
        title: "Glycolyse",
        language: "fr",
        level: "L2",
        materials: [
          {
            name: "bad.png",
            mimeType: "image/png",
            sizeBytes: bad.sizeBytes,
            sha256: bad.sha256,
            storagePath: "source-material/user-1/uuid/bad.png",
          },
        ],
      })
      const outcome = await runPrepareJob(
        { id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload, attempts: 1 },
        "worker-test",
        deps,
      )
      expect(outcome.ok, bad.label).toBe(false)
      expect(llm.requests, bad.label).toHaveLength(0)
      expect(repo.courses.get(COURSE_ID)!.status).toBe("failed")
    }
  })
})

describe("worker — handler answer_question", () => {
  async function prepareCourse(repo: MemoryWorkerRepository, store: MemoryAssetStore): Promise<CompiledLecture> {
    const payload = PrepareJobPayloadSchema.parse({
      courseId: COURSE_ID,
      title: "Glycolyse",
      language: "fr",
      level: "L2",
      blocks: fixtureBlocks,
    })
    const outcome = await runPrepareJob(
      { id: PREPARE_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "prepare_course", payload, attempts: 1 },
      "worker-test",
      prepareDeps(repo, store, []),
    )
    expect(outcome.ok).toBe(true)
    return CompiledLectureSchema.parse(repo.courses.get(COURSE_ID)!.lecture)
  }

  function answerDeps(repo: MemoryWorkerRepository, store: AssetStore, sttText: string) {
    const fixture = makeFixtureSynthesizer()
    const voice = new VoiceGenerationEngine({ synthesizer: fixture.synthesizer })
    const recognizer = new VoiceRecognitionEngine({
      recognizer: async () => ({ text: sttText, language: "fr-FR", durationMs: 1200 }),
    })
    const generator = new LLMScriptGenerator(new FakeLLM([JSON.stringify(liveDraftFr)]))
    const liveEngine = new LiveTutorEngine({ generator, voice, store, recognizer })
    return { liveEngine, voice, recognizer, generator }
  }

  it("transcrit, répond segment par segment et termine la question", async () => {
    const store = new MemoryAssetStore()
    const repo = new MemoryWorkerRepository({
      jobs: [{ id: ANSWER_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "answer_question", payload: {}, attempts: 1 }],
      courses: [
        {
          id: COURSE_ID,
          userId: USER_ID,
          sourceId: null,
          title: "Glycolyse",
          language: "fr",
          level: "L2",
          status: "preparing",
          lecture: null,
          model: null,
        },
      ],
      sessions: [{ id: SESSION_ID, userId: USER_ID, courseId: COURSE_ID, status: "active", playheadMs: 4000, archivedLive: [] }],
      questions: [{ id: QUESTION_ID, courseId: COURSE_ID, sessionId: SESSION_ID }],
    })
    await prepareCourse(repo, store)
    // Simule l'état « session LIVE en cours » côté cours.
    const deps = answerDeps(repo, store, "Pourquoi l'hexokinase consomme-t-elle de l'ATP ?")
    const payload = {
      questionId: QUESTION_ID,
      sessionId: SESSION_ID,
      courseId: COURSE_ID,
      text: null,
      audioBase64: wavBase64(1200),
      audioMime: "audio/wav",
      snapshot: { playheadMs: 4000, chunkId: null, beatId: null },
      idTag: "wtest1",
    }
    const outcome = await runAnswerJob(
      { id: ANSWER_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "answer_question", payload, attempts: 1 },
      "worker-test",
      { repo, ...deps, store, logger: silentLogger },
    )
    expect(outcome).toEqual({ ok: true, jobId: ANSWER_JOB_ID, kind: "answer_question" })

    const question = repo.questions.get(QUESTION_ID)!
    expect(question.status).toBe("completed")
    expect(question.completed).toBe(true)
    expect(question.text).toBe("Pourquoi l'hexokinase consomme-t-elle de l'ATP ?")
    expect(question.transcript).toBe("Pourquoi l'hexokinase consomme-t-elle de l'ATP ?")
    expect(question.detectedLanguage).toBe("fr-FR")
    expect(question.answerLanguage).toBe("fr")
    expect(question.checkQuestion).toBe("Quel enzyme catalyse cette étape ?")
    expect(question.error).toBeNull()
    expect(question.segments.length).toBe(1)
    expect(question.latency?.sttMs).toBeGreaterThanOrEqual(0)
    expect(question.latency?.llmMs).toBeGreaterThanOrEqual(0)
    expect(question.latency?.totalMs).toBeGreaterThanOrEqual(0)

    const segment = question.segments[0] as {
      audioAssetId: string
      commands: Array<{ id: string; type: string; layer: string }>
      assets: { molecules: Record<string, unknown> }
    }
    expect(segment.audioAssetId.startsWith("answer_audio/")).toBe(true)
    expect(store.getBytes(segment.audioAssetId)).toBeDefined()
    expect(segment.commands.every((command) => command.layer === "live" && command.id.startsWith("live-wtest1-"))).toBe(true)
    expect(Object.keys(segment.assets.molecules).length).toBe(1)

    // La progression a traversé transcription → réflexion → locution.
    const statuses = repo.questionPatches.map((entry) => entry.patch.status).filter(Boolean)
    expect(statuses).toContain("transcribing")
    expect(statuses).toContain("thinking")
    expect(statuses).toContain("speaking")
    expect(statuses[statuses.length - 1]).toBe("completed")
    expect(repo.events.map((event) => event.type)).toContain("answer_completed")
    expect(repo.jobs.get(ANSWER_JOB_ID)!.status).toBe("completed")
  })

  it("répond à une question texte et échoue proprement sans question", async () => {
    const store = new MemoryAssetStore()
    const repo = new MemoryWorkerRepository({
      jobs: [{ id: ANSWER_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "answer_question", payload: {}, attempts: 1 }],
      courses: [
        {
          id: COURSE_ID,
          userId: USER_ID,
          sourceId: null,
          title: "Glycolyse",
          language: "fr",
          level: "L2",
          status: "preparing",
          lecture: null,
          model: null,
        },
      ],
      sessions: [{ id: SESSION_ID, userId: USER_ID, courseId: COURSE_ID, status: "active", playheadMs: 4000, archivedLive: [] }],
      questions: [{ id: QUESTION_ID, courseId: COURSE_ID, sessionId: SESSION_ID }],
    })
    await prepareCourse(repo, store)
    // STT non sollicité pour une question texte : un recognizer qui échoue le prouve.
    const fixture = makeFixtureSynthesizer()
    const voice = new VoiceGenerationEngine({ synthesizer: fixture.synthesizer })
    const recognizer = new VoiceRecognitionEngine({
      recognizer: async () => {
        throw new Error("STT ne doit pas être appelé pour une question texte")
      },
    })
    const generator = new LLMScriptGenerator(new FakeLLM([JSON.stringify(liveDraftFr)]))
    const liveEngine = new LiveTutorEngine({ generator, voice, store, recognizer })
    const payload = {
      questionId: QUESTION_ID,
      sessionId: SESSION_ID,
      courseId: COURSE_ID,
      text: "Pourquoi l'hexokinase consomme-t-elle de l'ATP ?",
      snapshot: { playheadMs: 4000 },
    }
    const outcome = await runAnswerJob(
      { id: ANSWER_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "answer_question", payload, attempts: 1 },
      "worker-test",
      { repo, liveEngine, voice, recognizer, store, logger: silentLogger },
    )
    expect(outcome.ok).toBe(true)
    const question = repo.questions.get(QUESTION_ID)!
    expect(question.status).toBe("completed")
    expect(question.detectedLanguage).toBeNull()

    // Deuxième question : vide → échec explicite, question marquée failed.
    const emptyQuestionId = "77777777-7777-4777-8777-777777777777"
    repo.questions.set(emptyQuestionId, {
      id: emptyQuestionId,
      status: "queued",
      text: null,
      transcript: null,
      detectedLanguage: null,
      answerLanguage: null,
      segments: [],
      checkQuestion: null,
      error: null,
      latency: null,
      completed: false,
    })
    const failed = await runAnswerJob(
      {
        id: "88888888-8888-4888-8888-888888888888",
        userId: USER_ID,
        courseId: COURSE_ID,
        kind: "answer_question",
        payload: { ...payload, questionId: emptyQuestionId, text: "   " },
        attempts: 1,
      },
      "worker-test",
      { repo, liveEngine, voice, recognizer, store, logger: silentLogger },
    )
    expect(failed.ok).toBe(false)
    expect(repo.questions.get(emptyQuestionId)!.status).toBe("failed")
    expect(repo.questions.get(emptyQuestionId)!.error).toContain("Question vide")
  })

  it("échoue proprement quand Gemini STT n'est pas configuré pour une question vocale", async () => {
    const store = new MemoryAssetStore()
    const repo = new MemoryWorkerRepository({
      jobs: [{ id: ANSWER_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "answer_question", payload: {}, attempts: 1 }],
      questions: [{ id: QUESTION_ID, courseId: COURSE_ID, sessionId: SESSION_ID }],
    })
    const fixture = makeFixtureSynthesizer()
    const voice = new VoiceGenerationEngine({ synthesizer: fixture.synthesizer })
    const recognizer = new VoiceRecognitionEngine({ keys: [] })
    const generator = new LLMScriptGenerator(new FakeLLM([JSON.stringify(liveDraftFr)]))
    const liveEngine = new LiveTutorEngine({ generator, voice, store, recognizer })
    const payload = {
      questionId: QUESTION_ID,
      sessionId: SESSION_ID,
      courseId: COURSE_ID,
      text: null,
      audioBase64: wavBase64(1200),
      audioMime: "audio/wav",
      snapshot: { playheadMs: 4000 },
      idTag: "wstt",
    }
    const outcome = await runAnswerJob(
      { id: ANSWER_JOB_ID, userId: USER_ID, courseId: COURSE_ID, kind: "answer_question", payload, attempts: 1 },
      "worker-test",
      { repo, liveEngine, voice, recognizer, store, logger: silentLogger },
    )
    expect(outcome.ok).toBe(false)
    expect(outcome.ok === false && outcome.error).toBe(GEMINI_STT_NOT_CONFIGURED)
    const question = repo.questions.get(QUESTION_ID)!
    expect(question.status).toBe("failed")
    expect(question.error).toBe(GEMINI_STT_NOT_CONFIGURED)
    expect(question.completed).toBe(true)
  })

  it("filtre les commandes LIVE archivées (jamais ERASE ni couche leçon)", () => {
    const archived = [
      {
        id: "live-abc-1",
        type: "TEXT",
        content: "note",
        position: { x: 10, y: 10, w: 200, h: 60 },
        box: { x: 10, y: 10, w: 200, h: 60 },
        triggerAtMs: 0,
        durationMs: 800,
        layer: "live",
        resolvedStyle: {
          color: "#1f2a44",
          fontSize: 34,
          handwriting: true,
          font: "caveat",
          strokeWidth: 3.5,
          roughness: 1.25,
          align: "left",
        },
        resolvedAnimation: { type: "write", durationMs: 800 },
      },
      {
        id: "live-abc-2",
        type: "ERASE",
        content: { scope: "lesson" },
        position: { x: 0, y: 0, w: 20, h: 20 },
        box: null,
        triggerAtMs: 100,
        durationMs: 300,
        layer: "live",
        resolvedStyle: {
          color: "#1f2a44",
          fontSize: 34,
          handwriting: true,
          font: "caveat",
          strokeWidth: 3.5,
          roughness: 1.25,
          align: "left",
        },
        resolvedAnimation: { type: "fade", durationMs: 300 },
      },
      { id: "pas-une-commande" },
    ]
    const parsed = parseArchivedLiveCommands(archived)
    expect(parsed.map((command) => command.id)).toEqual(["live-abc-1"])
    expect(parseArchivedLiveCommands(null)).toEqual([])
  })
})
