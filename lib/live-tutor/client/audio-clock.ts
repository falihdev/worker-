/**
 * Horloge audio maîtresse du Medical AI Live Tutor.
 *
 * Le temps de référence de la synchronisation est l'audio réellement joué, pas
 * une chaîne de `setTimeout` : chaque frame de lecture appelle `getPosition()`
 * puis transmet la position mesurée au `LectureSynchronizationEngine`
 * (`syncPosition` / `syncLivePosition`). Les commandes du tableau sont donc
 * déclenchées exactement aux bookmarks mesurés par le moteur TTS.
 *
 * Deux moteurs interchangeables :
 * - `WebAudioClock` : Web Audio API (`AudioContext`, `AudioBufferSourceNode`),
 *   préchargement du morceau suivant, pause = arrêt + mémorisation de position,
 *   reprise = nouveau `AudioBufferSourceNode` au bon offset ;
 * - `HtmlAudioClock` : repli `HTMLAudioElement` si Web Audio est indisponible.
 *
 * Aucun import DOM au chargement : le module est testable sous Node avec un
 * contexte audio et un `fetch` injectés.
 */

export interface AudioTrack {
  id: string
  /** Position absolue du début de la piste dans l'horloge (ms). */
  startMs: number
  /** Durée de la piste dans la timeline (ms). */
  durationMs: number
  url: string
}

export type AudioClockStatus = "idle" | "loading" | "playing" | "paused" | "ended" | "error"
export type AudioClockMode = "webaudio" | "html-audio"

/** Sous-ensemble structurel d'AudioContext utilisé par l'horloge (injectable en test). */
export interface AudioBufferLike {
  duration: number
}

export interface AudioBufferSourceLike {
  buffer: AudioBufferLike | null
  playbackRate: { value: number }
  connect(destination: unknown): void
  disconnect?(): void
  start(when?: number, offset?: number): void
  stop(when?: number): void
  onended: (() => void) | null
}

export interface AudioContextLike {
  readonly currentTime: number
  readonly state: string
  readonly destination: unknown
  createBufferSource(): AudioBufferSourceLike
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>
  resume(): Promise<void>
  close(): Promise<void>
}

export interface AudioClockOptions {
  tracks: AudioTrack[]
  onError?: (message: string) => void
  preferHtmlAudio?: boolean
  /** Injections (tests / environnements particuliers). */
  fetchImpl?: (input: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>
  createContext?: () => AudioContextLike
}

export interface AudioClock {
  readonly mode: AudioClockMode
  getStatus(): AudioClockStatus
  /** Position absolue mesurée (ms) dans la timeline de l'horloge. */
  getPosition(): number
  getDurationMs(): number
  setTracks(tracks: AudioTrack[]): void
  /** Précharge le premier buffer (et le suivant). */
  load(): Promise<void>
  /** Démarre (ou redémarre) la lecture à `positionMs` avec le débit donné. */
  playFrom(positionMs: number, rate?: number): Promise<void>
  /**
   * `true` si le navigateur a refusé le démarrage automatique de l'audio
   * (contexte Web Audio suspendu ou `HTMLAudioElement.play()` refusé).
   * L'horloge reste alors figée à la position demandée, sans dérive.
   */
  isAutoplayBlocked?(): boolean
  pause(): void
  /** Fige l'horloge à `positionMs` sans lecture. */
  pauseAt(positionMs: number): void
  setRate(rate: number): void
  stop(): void
  dispose(): void
}

export const MIN_CLOCK_RATE = 0.25
export const MAX_CLOCK_RATE = 4

export function clampClockRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1
  return Math.min(MAX_CLOCK_RATE, Math.max(MIN_CLOCK_RATE, rate))
}

export function normalizeTracks(tracks: AudioTrack[]): AudioTrack[] {
  return tracks
    .filter(
      (track) =>
        track &&
        typeof track.id === "string" &&
        Number.isFinite(track.startMs) &&
        Number.isFinite(track.durationMs) &&
        track.durationMs > 0 &&
        typeof track.url === "string",
    )
    .map((track) => ({ ...track, startMs: Math.max(0, track.startMs), durationMs: Math.max(0, track.durationMs) }))
    .sort((a, b) => a.startMs - b.startMs)
}

