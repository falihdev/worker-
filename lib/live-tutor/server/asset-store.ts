import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { sha256Hex } from "../hash"

/**
 * Stockage des assets du Live Tutor (worker + routes API).
 *
 * Ce module n'importe ni `server-only` ni `next/*` : il est partagé entre
 * Next.js et le worker Docker. La clé secrète n'est lue que côté processus
 * serveur (jamais exposée au navigateur).
 */

export const LIVE_ASSETS_BUCKET = "live-tutor-assets"

export type LiveAssetKind =
  | "beat_audio"
  | "chunk_audio"
  | "answer_audio"
  | "svg"
  | "image"
  | "json"

export interface StoredAsset {
  id: string
  kind: LiveAssetKind
  cacheKey: string
  storagePath: string
  mimeType: string
  sizeBytes: number
  sha256: string
  metadata: Record<string, unknown>
}

export interface SaveAssetInput {
  kind: LiveAssetKind
  cacheKey: string
  bytes: Uint8Array
  mimeType: string
  metadata?: Record<string, unknown>
}

export interface AssetStore {
  find(kind: LiveAssetKind, cacheKey: string): Promise<StoredAsset | null>
  findById(id: string): Promise<StoredAsset | null>
  save(input: SaveAssetInput): Promise<StoredAsset>
  download(storagePath: string): Promise<Uint8Array>
  signedUrl(storagePath: string, expiresInSeconds: number): Promise<string>
  remove(storagePath: string): Promise<void>
}

export function extensionForMime(mimeType: string): string {
  switch (mimeType) {
    case "audio/wav":
    case "audio/x-wav":
      return "wav"
    case "audio/mpeg":
      return "mp3"
    case "image/svg+xml":
      return "svg"
    case "image/png":
      return "png"
    case "image/jpeg":
      return "jpg"
    case "image/webp":
      return "webp"
    case "application/json":
      return "json"
    default:
      return "bin"
  }
}

function mapRow(row: Record<string, unknown>): StoredAsset {
  return {
    id: String(row.id),
    kind: row.kind as LiveAssetKind,
    cacheKey: String(row.cache_key),
    storagePath: String(row.storage_path),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes ?? 0),
    sha256: String(row.sha256 ?? ""),
    metadata: (row.metadata as Record<string, unknown>) ?? {},
  }
}

