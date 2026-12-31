/** Manipulation de WAV PCM 16 bits côté worker (TTS Gemini, STT, mixage). */

export interface ParsedWav {
  sampleRate: number
  channels: number
  bitsPerSample: number
  byteRate: number
  dataOffset: number
  dataSize: number
  durationMs: number
}

export function parseWav(buffer: Buffer): ParsedWav {
  if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("WAV invalide : en-tête RIFF/WAVE manquant")
  }
  let offset = 12
  let fmt: { audioFormat: number; channels: number; sampleRate: number; byteRate: number; blockAlign: number; bitsPerSample: number } | null = null
  let dataOffset = -1
  let dataSize = 0
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === "fmt ") {
      let audioFormat = buffer.readUInt16LE(body)
      // WAVE_FORMAT_EXTENSIBLE : le format réel est dans le GUID de sous-format.
      if (audioFormat === 0xfffe && size >= 40) audioFormat = buffer.readUInt16LE(body + 24)
      fmt = {
        audioFormat,
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        byteRate: buffer.readUInt32LE(body + 8),
        blockAlign: buffer.readUInt16LE(body + 12),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      }
    } else if (id === "data") {
      dataOffset = body
      dataSize = Math.min(size, buffer.length - body)
      break
    }
    offset = body + size + (size % 2)
  }
  if (!fmt || dataOffset < 0) throw new Error("WAV invalide : chunks fmt/data introuvables")
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) {
    throw new Error(`WAV non supporté (format ${fmt.audioFormat}, ${fmt.bitsPerSample} bits) : PCM 16 bits attendu`)
  }
  const durationMs = Math.round((dataSize / fmt.byteRate) * 1000)
  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bitsPerSample,
    byteRate: fmt.byteRate,
    dataOffset,
    dataSize,
    durationMs,
  }
}

export function wavDurationMs(buffer: Buffer): number {
  return parseWav(buffer).durationMs
}

export function buildWav(pcm: Buffer, sampleRate = 16_000, channels = 1, bitsPerSample = 16): Buffer {
  const blockAlign = channels * (bitsPerSample / 8)
  const byteRate = sampleRate * blockAlign
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii")
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write("WAVE", 8, "ascii")
  header.write("fmt ", 12, "ascii")
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write("data", 36, "ascii")
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export function silencePcm(durationMs: number, sampleRate = 16_000, channels = 1, bitsPerSample = 16): Buffer {
  const bytesPerMs = (sampleRate * channels * (bitsPerSample / 8)) / 1000
  return Buffer.alloc(Math.round(durationMs * bytesPerMs))
}

export interface WavPiece {
  wav: Buffer
  /** Silence ajouté après ce morceau (ms). */
  gapAfterMs?: number
}

/**
 * Concatène des WAV PCM 16 bits de même format, en insérant des silences.
 * Les décalages de bookmarks sont calculés à partir des durées réelles.
 */
export function concatWavPieces(pieces: WavPiece[]): { wav: Buffer; durationMs: number; offsetsMs: number[] } {
  if (!pieces.length) throw new Error("Aucun morceau audio à concaténer")
  const first = parseWav(pieces[0].wav)
  const parts: Buffer[] = []
  const offsetsMs: number[] = []
  let cursorBytes = 0
  const bytesPerMs = first.byteRate / 1000
  for (const piece of pieces) {
    const parsed = parseWav(piece.wav)
    if (parsed.sampleRate !== first.sampleRate || parsed.channels !== first.channels || parsed.bitsPerSample !== first.bitsPerSample) {
      throw new Error("Concaténation WAV impossible : formats audio différents")
    }
    offsetsMs.push(Math.round(cursorBytes / bytesPerMs))
    const pcm = piece.wav.subarray(parsed.dataOffset, parsed.dataOffset + parsed.dataSize)
    parts.push(pcm)
    cursorBytes += pcm.length
    const gap = Math.max(0, Math.round(piece.gapAfterMs ?? 0))
    if (gap > 0) {
      const silence = silencePcm(gap, parsed.sampleRate, parsed.channels, parsed.bitsPerSample)
      parts.push(silence)
      cursorBytes += silence.length
    }
  }
  const pcm = Buffer.concat(parts)
  const wav = buildWav(pcm, first.sampleRate, first.channels, first.bitsPerSample)
  return { wav, durationMs: Math.round(cursorBytes / bytesPerMs), offsetsMs }
}

/**
 * Encode un signal mono flottant (Float32, [-1, 1]) en WAV PCM 16 bits.
 * Utilisé par les fixtures de test et l'outillage de développement.
 */
export function encodeMonoWav(samples: Float32Array | number[], sampleRate = 16_000): Buffer {
  const pcm = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, Number(samples[i])))
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2)
  }
  return buildWav(pcm, sampleRate, 1, 16)
}

