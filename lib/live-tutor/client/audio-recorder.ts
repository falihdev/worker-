import {
  encodePcmToWavBase64,
  mergeAudioChunks,
  rmsLevel,
  TARGET_SAMPLE_RATE,
} from "./wav-encode"

/**
 * Enregistrement micro du navigateur pour les questions vocales LIVE.
 *
 * Le navigateur capture le micro, rééchantillonne en PCM 16 bits mono 16 kHz
 * et encode un WAV base64 envoyé tel quel à l'API (aucun transcodage côté
 * worker). Durée maximale : 12 s.
 */

export type RecorderErrorCode =
  | "micro-denied"
  | "micro-not-found"
  | "micro-unavailable"
  | "micro-empty"
  | "micro-error"

export class AudioRecorderError extends Error {
  readonly code: RecorderErrorCode
  constructor(code: RecorderErrorCode, message?: string) {
    super(message ?? code)
    this.name = "AudioRecorderError"
    this.code = code
  }
}

export interface RecordedAudio {
  base64: string
  mimeType: "audio/wav"
  durationMs: number
  sampleRate: number
  byteLength: number
}

export interface AudioRecorderSession {
  /** Arrête l'enregistrement et renvoie le WAV encodé (rejette si silence/vide). */
  stop(): Promise<RecordedAudio>
  /** Annule et libère le micro sans produire d'audio. */
  cancel(): void
  getElapsedMs(): number
  isRecording(): boolean
}

export interface AudioRecorderOptions {
  maxDurationMs?: number
  /** Niveau RMS (0..1) du dernier bloc capturé, pour le vumètre. */
  onLevel?: (level: number) => void
  /** Appelé quand la durée maximale est atteinte (le micro est déjà libéré). */
  onAutoStop?: () => void
  /** Appelé environ toutes les 100 ms avec la durée écoulée (ms). */
  onTick?: (elapsedMs: number) => void
}

export const MAX_RECORDING_MS = 12_000
const MIN_CAPTURE_MS = 250
const SILENCE_PEAK_THRESHOLD = 0.0008
const TICK_MS = 100

function stopStream(stream: MediaStream | null): void {
  if (!stream) return
  try {
    for (const track of stream.getTracks()) track.stop()
  } catch {
    /* ignore */
  }
}

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now()
  return Date.now()
}

function peakAmplitude(samples: Float32Array): number {
  let peak = 0
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.abs(samples[i]!)
    if (value > peak) peak = value
  }
  return peak
}

type AudioContextCtor = new () => AudioContext

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as {
    AudioContext?: AudioContextCtor
    webkitAudioContext?: AudioContextCtor
  }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

