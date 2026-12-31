/**
 * Helpers partagés pour la Files API de Gemini (téléversement resumable).
 *
 * Utilisés par `/api/ai/tutor/attachment` (petits fichiers),
 * `/api/ai/tutor/attachment/from-storage` (gros fichiers relayés depuis
 * Supabase Storage) et `/api/ai/tutor/convert` (formats legacy en images).
 */

export const GEMINI_BASE = "https://generativelanguage.googleapis.com"

const UPLOAD_ENDPOINT = `${GEMINI_BASE}/upload/v1beta/files`
/**
 * Les longs enregistrements (100 Mo) peuvent rester en PROCESSING plusieurs
 * minutes. On attend jusqu'à 2 minutes avant de renoncer : analyser un fichier
 * encore en cours de préparation produisait une comparaison vide.
 */
const POLL_MAX_ATTEMPTS = 120
const POLL_DELAY_MS = 1_000

export interface GeminiFile {
  name?: string
  uri?: string
  mimeType?: string
  sizeBytes?: string
  state?: string
}

export class GeminiUploadError extends Error {
  readonly status: number
  /** Corps de la réponse Gemini (tronqué), pour diagnostiquer les 400/415. */
  readonly detail: string

  constructor(status: number, detail = "") {
    super(`upload failed: ${status}`)
    this.name = "GeminiUploadError"
    this.status = status
    this.detail = detail.slice(0, 500)
  }
}

/** Construit une erreur en conservant le message de Gemini, sans clé API. */
async function uploadFailure(response: Response): Promise<GeminiUploadError> {
  const detail = await response.text().catch(() => "")
  return new GeminiUploadError(response.status, detail)
}

export function readGeminiApiKey(): string {
  return (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "").trim()
}

/**
 * Démarre une session d'envoi resumable et renvoie l'URL cible.
 *
 * L'URL renvoyée est une capacité opaque, transmise morceau par morceau à notre
 * route `/chunk` : la clé API ne quitte jamais le serveur et aucun corps de
 * requête ne contient plus de 4 Mo.
 */
export async function startResumableUploadSession(
  apiKey: string,
  input: { sizeBytes: number; mimeType: string; displayName: string },
): Promise<string> {
  if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    throw new GeminiUploadError(0)
  }
  const response = await fetch(UPLOAD_ENDPOINT, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "Content-Type": "application/json",
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(input.sizeBytes),
      "X-Goog-Upload-Header-Content-Type": input.mimeType,
    },
    body: JSON.stringify({ file: { display_name: input.displayName } }),
  })
  if (!response.ok) throw await uploadFailure(response)

  const uploadUrl = response.headers.get("x-goog-upload-url")
  if (!uploadUrl) throw new GeminiUploadError(response.status)
  return uploadUrl
}

/** Démarre le protocole resumable pour un envoi interne (octets en mémoire). */
async function startResumableUpload(
  apiKey: string,
  bytes: Buffer,
  mimeType: string,
  displayName: string,
): Promise<string> {
  return startResumableUploadSession(apiKey, {
    sizeBytes: bytes.length,
    mimeType,
    displayName,
  })
}

async function uploadBytes(
  uploadUrl: string,
  bytes: Buffer,
  mimeType: string,
): Promise<GeminiFile> {
  const response = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Type": mimeType,
      "X-Goog-Upload-Command": "upload, finalize",
      "X-Goog-Upload-Offset": "0",
    },
    body: new Uint8Array(bytes),
  })
  if (!response.ok) throw await uploadFailure(response)

  const payload = (await response.json().catch(() => null)) as { file?: GeminiFile } | null
  const file = payload?.file
  if (!file?.name) throw new GeminiUploadError(response.status)
  return file
}

/**
 * Transmet un morceau à une session resumable ouverte côté serveur.
 *
 * `upload` pour un morceau intermédiaire, `upload, finalize` pour le dernier :
 * dans ce cas Gemini renvoie les métadonnées du fichier.
 */
export async function uploadChunkToGemini(input: {
  uploadUrl: string
  offset: number
  bytes: Buffer
  isFinal: boolean
}): Promise<GeminiFile | null> {
  // Le MIME est déjà déclaré lors de l'ouverture de la session
  // (`X-Goog-Upload-Header-Content-Type`) : aucun Content-Type sur les morceaux,
  // conformément à l'exemple REST de la Files API.
  const response = await fetch(input.uploadUrl, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Offset": String(input.offset),
      "X-Goog-Upload-Command": input.isFinal ? "upload, finalize" : "upload",
    },
    body: new Uint8Array(input.bytes),
  })
  // Selon le serveur d'upload Google, un morceau intermédiaire répond soit 200
  // (`x-goog-upload-status: active`), soit 308 (`Resume Incomplete`). Les deux
  // sont des succès : seul le dernier morceau doit renvoyer les métadonnées.
  if (response.status === 308) {
    if (input.isFinal) throw new GeminiUploadError(308, "upload not finalized")
    return null
  }
  if (!response.ok) throw await uploadFailure(response)
  if (!input.isFinal) return null

  const payload = (await response.json().catch(() => null)) as { file?: GeminiFile } | null
  return payload?.file ?? null
}

/**
 * Attend que le fichier quitte l'état PROCESSING.
 *
 * Un fichier encore en préparation est invisible du modèle : renvoyer son URI
 * quand même donnait une comparaison avec trois listes vides. On préfère donc
 * remonter une erreur explicite (qui déclenche une nouvelle tentative) plutôt
 * qu'un résultat silencieusement faux.
 */
export async function waitForActiveFile(apiKey: string, name: string): Promise<GeminiFile> {
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt += 1) {
    const response = await fetch(`${GEMINI_BASE}/v1beta/${name}`, {
      headers: { "x-goog-api-key": apiKey },
    })
    if (!response.ok) throw await uploadFailure(response)

    const file = (await response.json().catch(() => null)) as GeminiFile | null
    if (file?.state === "ERROR") {
      throw new GeminiUploadError(0, `file state ERROR: ${name}`)
    }
    if (file && file.state !== "PROCESSING") return file
    await new Promise((resolve) => setTimeout(resolve, POLL_DELAY_MS))
  }
  throw new GeminiUploadError(0, `file still PROCESSING: ${name}`)
}

/** Téléverse un fichier (démarrage resumable + envoi final). */
export async function uploadToGemini(
  apiKey: string,
  input: { name: string; mimeType: string; bytes: Buffer },
): Promise<GeminiFile> {
  const uploadUrl = await startResumableUpload(apiKey, input.bytes, input.mimeType, input.name)
  return uploadBytes(uploadUrl, input.bytes, input.mimeType)
}

/** Suppression best-effort de fichiers déjà téléversés. */
export async function deleteGeminiFiles(apiKey: string, names: string[]): Promise<void> {
  await Promise.allSettled(
    names.map((name) =>
      fetch(`${GEMINI_BASE}/v1beta/${name}`, {
        method: "DELETE",
        headers: { "x-goog-api-key": apiKey },
      }),
    ),
  )
}