/** Client Supabase non typé (tables `live_*` hors du schéma généré). */
export function createLiveAdminClient(): SupabaseClient {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? "").trim()
  const key = (process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim()
  if (!url || !key) {
    throw new Error(
      "Supabase n'est pas configuré pour le Live Tutor : renseignez NEXT_PUBLIC_SUPABASE_URL et SUPABASE_SECRET_KEY.",
    )
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
}

export class SupabaseAssetStore implements AssetStore {
  private readonly client: SupabaseClient
  constructor(client: SupabaseClient) {
    this.client = client
  }

  async find(kind: LiveAssetKind, cacheKey: string): Promise<StoredAsset | null> {
    const { data, error } = await this.client
      .from("live_assets")
      .select("*")
      .eq("kind", kind)
      .eq("cache_key", cacheKey)
      .maybeSingle()
    if (error) throw new Error(`Lecture du cache d'assets impossible : ${error.message}`)
    return data ? mapRow(data as Record<string, unknown>) : null
  }

  async findById(id: string): Promise<StoredAsset | null> {
    const { data, error } = await this.client.from("live_assets").select("*").eq("id", id).maybeSingle()
    if (error) throw new Error(`Lecture de l'asset ${id} impossible : ${error.message}`)
    return data ? mapRow(data as Record<string, unknown>) : null
  }

  async save(input: SaveAssetInput): Promise<StoredAsset> {
    const existing = await this.find(input.kind, input.cacheKey)
    if (existing) return existing
    const sha256 = await sha256Hex(input.bytes)
    const storagePath = `${input.kind}/${input.cacheKey}.${extensionForMime(input.mimeType)}`
    const bucket = this.client.storage.from(LIVE_ASSETS_BUCKET)
    const upload = await bucket.upload(storagePath, input.bytes, {
      contentType: input.mimeType,
      upsert: true,
    })
    if (upload.error) {
      throw new Error(`Téléversement de l'asset ${storagePath} impossible : ${upload.error.message}`)
    }
    const { data, error } = await this.client
      .from("live_assets")
      .upsert(
        {
          kind: input.kind,
          cache_key: input.cacheKey,
          storage_path: storagePath,
          mime_type: input.mimeType,
          size_bytes: input.bytes.byteLength,
          sha256,
          metadata: input.metadata ?? {},
        },
        { onConflict: "kind,cache_key" },
      )
      .select("*")
      .single()
    if (error) throw new Error(`Enregistrement de l'asset ${storagePath} impossible : ${error.message}`)
    return mapRow(data as Record<string, unknown>)
  }

  async download(storagePath: string): Promise<Uint8Array> {
    const { data, error } = await this.client.storage.from(LIVE_ASSETS_BUCKET).download(storagePath)
    if (error || !data) {
      throw new Error(`Téléchargement de l'asset ${storagePath} impossible : ${error?.message ?? "vide"}`)
    }
    return new Uint8Array(await data.arrayBuffer())
  }

  async signedUrl(storagePath: string, expiresInSeconds: number): Promise<string> {
    const { data, error } = await this.client.storage
      .from(LIVE_ASSETS_BUCKET)
      .createSignedUrl(storagePath, expiresInSeconds)
    if (error || !data?.signedUrl) {
      throw new Error(`URL signée impossible pour ${storagePath} : ${error?.message ?? "vide"}`)
    }
    return data.signedUrl
  }

  async remove(storagePath: string): Promise<void> {
    await this.client.storage.from(LIVE_ASSETS_BUCKET).remove([storagePath])
  }
}

/** Implémentation mémoire pour les tests et le développement local. */
export class MemoryAssetStore implements AssetStore {
  private readonly objects = new Map<string, Uint8Array>()
  private readonly assets = new Map<string, StoredAsset>()

  async find(kind: LiveAssetKind, cacheKey: string): Promise<StoredAsset | null> {
    return this.assets.get(`${kind}:${cacheKey}`) ?? null
  }

  async findById(id: string): Promise<StoredAsset | null> {
    for (const asset of this.assets.values()) if (asset.id === id) return asset
    return null
  }

  async save(input: SaveAssetInput): Promise<StoredAsset> {
    const key = `${input.kind}:${input.cacheKey}`
    const existing = this.assets.get(key)
    if (existing) return existing
    const sha256 = await sha256Hex(input.bytes)
    const storagePath = `${input.kind}/${input.cacheKey}.${extensionForMime(input.mimeType)}`
    const asset: StoredAsset = {
      id: `asset-${this.assets.size + 1}`,
      kind: input.kind,
      cacheKey: input.cacheKey,
      storagePath,
      mimeType: input.mimeType,
      sizeBytes: input.bytes.byteLength,
      sha256,
      metadata: input.metadata ?? {},
    }
    this.objects.set(storagePath, new Uint8Array(input.bytes))
    this.assets.set(key, asset)
    return asset
  }

  async download(storagePath: string): Promise<Uint8Array> {
    const bytes = this.objects.get(storagePath)
    if (!bytes) throw new Error(`Asset introuvable : ${storagePath}`)
    return bytes
  }

  async signedUrl(storagePath: string, _expiresInSeconds: number): Promise<string> {
    void _expiresInSeconds
    return `memory://${storagePath}`
  }

  async remove(storagePath: string): Promise<void> {
    this.objects.delete(storagePath)
  }

  /** Accès de test. */
  list(): StoredAsset[] {
    return [...this.assets.values()]
  }

  getBytes(storagePath: string): Uint8Array | undefined {
    return this.objects.get(storagePath)
  }

  /** Accès de test : dépôse des octets bruts à un chemin Storage. */
  putObject(storagePath: string, bytes: Uint8Array): void {
    this.objects.set(storagePath, new Uint8Array(bytes))
  }
}
