import crypto from "node:crypto"

/**
 * Lien signé éphémère entre une idée du Tuteur IA et le Live Tutor.
 *
 * Le Live Tutor n'est pas une entrée libre : on n'y accède qu'avec un jeton
 * émis par le Tuteur IA pour une idée précise, accompagnée de son explication
 * détaillée. Le jeton est lié à l'utilisateur et expire rapidement, sans table
 * supplémentaire en base.
 */

export const LIVE_TUTOR_HANDOFF_TTL_MS = 30 * 60 * 1000

export interface LiveTutorHandoffPayload {
  userId: string
  title: string
  context: string
  exp: number
}

function handoffSecret(): string {
  return (
    process.env.SUPABASE_SECRET_KEY ??
    process.env.LIVE_TUTOR_WORKER_SECRET ??
    process.env.NEXTAUTH_SECRET ??
    ""
  ).trim()
}

export function signLiveTutorHandoff(payload: LiveTutorHandoffPayload): string {
  const secret = handoffSecret()
  if (!secret) throw new Error("Secret serveur absent pour signer le passage au Live Tutor.")
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("base64url")
  return `${encoded}.${signature}`
}

/** Vérifie signature, expiration et appartenance : null si le lien est invalide. */
export function verifyLiveTutorHandoff(token: string | undefined, userId: string): LiveTutorHandoffPayload | null {
  const secret = handoffSecret()
  if (!token || !secret) return null
  const [encoded, signature] = token.split(".")
  if (!encoded || !signature) return null
  const expected = crypto.createHmac("sha256", secret).update(encoded).digest("base64url")
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<LiveTutorHandoffPayload>
    if (parsed.userId !== userId) return null
    if (typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null
    if (typeof parsed.title !== "string" || typeof parsed.context !== "string") return null
    if (!parsed.context.trim()) return null
    return {
      userId: parsed.userId,
      title: parsed.title,
      context: parsed.context,
      exp: parsed.exp,
    }
  } catch {
    return null
  }
}