/** Index de la piste contenant `positionMs` (ou la suivante en cas de trou). */
export function resolveTrackIndex(tracks: AudioTrack[], positionMs: number): number {
  if (!tracks.length) return -1
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!
    if (positionMs >= track.startMs && positionMs < track.startMs + track.durationMs) return i
  }
  for (let i = 0; i < tracks.length; i += 1) {
    if (tracks[i]!.startMs > positionMs) return i
  }
  return -1
}

export function tracksDurationMs(tracks: AudioTrack[]): number {
  let end = 0
  for (const track of tracks) end = Math.max(end, track.startMs + track.durationMs)
  return end
}

function errorMessageOf(error: unknown): string {
  const code = (error as { code?: string } | null)?.code
  if (typeof code === "string" && code) return code
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function clockDisposedError(): Error {
  const error = new Error("clock-disposed") as Error & { code?: string }
  error.code = "clock-disposed"
  return error
}

function readWebAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as { AudioContext?: new () => AudioContext; webkitAudioContext?: new () => AudioContext }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

function defaultCreateContext(): AudioContextLike {
  const Ctor = readWebAudioContextCtor()
  if (!Ctor) {
    const error = new Error("webaudio-unavailable") as Error & { code?: string }
    error.code = "webaudio-unavailable"
    throw error
  }
  return new Ctor() as unknown as AudioContextLike
}

// ---------------------------------------------------------------------------
// Web Audio : horloge maîtresse
// ---------------------------------------------------------------------------

export class WebAudioClock implements AudioClock {
  readonly mode: AudioClockMode = "webaudio"

  private tracks: AudioTrack[]
  private readonly onError?: (message: string) => void
  private readonly fetchImpl: NonNullable<AudioClockOptions["fetchImpl"]>
  private readonly createContext: () => AudioContextLike

  private ctx: AudioContextLike | null = null
  private source: AudioBufferSourceLike | null = null
  private readonly buffers = new Map<string, AudioBufferLike>()
  private readonly loading = new Map<string, Promise<AudioBufferLike>>()

  private status: AudioClockStatus = "idle"
  private rate = 1
  private currentIndex = 0
  private anchorCtxTime = 0
  private anchorPositionMs = 0
  private pausedPositionMs = 0
  /** Incrémenté à chaque arrêt/remplacement : invalide les démarrages asynchrones obsolètes. */
  private generation = 0
  private disposed = false

  constructor(options: AudioClockOptions) {
    this.tracks = normalizeTracks(options.tracks)
    this.onError = options.onError
    this.fetchImpl =
      options.fetchImpl ??
      ((url: string) => fetch(url).then((response) => response as unknown as { ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }))
    this.createContext = options.createContext ?? defaultCreateContext
  }

  getStatus(): AudioClockStatus {
    return this.status
  }

  getDurationMs(): number {
    return tracksDurationMs(this.tracks)
  }

  getRate(): number {
    return this.rate
  }

  isAutoplayBlocked(): boolean {
    if (this.status !== "playing") return false
    const state = this.ctx?.state
    // « suspended » (autoplay refusé) ou « interrupted » (Safari / interruption OS) :
    // currentTime n'avance pas tant que le contexte n'est pas « running ».
    return state !== undefined && state !== "running" && state !== "closed"
  }

  private bufferKey(track: AudioTrack): string {
    return `${track.id}|${track.url}`
  }

  private ensureContext(): AudioContextLike {
    if (this.disposed) throw clockDisposedError()
    if (!this.ctx) this.ctx = this.createContext()
    return this.ctx
  }

  private stopSource(): void {
    if (this.source) {
      const source = this.source
      this.source = null
      try {
        source.onended = null
      } catch {
        /* ignore */
      }
      try {
        source.stop()
      } catch {
        /* déjà arrêté */
      }
      try {
        source.disconnect?.()
      } catch {
        /* ignore */
      }
    }
  }

  private fail(error: unknown): void {
    if (this.disposed) return
    this.generation += 1
    this.stopSource()
    this.status = "error"
    const message = errorMessageOf(error)
    console.warn("[live-tutor] Horloge audio en erreur :", message)
    this.onError?.(message)
  }

  private loadBuffer(track: AudioTrack): Promise<AudioBufferLike> {
    if (this.disposed) return Promise.reject(clockDisposedError())
    const key = this.bufferKey(track)
    const cached = this.buffers.get(key)
    if (cached) return Promise.resolve(cached)
    const existing = this.loading.get(key)
    if (existing) return existing
    const promise = (async () => {
      if (!track.url) {
        const error = new Error("audio-unavailable") as Error & { code?: string }
        error.code = "audio-unavailable"
        throw error
      }
      let response: { ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> } | null = null
      try {
        response = await this.fetchImpl(track.url)
      } catch {
        if (this.disposed) throw clockDisposedError()
        const error = new Error("audio-unavailable") as Error & { code?: string }
        error.code = "audio-unavailable"
        throw error
      }
      if (this.disposed) throw clockDisposedError()
      if (!response || !response.ok) {
        const error = new Error(`HTTP ${response?.status ?? 0}`) as Error & { code?: string }
        error.code = "audio-unavailable"
        throw error
      }
      const data = await response.arrayBuffer()
      let buffer: AudioBufferLike
      try {
        if (this.disposed) throw clockDisposedError()
        buffer = await this.ensureContext().decodeAudioData(data)
      } catch {
        if (this.disposed) throw clockDisposedError()
        const error = new Error("audio-decode-error") as Error & { code?: string }
        error.code = "audio-decode-error"
        throw error
      }
      if (this.disposed) throw clockDisposedError()
      this.buffers.set(key, buffer)
      return buffer
    })().finally(() => {
      this.loading.delete(key)
    })
    this.loading.set(key, promise)
    return promise
  }

  private preload(index: number): void {
    if (this.disposed) return
    const track = this.tracks[index]
    if (!track || !track.url) return
    const key = this.bufferKey(track)
    if (this.buffers.has(key) || this.loading.has(key)) return
    void this.loadBuffer(track).catch(() => undefined)
  }

  async load(): Promise<void> {
    if (this.disposed || !this.tracks.length) return
    this.ensureContext()
    const first = this.tracks[0]!
    try {
      await this.loadBuffer(first)
    } catch (error) {
      if (this.disposed) return
      this.fail(error)
      throw error
    }
    if (this.disposed) return
    this.pausedPositionMs = 0
    this.currentIndex = 0
    this.preload(1)
  }

  private attachSource(index: number, positionMs: number, buffer: AudioBufferLike): void {
    if (this.disposed) return
    this.generation += 1
    this.stopSource()
    let ctx: AudioContextLike
    try {
      ctx = this.ensureContext()
    } catch (error) {
      if (!this.disposed) this.fail(error)
      return
    }
    const track = this.tracks[index]
    if (!track) {
      this.finishEnded()
      return
    }
    const bufferMs = Math.max(0, buffer.duration * 1000)
    const rawOffset = Math.max(0, positionMs - track.startMs)
    const maxOffset = Math.max(0, Math.min(bufferMs, track.durationMs) - 1)
    const offsetMs = Math.min(rawOffset, maxOffset)
    const startPositionMs = track.startMs + offsetMs
    try {
      const src = ctx.createBufferSource()
      src.buffer = buffer
      src.playbackRate.value = this.rate
      src.connect(ctx.destination)
      src.onended = () => {
        if (this.source === src) src.onended = null
      }
      this.source = src
      this.currentIndex = index
      this.anchorCtxTime = ctx.currentTime
      this.anchorPositionMs = startPositionMs
      this.pausedPositionMs = startPositionMs
      this.status = "playing"
      // Autoplay : la reprise est demandée dans le geste utilisateur. Tant que
      // le contexte reste suspendu, `currentTime` n'avance pas : la position
      // reste donc figée exactement au début réel de l'audio.
      if (ctx.state !== "running" && ctx.state !== "closed") void ctx.resume().catch(() => undefined)
      try {
        src.start(0, offsetMs / 1000)
      } catch {
        try {
          src.start(0)
        } catch {
          /* ignore */
        }
      }
      this.preload(index + 1)
    } catch (error) {
      if (!this.disposed) this.fail(error)
    }
  }

  /** Démarre une piste (transition de chunk ou changement de débit). */
  private startTrack(index: number, positionMs: number): void {
    if (this.disposed) return
    const track = this.tracks[index]
    if (!track) {
      this.finishEnded()
      return
    }
    this.stopSource()
    const key = this.bufferKey(track)
    const buffer = this.buffers.get(key)
    if (buffer) {
      this.attachSource(index, positionMs, buffer)
      return
    }
    const token = ++this.generation
    this.status = "loading"
    this.pausedPositionMs = positionMs
    this.loadBuffer(track)
      .then((loaded) => {
        if (this.disposed || token !== this.generation) return
        if (this.tracks[index]?.id !== track.id) return
        this.attachSource(index, positionMs, loaded)
      })
      .catch((error) => {
        if (this.disposed || token !== this.generation) return
        this.fail(error)
      })
  }

  private finishEnded(): void {
    this.generation += 1
    this.stopSource()
    this.status = "ended"
    this.pausedPositionMs = this.getDurationMs()
  }

  async playFrom(positionMs: number, rate = 1): Promise<void> {
    if (this.disposed) return
    this.rate = clampClockRate(rate)
    const total = this.getDurationMs()
    if (!this.tracks.length || total <= 0) {
      this.status = "ended"
      this.pausedPositionMs = 0
      return
    }
    const requested = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0)
    const pos = Math.min(requested, total)
    if (pos >= total) {
      this.generation += 1
      this.stopSource()
      this.status = "ended"
      this.pausedPositionMs = total
      return
    }
    const index = resolveTrackIndex(this.tracks, pos)
    if (index < 0) {
      this.finishEnded()
      return
    }
    const track = this.tracks[index]!
    const key = this.bufferKey(track)
    const buffer = this.buffers.get(key)
    if (buffer) {
      this.attachSource(index, pos, buffer)
      return
    }
    this.stopSource()
    const token = ++this.generation
    this.status = "loading"
    this.pausedPositionMs = pos
    try {
      const loaded = await this.loadBuffer(track)
      if (this.disposed || token !== this.generation) return
      if (this.tracks[index]?.id !== track.id) return
      this.attachSource(index, pos, loaded)
    } catch (error) {
      if (this.disposed || token !== this.generation) return
      this.fail(error)
    }
  }

  getPosition(): number {
    if (this.status !== "playing") {
      return this.status === "ended" ? this.getDurationMs() : this.pausedPositionMs
    }
    const ctx = this.ctx
    const track = this.tracks[this.currentIndex]
    if (!ctx || !track) return this.pausedPositionMs
    const elapsedMs = Math.max(0, (ctx.currentTime - this.anchorCtxTime) * 1000 * this.rate)
    const pos = this.anchorPositionMs + elapsedMs
    const trackEnd = track.startMs + track.durationMs
    if (pos >= trackEnd) {
      const nextIndex = this.currentIndex + 1
      if (nextIndex < this.tracks.length) {
        const next = this.tracks[nextIndex]!
        const overshoot = pos - trackEnd
        const aligned = Math.abs(next.startMs - trackEnd) <= 15
        const nextPos = Math.min(
          aligned ? next.startMs + overshoot : next.startMs,
          next.startMs + next.durationMs,
        )
        this.startTrack(nextIndex, nextPos)
        return Math.min(nextPos, this.getDurationMs())
      }
      this.finishEnded()
      return this.pausedPositionMs
    }
    this.pausedPositionMs = pos
    return pos
  }

  pause(): void {
    if (this.status === "playing") {
      const pos = this.getPosition()
      this.pauseAt(pos)
    } else if (this.status === "loading") {
      this.pauseAt(this.pausedPositionMs)
    }
  }

  pauseAt(positionMs: number): void {
    this.generation += 1
    this.stopSource()
    const total = this.getDurationMs()
    const pos = Math.min(Math.max(0, Number.isFinite(positionMs) ? positionMs : 0), total)
    this.pausedPositionMs = pos
    this.status = total > 0 && pos >= total ? "ended" : "paused"
    const index = resolveTrackIndex(this.tracks, pos)
    if (index >= 0) this.currentIndex = index
  }

  setRate(rate: number): void {
    const next = clampClockRate(rate)
    if (next === this.rate) return
    const wasPlaying = this.status === "playing"
    const pos = wasPlaying ? this.getPosition() : this.pausedPositionMs
    this.rate = next
    if (wasPlaying) {
      const index = resolveTrackIndex(this.tracks, pos)
      if (index >= 0 && pos < this.getDurationMs()) this.startTrack(index, pos)
      else this.finishEnded()
    }
  }

  setTracks(tracks: AudioTrack[]): void {
    if (this.disposed) return
    this.generation += 1
    this.stopSource()
    this.tracks = normalizeTracks(tracks)
    const keep = new Set(this.tracks.map((track) => this.bufferKey(track)))
    for (const key of [...this.buffers.keys()]) {
      if (!keep.has(key)) this.buffers.delete(key)
    }
    this.status = "idle"
    this.currentIndex = 0
    this.anchorCtxTime = 0
    this.anchorPositionMs = 0
    this.pausedPositionMs = 0
    this.preload(0)
  }

  stop(): void {
    this.generation += 1
    this.stopSource()
    this.status = "idle"
    this.pausedPositionMs = 0
    this.currentIndex = 0
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.stopSource()
    this.buffers.clear()
    this.loading.clear()
    const ctx = this.ctx
    this.ctx = null
    if (ctx) {
      try {
        void ctx.close().catch(() => undefined)
      } catch {
        /* ignore */
      }
    }
    this.status = "idle"
  }
}

