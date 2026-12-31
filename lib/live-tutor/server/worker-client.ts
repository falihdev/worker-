/**
 * Client HTTP minimal vers le worker Docker (réveil + sonde de santé).
 * Aucun import Next.js : testable et réutilisable.
 */

export interface WorkerEndpointConfig {
  baseUrl: string | null
  secret: string | null
  configured: boolean
}

export function getWorkerConfig(): WorkerEndpointConfig {
  const raw = (process.env.LIVE_TUTOR_WORKER_URL ?? "").trim().replace(/\/+$/, "")
  const baseUrl = raw ? (/^https?:\/\//i.test(raw) ? raw : `http://${raw}`) : null
  return {
    baseUrl,
    secret: (process.env.LIVE_TUTOR_WORKER_SECRET ?? "").trim() || null,
    configured: Boolean(baseUrl),
  }
}

/** Réveille la boucle de réservation du worker. Retourne false s'il est injoignable. */
export async function wakeWorker(timeoutMs = 2500): Promise<boolean> {
  const config = getWorkerConfig()
  if (!config.baseUrl) return false
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (config.secret) headers["x-worker-secret"] = config.secret
    const response = await fetch(`${config.baseUrl}/wake`, {
      method: "POST",
      headers,
      body: "{}",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    })
    return response.ok
  } catch {
    return false
  }
}

export interface WorkerHealth {
  ok: boolean
  busy?: boolean
}

export async function fetchWorkerHealth(timeoutMs = 2000): Promise<WorkerHealth | null> {
  const config = getWorkerConfig()
  if (!config.baseUrl) return null
  try {
    const response = await fetch(`${config.baseUrl}/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return null
    const body = (await response.json()) as WorkerHealth
    return body && typeof body === "object" ? body : null
  } catch {
    return null
  }
}

interface ProbeCache {
  at: number
  value: { configured: boolean; reachable: boolean }
}

let probeCache: ProbeCache | null = null

/** Sonde `/health` avec un cache mémoire court (10 s) pour la route de configuration. */
export async function probeWorker(options: { force?: boolean; cacheMs?: number } = {}): Promise<{
  configured: boolean
  reachable: boolean
}> {
  const config = getWorkerConfig()
  if (!config.configured) return { configured: false, reachable: false }
  const cacheMs = options.cacheMs ?? 10_000
  if (!options.force && probeCache && Date.now() - probeCache.at < cacheMs) {
    return { ...probeCache.value, configured: true }
  }
  // Le superviseur local relance le worker en ~1 s : on laisse une courte fenêtre
  // avant de signaler « worker injoignable » afin d'éviter un faux avertissement.
  let health = await fetchWorkerHealth()
  for (let attempt = 0; !health?.ok && attempt < 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    health = await fetchWorkerHealth()
  }
  const value = { configured: true, reachable: Boolean(health?.ok) }
  probeCache = { at: Date.now(), value }
  return value
}
