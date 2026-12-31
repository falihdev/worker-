"use client"

import { useEffect, useRef } from "react"
import type { RealtimePostgresChangesPayload } from "@supabase/supabase-js"

import { createClient } from "@/lib/supabase/client"

/**
 * Abonnement Supabase Realtime (Postgres Changes) best-effort.
 *
 * Utilisé comme accélérateur : la progression des jobs et des questions est
 * toujours doublée d'un sondage HTTP de secours. En cas d'échec Realtime
 * (WebSocket bloqué, RLS, réseau), le hook reste silencieux et le sondage
 * prend le relais.
 */

export type PostgresChangeEvent = "INSERT" | "UPDATE" | "DELETE" | "*"

export interface PostgresChangeOptions {
  table: string
  event?: PostgresChangeEvent
  /** Filtre Supabase Realtime, ex. `session_id=eq.<uuid>`. */
  filter?: string
  enabled?: boolean
  onChange: (payload: RealtimePostgresChangesPayload<Record<string, unknown>>) => void
}

export function usePostgresChange({
  table,
  event = "*",
  filter,
  enabled = true,
  onChange,
}: PostgresChangeOptions): void {
  const callbackRef = useRef(onChange)
  useEffect(() => {
    callbackRef.current = onChange
  }, [onChange])

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return
    let cancelled = false
    let cleanup: (() => void) | null = null

    void (async () => {
      try {
        const supabase = createClient()
        let token: string | null = null
        try {
          const { data } = await supabase.auth.getSession()
          token = data.session?.access_token ?? null
        } catch {
          /* session illisible : Realtime échouera proprement */
        }
        if (cancelled) return
        try {
          const realtime = (supabase as unknown as { realtime?: { setAuth?: (value: string | null) => Promise<void> | void } }).realtime
          if (realtime && typeof realtime.setAuth === "function") {
            await Promise.resolve(realtime.setAuth(token))
          }
        } catch {
          /* best-effort : le client Realtime se resynchronise seul */
        }
        if (cancelled) return

        const channelName = `live-tutor:${table}:${filter ?? "all"}:${Date.now().toString(36)}:${Math.random()
          .toString(36)
          .slice(2, 8)}`
        const channel = supabase
          .channel(channelName)
          .on(
            "postgres_changes",
            { event, schema: "public", table, ...(filter ? { filter } : {}) },
            (payload: RealtimePostgresChangesPayload<Record<string, unknown>>) => {
              callbackRef.current(payload)
            },
          )
          .subscribe()
        cleanup = () => {
          try {
            void supabase.removeChannel(channel)
          } catch {
            /* ignore */
          }
        }
        if (cancelled) {
          cleanup()
          cleanup = null
        }
      } catch (error) {
        if (!cancelled) {
          console.warn("[live-tutor] Realtime indisponible (sondage de secours actif) :", error instanceof Error ? error.message : error)
        }
      }
    })()

    return () => {
      cancelled = true
      cleanup?.()
    }
  }, [table, event, filter, enabled])
}