/**
 * Convertit un WAV PCM 16 bits (mono ou multicanal, toute fréquence) en WAV
 * PCM 16 bits mono à la fréquence cible (16 kHz pour le Live Tutor).
 * Gemini TTS renvoie du WAV 24 kHz : cette normalisation garde un format
 * unique pour la concaténation des beats et le cache.
 */
export function toMono16kWav(wav: Buffer, targetSampleRate = 16_000): Buffer {
  const parsed = parseWav(wav)
  const pcm = wav.subarray(parsed.dataOffset, parsed.dataOffset + parsed.dataSize)
  const frameBytes = parsed.channels * 2
  const frameCount = Math.floor(pcm.length / frameBytes)
  if (frameCount <= 0) throw new Error("WAV vide : aucune donnée audio")
  const needsDownmix = parsed.channels > 1
  const needsResample = parsed.sampleRate !== targetSampleRate
  if (!needsDownmix && !needsResample) return wav

  const mono = new Float64Array(frameCount)
  for (let frame = 0; frame < frameCount; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < parsed.channels; channel += 1) {
      sum += pcm.readInt16LE(frame * frameBytes + channel * 2)
    }
    mono[frame] = sum / parsed.channels
  }

  const outFrames = needsResample ? Math.max(1, Math.round((frameCount * targetSampleRate) / parsed.sampleRate)) : frameCount
  const out = Buffer.alloc(outFrames * 2)
  const ratio = needsResample ? parsed.sampleRate / targetSampleRate : 1
  for (let frame = 0; frame < outFrames; frame += 1) {
    const position = frame * ratio
    const index0 = Math.min(frameCount - 1, Math.floor(position))
    const index1 = Math.min(frameCount - 1, index0 + 1)
    const fraction = position - index0
    const value = mono[index0] * (1 - fraction) + mono[index1] * fraction
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value))), frame * 2)
  }
  return buildWav(out, targetSampleRate, 1, 16)
}

/**
 * Retire les silences de début et de fin d'un WAV mono (seuil en amplitude
 * PCM 16 bits, marge conservée de part et d'autre). Un segment entièrement
 * silencieux est renvoyé tel quel.
 */
export function trimWavSilence(wav: Buffer, options: { threshold?: number; padMs?: number } = {}): Buffer {
  const parsed = parseWav(wav)
  const pcm = wav.subarray(parsed.dataOffset, parsed.dataOffset + parsed.dataSize)
  const frameBytes = parsed.channels * 2
  const frameCount = Math.floor(pcm.length / frameBytes)
  if (frameCount <= 0) return wav
  const threshold = Math.max(0, options.threshold ?? 160)
  const padFrames = Math.round(((options.padMs ?? 50) * parsed.sampleRate) / 1000)
  let first = -1
  let last = -1
  for (let frame = 0; frame < frameCount; frame += 1) {
    let peak = 0
    for (let channel = 0; channel < parsed.channels; channel += 1) {
      peak = Math.max(peak, Math.abs(pcm.readInt16LE(frame * frameBytes + channel * 2)))
    }
    if (peak > threshold) {
      if (first < 0) first = frame
      last = frame
    }
  }
  if (first < 0) return wav
  const start = Math.max(0, first - padFrames)
  const end = Math.min(frameCount, last + padFrames + 1)
  if (start === 0 && end === frameCount) return wav
  const slice = Buffer.from(pcm.subarray(start * frameBytes, end * frameBytes))
  return buildWav(slice, parsed.sampleRate, parsed.channels, parsed.bitsPerSample)
}
