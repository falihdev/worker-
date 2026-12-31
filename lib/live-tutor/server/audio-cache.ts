import type { NarrationBookmark } from "../contracts"
import { audioCacheKey, chunkAudioCacheKey } from "../cache-keys"
import type { AssetStore, StoredAsset } from "./asset-store"
import type { VoiceGenerationEngine } from "./voice-generation"

/**
 * AudioCacheManager
 *
 * Cache audio adressé par contenu. La clé est le hash du matériau de cache
 * fourni par `VoiceGenerationEngine` : version moteur + SSML normalisé + voix
 * + débit + tonalité. Un contenu identique n'est jamais resynthétisé, même
 * pour un autre cours ou un autre utilisateur.
 */

export interface CachedSpeech {
  audio: Buffer
  durationMs: number
  bookmarks: NarrationBookmark[]
  voiceName: string
  cacheKey: string
  assetId: string | null
  cached: boolean
}

interface SpeechMetadata {
  durationMs?: number
  bookmarks?: NarrationBookmark[]
  voiceName?: string
}

export class AudioCacheManager {
  private readonly store: AssetStore
  private readonly voice: VoiceGenerationEngine

  constructor(store: AssetStore, voice: VoiceGenerationEngine) {
    this.store = store
    this.voice = voice
  }

  cacheKeyFor(ssml: string): Promise<string> {
    return audioCacheKey(this.voice.cacheMaterial(ssml))
  }

  async getOrSynthesize(ssml: string, options: { timeoutMs?: number } = {}): Promise<CachedSpeech> {
    const cacheKey = await this.cacheKeyFor(ssml)
    const existing = await this.store.find("beat_audio", cacheKey)
    if (existing) {
      const metadata = existing.metadata as SpeechMetadata
      if (metadata.durationMs !== undefined && metadata.bookmarks) {
        const bytes = await this.store.download(existing.storagePath)
        return {
          audio: Buffer.from(bytes),
          durationMs: metadata.durationMs,
          bookmarks: metadata.bookmarks,
          voiceName: metadata.voiceName ?? "",
          cacheKey,
          assetId: existing.id,
          cached: true,
        }
      }
    }
    const speech = await this.voice.synthesize(ssml, options)
    const saved = await this.store.save({
      kind: "beat_audio",
      cacheKey,
      bytes: speech.audio,
      mimeType: "audio/wav",
      metadata: {
        durationMs: speech.durationMs,
        bookmarks: speech.bookmarks,
        voiceName: speech.voiceName,
      },
    })
    return {
      audio: speech.audio,
      durationMs: speech.durationMs,
      bookmarks: speech.bookmarks,
      voiceName: speech.voiceName,
      cacheKey,
      assetId: saved.id,
      cached: false,
    }
  }

  /** Enregistre (ou retrouve) l'audio concaténé d'une scène. */
  async storeChunk(input: {
    audio: Buffer
    beatKeys: string[]
    gapsMs: number[]
    engineVersion: string
    sampleRate: number
    channels: number
    durationMs: number
  }): Promise<{ asset: StoredAsset; cacheKey: string; cached: boolean }> {
    const cacheKey = await chunkAudioCacheKey({
      engineVersion: input.engineVersion,
      beatKeys: input.beatKeys,
      gapsMs: input.gapsMs,
      sampleRate: input.sampleRate,
      channels: input.channels,
    })
    const existing = await this.store.find("chunk_audio", cacheKey)
    if (existing) return { asset: existing, cacheKey, cached: true }
    const asset = await this.store.save({
      kind: "chunk_audio",
      cacheKey,
      bytes: input.audio,
      mimeType: "audio/wav",
      metadata: { durationMs: input.durationMs },
    })
    return { asset, cacheKey, cached: false }
  }
}
