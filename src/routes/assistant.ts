// ---------------------------------------------------------------------------
// Assistant — identita asistentky sdílená mezi zařízeními (desktop, iOS, server)
//
// GET /assistant/config   → { config, updatedAt }
// PUT /assistant/config   { config }  (novější updatedAt vyhrává)
//
// Persistováno v Supabase (assistant_settings), jinak jen v paměti procesu.
// ---------------------------------------------------------------------------

import { Hono } from 'hono'
import { getSupabase } from '../supabase.ts'
import { authMiddleware } from '../middleware/auth.ts'

type Config = Record<string, unknown> & { name: string; gender: 'f' | 'm'; formal: boolean; updatedAt: string }

const DEFAULT: Config = { name: 'Eywa', gender: 'f', formal: false, updatedAt: '1970-01-01T00:00:00.000Z' }
const ROW_ID = 'default'
const CACHE_MS = 60_000

let cache: { config: Config; at: number } | null = null

function sanitizeName(raw: unknown): string {
  const s = String(raw ?? '').normalize('NFC').replace(/[^\p{L}\p{N} \-']/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30)
  return s || DEFAULT.name
}

function sanitize(raw: unknown): Config {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const ts = typeof r['updatedAt'] === 'string' && !Number.isNaN(Date.parse(r['updatedAt'])) ? r['updatedAt'] : new Date().toISOString()
  return { ...r, name: sanitizeName(r['name']), gender: r['gender'] === 'm' ? 'm' : 'f', formal: r['formal'] === true, updatedAt: ts }
}

export async function loadAssistantConfig(): Promise<Config> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.config
  const sb = getSupabase()
  if (sb) {
    const { data, error } = await sb.from('assistant_settings').select('config').eq('id', ROW_ID).maybeSingle()
    if (error) console.warn('[assistant] load failed:', error.message)
    else if (data?.config) cache = { config: sanitize(data.config), at: Date.now() }
  }
  cache ??= { config: DEFAULT, at: Date.now() }
  return cache.config
}

/** Úvod systémového promptu se jménem asistentky. */
export async function assistantPersona(role = 'osobní AI asistent'): Promise<string> {
  const c = await loadAssistantConfig()
  const noun = c.gender === 'f' ? role.replace(/asistent\b/, 'asistentka') : role
  return `Jsi ${c.name} — ${noun}. O sobě mluvíš v ${c.gender === 'f' ? 'ženském' : 'mužském'} rodě. Uživateli ${c.formal ? 'vykáš' : 'tykáš'}.`
}

export function assistantRoutes() {
  const app = new Hono()

  app.get('/config', async (c) => {
    const config = await loadAssistantConfig()
    return c.json({ config, updatedAt: config.updatedAt })
  })

  app.put('/config', authMiddleware, async (c) => {
    const body = await c.req.json<{ config?: unknown }>().catch(() => null)
    if (!body?.config || typeof body.config !== 'object') return c.json({ error: 'config required' }, 400)
    if (JSON.stringify(body.config).length > 4000) return c.json({ error: 'config too large' }, 413)

    const incoming = sanitize(body.config)
    const current = await loadAssistantConfig()
    if (Date.parse(incoming.updatedAt) <= Date.parse(current.updatedAt)) {
      return c.json({ config: current, updatedAt: current.updatedAt, stale: true })
    }

    const sb = getSupabase()
    if (sb) {
      const { error } = await sb.from('assistant_settings')
        .upsert({ id: ROW_ID, config: incoming, updated_at: incoming.updatedAt })
      if (error) return c.json({ error: error.message }, 502)
    }
    cache = { config: incoming, at: Date.now() }
    return c.json({ config: incoming, updatedAt: incoming.updatedAt, persisted: !!sb })
  })

  return app
}