export async function startAudioRecording(options: AudioRecorderOptions = {}): Promise<AudioRecorderSession> {
  const maxDurationMs = Math.max(1000, Math.round(options.maxDurationMs ?? MAX_RECORDING_MS))

  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function"
  ) {
    throw new AudioRecorderError("micro-unavailable", "getUserMedia indisponible dans ce navigateur")
  }
  const Ctor = getAudioContextCtor()
  if (!Ctor) {
    throw new AudioRecorderError("micro-unavailable", "Web Audio API indisponible dans ce navigateur")
  }

  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    })
  } catch (error) {
    const name = (error as { name?: string } | null)?.name ?? ""
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      throw new AudioRecorderError("micro-denied", "Accès au microphone refusé")
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
      throw new AudioRecorderError("micro-not-found", "Aucun microphone détecté")
    }
    throw new AudioRecorderError("micro-error", `Microphone indisponible (${name || "erreur"})`)
  }

  let ctx: AudioContext
  try {
    ctx = new Ctor()
  } catch {
    stopStream(stream)
    throw new AudioRecorderError("micro-unavailable", "Impossible de créer le contexte audio")
  }

  let source: MediaStreamAudioSourceNode
  let processor: ScriptProcessorNode
  let gain: GainNode
  try {
    source = ctx.createMediaStreamSource(stream)
    processor = ctx.createScriptProcessor(4096, 1, 1)
    gain = ctx.createGain()
    gain.gain.value = 0
    source.connect(processor)
    processor.connect(gain)
    gain.connect(ctx.destination)
  } catch {
    stopStream(stream)
    void ctx.close().catch(() => undefined)
    throw new AudioRecorderError("micro-error", "Initialisation de la capture impossible")
  }

  const chunks: Float32Array[] = []
  let capturing = true
  let cancelled = false
  let finalized = false
  let stopPromise: Promise<RecordedAudio> | null = null
  const startedAt = nowMs()

  const getElapsedMs = (): number => {
    const elapsed = nowMs() - startedAt
    return Math.max(0, Math.min(maxDurationMs, Math.round(elapsed)))
  }

  let tickTimer: ReturnType<typeof setInterval> | null = null
  let autoTimer: ReturnType<typeof setTimeout> | null = null

  const releaseCapture = (): void => {
    if (!capturing) return
    capturing = false
    if (tickTimer !== null) clearInterval(tickTimer)
    if (autoTimer !== null) clearTimeout(autoTimer)
    tickTimer = null
    autoTimer = null
    try {
      processor.onaudioprocess = null
    } catch {
      /* ignore */
    }
    for (const node of [source, processor, gain]) {
      try {
        node.disconnect()
      } catch {
        /* ignore */
      }
    }
    stopStream(stream)
    try {
      void ctx.close().catch(() => undefined)
    } catch {
      /* ignore */
    }
  }

  const autoStop = (): void => {
    if (!capturing || finalized) return
    releaseCapture()
    try {
      options.onAutoStop?.()
    } catch {
      /* le callback ne doit jamais casser l'enregistreur */
    }
  }

  processor.onaudioprocess = (event: AudioProcessingEvent) => {
    if (!capturing || cancelled) return
    try {
      const input = event.inputBuffer.getChannelData(0)
      if (input.length) {
        chunks.push(new Float32Array(input))
        options.onLevel?.(rmsLevel(input))
      }
    } catch {
      /* ignore */
    }
    if (getElapsedMs() >= maxDurationMs) autoStop()
  }

  try {
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined)
  } catch {
    /* ignore */
  }
  if (typeof options.onLevel === "function") options.onLevel(0)
  tickTimer = setInterval(() => {
    if (capturing) options.onTick?.(getElapsedMs())
  }, TICK_MS)
  autoTimer = setTimeout(autoStop, maxDurationMs)

  const stop = (): Promise<RecordedAudio> => {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      releaseCapture()
      finalized = true
      if (cancelled) throw new AudioRecorderError("micro-empty", "Enregistrement annulé")
      const merged = mergeAudioChunks(chunks)
      const sampleRate = Math.max(1, Math.round(ctx.sampleRate || 48_000))
      const durationMs = Math.round((merged.length / sampleRate) * 1000)
      if (merged.length === 0 || durationMs < MIN_CAPTURE_MS) {
        throw new AudioRecorderError("micro-empty", "Enregistrement trop court")
      }
      if (peakAmplitude(merged) < SILENCE_PEAK_THRESHOLD) {
        throw new AudioRecorderError("micro-empty", "Aucun son détecté")
      }
      const encoded = encodePcmToWavBase64(merged, sampleRate, TARGET_SAMPLE_RATE)
      options.onLevel?.(0)
      return {
        base64: encoded.base64,
        mimeType: "audio/wav",
        durationMs: encoded.durationMs,
        sampleRate: encoded.sampleRate,
        byteLength: encoded.byteLength,
      }
    })()
    // Évite les rejets non gérés si l'appelant ignore la promesse.
    stopPromise.catch(() => undefined)
    return stopPromise
  }

  const cancel = (): void => {
    if (finalized) return
    cancelled = true
    releaseCapture()
    finalized = true
  }

  return {
    stop,
    cancel,
    getElapsedMs,
    isRecording: () => capturing,
  }
}