// ---------------------------------------------------------------------------
// Repli HTMLAudioElement
// ---------------------------------------------------------------------------

function nowPerf(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now()
  return Date.now()
}

function waitForMediaEvent(audio: HTMLAudioElement, event: "loadedmetadata" | "canplay", timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      audio.removeEventListener(event, onReady)
      audio.removeEventListener("error", onError)
      clearTimeout(timer)
    }
    const onReady = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onError = () => {
      if (settled) return
      settled = true
      cleanup()
      const error = new Error("audio-unavailable") as Error & { code?: string }
      error.code = "audio-unavailable"
      reject(error)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      // Un délai dépassé n'est pas fatal : `play()` tranchera.
      resolve()
    }, timeoutMs)
    audio.addEventListener(event, onReady)
    audio.addEventListener("error", onError)
  })
}

function isAutoplayNotAllowed(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name
  const message = errorMessageOf(error)
  return (
    name === "NotAllowedError" ||
    /notallowed|user didn.t interact|play\(\) failed/i.test(message)
  )
}

export class HtmlAudioClock implements AudioClock {
  readonly mode: AudioClockMode = "html-audio"

  private tracks: AudioTrack[]
  private readonly onError?: (message: string) => void
  private autoplayBlocked = false
  private audio: HTMLAudioElement | null = null
  private nextAudio: HTMLAudioElement | null = null
  private status: AudioClockStatus = "idle"
  private rate = 1
  private currentIndex = 0
  private pausedPositionMs = 0
  private anchorPerfMs = 0
  private anchorMediaMs = 0
  private lastMediaMs = 0
  private generation = 0
  private disposed = false

