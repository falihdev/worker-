/** Utilitaires de hachage déterministes, isomorphes Node / navigateur. */

export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number") {
      return Number.isFinite(value) ? JSON.stringify(value) : "null"
    }
    return JSON.stringify(value) ?? "null"
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`).join(",")}}`
}

const HEX = "0123456789abcdef"

/**
 * SHA-256 (hexadécimal). Utilise Web Crypto, présent nativement dans Node 22
 * et dans tous les navigateurs modernes.
 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  // `Uint8Array<ArrayBufferLike>` n'est pas assignable à `BufferSource` dans
  // les types TS récents ; le contenu est bien un tampon d'octets.
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource)
  const view = new Uint8Array(digest)
  let out = ""
  for (let i = 0; i < view.length; i += 1) {
    out += HEX[view[i] >> 4] + HEX[view[i] & 15]
  }
  return out
}

export async function hashContent(value: unknown): Promise<string> {
  return sha256Hex(canonicalStringify(value))
}
