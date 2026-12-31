/**
 * Encodage WAV PCM 16 bits mono (16 kHz pour le STT Gemini) — fonctions pures,
 * utilisables dans le navigateur (enregistreur micro) et testables sous Node.
 */

export const TARGET_SAMPLE_RATE = 16_000

/** Fusionne des blocs PCM mono en un seul tableau. */
export function mergeAudioChunks(chunks: Float32Array[]): Float32Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

/** Rééchantillonnage linéaire (suffisant pour de la voix, sans dépendance). */
export function resampleLinear(samples: Float32Array, inputRate: number, outputRate: number): Float32Array {
  if (!Number.isFinite(inputRate) || inputRate <= 0 || !Number.isFinite(outputRate) || outputRate <= 0) {
    throw new Error("Fréquence d'échantillonnage invalide")
  }
  if (samples.length === 0) return new Float32Array(0)
  if (Math.round(inputRate) === Math.round(outputRate)) return samples.slice()
  const ratio = inputRate / outputRate
  const length = Math.max(1, Math.round(samples.length / ratio))
  const output = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    const sourcePos = i * ratio
    const i0 = Math.min(samples.length - 1, Math.floor(sourcePos))
    const i1 = Math.min(samples.length - 1, i0 + 1)
    const frac = sourcePos - i0
    output[i] = samples[i0]! * (1 - frac) + samples[i1]! * frac
  }
  return output
}

function writeAscii(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
}

/** Encode des échantillons flottants [-1, 1] en WAV PCM 16 bits mono. */
export function encodeWavPcm16(samples: Float32Array, sampleRate: number): Uint8Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error("Fréquence d'échantillonnage invalide")
  const dataSize = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  writeAscii(view, 0, "RIFF")
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(view, 8, "WAVE")
  writeAscii(view, 12, "fmt ")
  view.setUint32(16, 16, true) // taille du bloc fmt
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, Math.round(sampleRate), true)
  view.setUint32(28, Math.round(sampleRate) * 2, true) // octets par seconde
  view.setUint16(32, 2, true) // alignement des blocs
  view.setUint16(34, 16, true) // bits par échantillon
  writeAscii(view, 36, "data")
  view.setUint32(40, dataSize, true)
  let offset = 44
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i]!
    const sample = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0
    view.setInt16(offset, sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff), true)
    offset += 2
  }
  return new Uint8Array(buffer)
}

/** Base64 sûr pour de gros volumes (découpage en blocs). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

export interface EncodedWav {
  base64: string
  sampleRate: number
  durationMs: number
  byteLength: number
}

/** Rééchantillonne vers 16 kHz puis encode en WAV base64 prêt pour l'API. */
export function encodePcmToWavBase64(
  samples: Float32Array,
  inputRate: number,
  targetRate: number = TARGET_SAMPLE_RATE,
): EncodedWav {
  const resampled = resampleLinear(samples, inputRate, targetRate)
  const wav = encodeWavPcm16(resampled, targetRate)
  return {
    base64: bytesToBase64(wav),
    sampleRate: targetRate,
    durationMs: Math.round((resampled.length / targetRate) * 1000),
    byteLength: wav.byteLength,
  }
}

/** Niveau RMS d'un bloc d'échantillons (0..1) pour le vumètre du micro. */
export function rmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i += 1) sum += samples[i]! * samples[i]!
  return Math.min(1, Math.sqrt(sum / samples.length))
}