  constructor(options: AudioClockOptions) {
    this.tracks = normalizeTracks(options.tracks)
    this.onError = options.onError
  }

  getStatus(): AudioClockStatus {
    return this.status
  }

  getDurationMs(): number {
    return tracksDurationMs(this.tracks)
  }

  isAutoplayBlocked(): boolean {
    return this.autoplayBlocked
  }

  private ensureAudio(): HTMLAudioElement {
    if (this.disposed) throw clockDisposedError()
    if (!this.audio) {
      const audio = new Audio()
      audio.preload = "auto"
      audio.addEventListener("error", () => {
        if (this.status === "playing" || this.status === "loading") this.fail("audio-unavailable")
      })
      this.audio = audio
    }
    return this.audio
  }

  private fail(error: unknown): void {
    if (this.disposed) return
    this.generation += 1
    this.status = "error"
    try {
      this.audio?.pause()
    } catch {
      /* ignore */
    }
    const message = errorMessageOf(error)
    console.warn("[live-tutor] Horloge audio (HTML) en erreur :", message)
    this.onError?.(message)
  }

  async load(): Promise<void> {
    const first = this.tracks[0]
    if (this.disposed || !first || !first.url || typeof Audio === "undefined") return
    try {
      const preloader = new Audio()
      preloader.preload = "auto"
      preloader.src = first.url
    } catch {
      /* préchargement best-effort */
    }
  }

