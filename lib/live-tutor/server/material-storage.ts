import { MAX_SOURCE_MATERIAL_BYTES, type SourceMaterialInput } from "../contracts"
import { sha256Hex } from "../hash"
import { createLiveAdminClient, LIVE_ASSETS_BUCKET } from "./asset-store"

/**
 * Stockage du matériel de cours importé (Live Tutor).
 *
 * Les fichiers sont stockés dans le bucket `live-tutor-assets` sous
 * `source-material/<userId>/...`, distincts des assets compilés (audio, SVG)
 * gérés par `AssetStore`. Le worker les télécharge avec `AssetStore.download()`
 * puis les transmet à la Files API de Gemini avec la clé du seau en cours.
 *
 * Aucune policy Storage n'autorise l'accès direct à `source-material/...` :
 * seules les routes authentifiées (service_role) y accèdent.
 */

export const MATERIAL_ROOT = "source-material"
/** Taille brute maximale d'un morceau JSON (base64 × 4/3 sous la limite Vercel). */
export const MAX_MATERIAL_CHUNK_BYTES = 2_800_000
export const MAX_MATERIAL_CHUNKS = Math.ceil(MAX_SOURCE_MATERIAL_BYTES / MAX_MATERIAL_CHUNK_BYTES)

export function materialPrefixForUser(userId: string): string {
  return `${MATERIAL_ROOT}/${userId}/`
}

/** Vérifie qu'un chemin appartient bien à l'utilisateur et ne sort pas de son préfixe. */
export function assertMaterialPath(storagePath: string, userId: string): void {
  const prefix = materialPrefixForUser(userId)
  if (
    !storagePath.startsWith(prefix) ||
    storagePath.includes("..") ||
    storagePath.includes("//") ||
    storagePath.endsWith("/") ||
    /[\x00-\x1f\\]/.test(storagePath)
  ) {
    throw new Error("Chemin de matériel invalide")
  }
}

/** Nom de fichier sûr pour Storage (sans séparateur ni caractère de contrôle). */
export function safeMaterialName(name: string): string {
  const clean = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120)
  return clean || "materiel"
}

/** Téléverse un fichier de matériel et renvoie son descripteur (hash calculé serveur). */
export async function uploadMaterialObject(input: {
  userId: string
  name: string
  mimeType: string
  bytes: Uint8Array
  storagePath?: string
}): Promise<SourceMaterialInput> {
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_SOURCE_MATERIAL_BYTES) {
    throw new Error("Taille du matériel hors limites")
  }
  const sha256 = await sha256Hex(input.bytes)
  const storagePath =
    input.storagePath ??
    `${materialPrefixForUser(input.userId)}${crypto.randomUUID()}/${safeMaterialName(input.name)}`
  assertMaterialPath(storagePath, input.userId)
  const bucket = createLiveAdminClient().storage.from(LIVE_ASSETS_BUCKET)
  const upload = await bucket.upload(storagePath, input.bytes, {
    contentType: input.mimeType,
    upsert: false,
  })
  if (upload.error) throw new Error(`Téléversement du matériel impossible : ${upload.error.message}`)
  return {
    name: input.name.slice(0, 255),
    mimeType: input.mimeType.slice(0, 120),
    sizeBytes: input.bytes.byteLength,
    sha256,
    storagePath,
  }
}

/** Télécharge un morceau d'upload (chemin vérifié côté utilisateur). */
export async function downloadMaterialObject(storagePath: string): Promise<Uint8Array> {
  const { data, error } = await createLiveAdminClient()
    .storage.from(LIVE_ASSETS_BUCKET)
    .download(storagePath)
  if (error || !data) throw new Error(`Lecture du morceau impossible : ${error?.message ?? "vide"}`)
  return new Uint8Array(await data.arrayBuffer())
}

/** Suppression best-effort d'objets de matériel (ne fait jamais échouer un import). */
export async function deleteMaterialObjects(storagePaths: string[]): Promise<void> {
  const unique = Array.from(new Set(storagePaths.filter(Boolean)))
  if (!unique.length) return
  try {
    await createLiveAdminClient().storage.from(LIVE_ASSETS_BUCKET).remove(unique)
  } catch (error) {
    console.warn("[live-tutor] Nettoyage du matériel impossible :", error)
  }
}