  private preloadNext(index: number): void {
    if (this.disposed || typeof Audio === "undefined") return
    const next = this.tracks[index]
    if (!next || !next.url) return
    try {
      this.nextAudio = new Audio()
      this.nextAudio.preload = "auto"
      this.nextAudio.src = next.url
    } catch {
      this.nextAudio = null
    }
  }

  private async startTrack(index: number, positionMs: number): Promise<void> {
    if (this.disposed) return
    const track = this.tracks[index]
    if (!track) {
      this.finishEnded()
      return
    }
    if (typeof Audio === "undefined") {
      this.fail("audio-unavailable")
      return
    }
    let audio: HTMLAudioElement
    try {
      audio = this.ensureAudio()
    } catch {
      return
    }
    const token = ++this.generation
    this.status = "loading"
    this.pausedPositionMs = positionMs
    if (audio.src !== track.url) {
      audio.src = track.url
      audio.load()
      try {
        await waitForMediaEvent(audio, "loadedmetadata")
      } catch (error) {
        if (this.disposed || token !== this.generation) return
        this.fail(error)
        return
      }
    }
    if (this.disposed || token !== this.generation) return
    audio.playbackRate = this.rate
    const offsetMs = Math.max(0, Math.min(positionMs - track.startMs, track.durationMs - 1))
    try {
      audio.currentTime = offsetMs / 1000
    } catch {
      /* currentTime indisponible avant métadonnées */
    }
    try {
      await audio.play()
    } catch (error) {
      if (this.disposed || token !== this.generation) return
      if (isAutoplayNotAllowed(error)) {
        // Autoplay refusé : on fige l'horloge au début exact de la piste et on
        // laisse le lecteur proposer un démarrage explicite (geste utilisateur).
        this.autoplayBlocked = true
        this.status = "paused"
        this.pausedPositionMs = positionMs
        try {
          audio.pause()
        } catch {
          /* ignore */
        }
        return
      }
      this.fail(error)
      return
    }
    this.autoplayBlocked = false
    if (this.disposed || token !== this.generation) {
      // `pause()` a été demandé pendant le démarrage asynchrone.
      try {
        audio.pause()
      } catch {
        /* ignore */
      }
      return
    }
    this.currentIndex = index
    this.status = "playing"
    this.lastMediaMs = audio.currentTime * 1000
    this.anchorMediaMs = this.lastMediaMs
    this.anchorPerfMs = nowPerf()
    this.pausedPositionMs = track.startMs + this.lastMediaMs
    this.preloadNext(index + 1)
  }

  async playFrom(positionMs: number, rate = 1): Promise<void> {
    if (this.disposed) return
    this.rate = clampClockRate(rate)
    const total = this.getDurationMs()
    if (!this.tracks.length || total <= 0) {
      this.status = "ended"
      this.pausedPositionMs = 0
      return
    }
    const pos = Math.min(Math.max(0, Number.isFinite(positionMs) ? positionMs : 0), total)
    if (pos >= total) {
      this.generation += 1
      try {
        this.audio?.pause()
      } catch {
        /* ignore */
      }
      this.status = "ended"
      this.pausedPositionMs = total
      return
    }
    const index = resolveTrackIndex(this.tracks, pos)
    if (index < 0) {
      this.finishEnded()
      return
    }
    await this.startTrack(index, pos)
  }

  private finishEnded(): void {
    this.generation += 1
    try {
      this.audio?.pause()
    } catch {
      /* ignore */
    }
    this.status = "ended"
    this.pausedPositionMs = this.getDurationMs()
  }

  getPosition(): number {
    if (this.status !== "playing") {
      return this.status === "ended" ? this.getDurationMs() : this.pausedPositionMs
    }
    const audio = this.audio
    const track = this.tracks[this.currentIndex]
    if (!audio || !track) return this.pausedPositionMs
    const mediaMs = audio.currentTime * 1000
    // `currentTime` est rafraîchi quelques fois par seconde seulement :
    // on interpole entre deux mises à jour, sans jamais reculer.
    if (Math.abs(mediaMs - this.lastMediaMs) >= 1) {
      this.lastMediaMs = mediaMs
      this.anchorMediaMs = mediaMs
      this.anchorPerfMs = nowPerf()
    }
    const interpolated = this.anchorMediaMs + (nowPerf() - this.anchorPerfMs) * this.rate
    const estimated = Math.min(track.durationMs, Math.max(mediaMs, interpolated))
    const pos = track.startMs + estimated
    this.pausedPositionMs = pos
    const trackEnd = track.startMs + track.durationMs
    if (pos >= trackEnd) {
      const nextIndex = this.currentIndex + 1
      if (nextIndex < this.tracks.length) {
        const next = this.tracks[nextIndex]!
        void this.startTrack(nextIndex, next.startMs)
        return Math.min(pos, this.getDurationMs())
      }
      this.finishEnded()
      return this.pausedPositionMs
    }
    return pos
  }

  pause(): void {
    if (this.status === "playing") {
      const pos = this.getPosition()
      this.pauseAt(pos)
    } else if (this.status === "loading") {
      this.pauseAt(this.pausedPositionMs)
    }
  }

  pauseAt(positionMs: number): void {
    this.generation += 1
    this.autoplayBlocked = false
    try {
      this.audio?.pause()
    } catch {
      /* ignore */
    }
    const total = this.getDurationMs()
    const pos = Math.min(Math.max(0, Number.isFinite(positionMs) ? positionMs : 0), total)
    this.pausedPositionMs = pos
    this.status = total > 0 && pos >= total ? "ended" : "paused"
    const index = resolveTrackIndex(this.tracks, pos)
    if (index >= 0) this.currentIndex = index
  }

  setRate(rate: number): void {
    const next = clampClockRate(rate)
    if (next === this.rate) return
    if (this.status === "playing") {
      const pos = this.getPosition()
      this.rate = next
      if (this.audio) {
        this.audio.playbackRate = next
        this.lastMediaMs = this.audio.currentTime * 1000
        this.anchorMediaMs = this.lastMediaMs
        this.anchorPerfMs = nowPerf()
        this.pausedPositionMs = pos
      }
    } else {
      this.rate = next
    }
  }

  setTracks(tracks: AudioTrack[]): void {
    if (this.disposed) return
    this.generation += 1
    try {
      this.audio?.pause()
      if (this.audio) this.audio.removeAttribute("src")
    } catch {
      /* ignore */
    }
    if (this.nextAudio) {
      try {
        this.nextAudio.removeAttribute("src")
      } catch {
        /* ignore */
      }
      this.nextAudio = null
    }
    this.tracks = normalizeTracks(tracks)
    this.status = "idle"
    this.currentIndex = 0
    this.pausedPositionMs = 0
    this.lastMediaMs = 0
    this.anchorMediaMs = 0
  }

  stop(): void {
    this.generation += 1
    this.autoplayBlocked = false
    try {
      this.audio?.pause()
      if (this.audio) this.audio.currentTime = 0
    } catch {
      /* ignore */
    }
    this.status = "idle"
    this.pausedPositionMs = 0
    this.currentIndex = 0
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    try {
      this.audio?.pause()
      if (this.audio) {
        this.audio.removeAttribute("src")
        this.audio.load()
      }
      if (this.nextAudio) {
        this.nextAudio.removeAttribute("src")
      }
    } catch {
      /* ignore */
    }
    this.audio = null
    this.nextAudio = null
    this.status = "idle"
  }
}

/** Fabrique : Web Audio prioritaire, repli HTMLAudioElement. */
export function createAudioClock(options: AudioClockOptions): AudioClock {
  const canWebAudio = Boolean(options.createContext) || readWebAudioContextCtor() !== null
  if (!options.preferHtmlAudio && canWebAudio) {
    return new WebAudioClock(options)
  }
  if (typeof Audio === "undefined") {
    // Environnement sans HTMLAudioElement (SSR, tests) : l'horloge Web Audio
    // reste la seule option ; sans contexte elle signalera l'erreur au chargement.
    return new WebAudioClock(options)
  }
  return new HtmlAudioClock(options)
}
