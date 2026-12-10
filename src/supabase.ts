// ---------------------------------------------------------------------------
// Supabase client — Partner OS persistence layer
// Config: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (preferováno, server-side)
//         nebo SUPABASE_ANON_KEY (fallback) — v .keys.json nebo env.
//
// POZOR: gateway je server-side služba. Service_role obchází RLS, takže na
// tabulkách lze (a má být) zapnuté RLS bez policies. Service_role klíč NESMÍ
// skončit v klientovi — jen na serveru, kde běží gateway.
// ---------------------------------------------------------------------------

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dir = dirname(fileURLToPath(import.meta.url))

function loadSupabaseConfig(): { url: string; key: string; role: 'service_role' | 'anon' } | null {
  // Env — service_role preferováno
  const url = process.env['SUPABASE_URL']
  const envService = process.env['SUPABASE_SERVICE_ROLE_KEY']
  const envAnon    = process.env['SUPABASE_ANON_KEY']
  if (url && envService) return { url, key: envService, role: 'service_role' }
  if (url && envAnon)    return { url, key: envAnon, role: 'anon' }

  // .keys.json
  try {
    const path = resolve(__dir, '../.keys.json')
    const keys = JSON.parse(readFileSync(path, 'utf8')) as {
      supabaseUrl?: string
      supabaseServiceRoleKey?: string
      supabaseAnonKey?: string
    }
    if (keys.supabaseUrl && keys.supabaseServiceRoleKey) {
      return { url: keys.supabaseUrl, key: keys.supabaseServiceRoleKey, role: 'service_role' }
    }
    if (keys.supabaseUrl && keys.supabaseAnonKey) {
      return { url: keys.supabaseUrl, key: keys.supabaseAnonKey, role: 'anon' }
    }
  } catch { /* no file */ }

  return null
}

let _client: SupabaseClient | null = null

export function getSupabase(): SupabaseClient | null {
  if (_client) return _client
  const cfg = loadSupabaseConfig()
  if (!cfg) return null
  if (cfg.role === 'anon') {
    // Varování: na anon klíči RLS blokuje přístup. Doplň SUPABASE_SERVICE_ROLE_KEY.
    console.warn('[supabase] Používám ANON klíč — po zapnutí RLS přestane fungovat. Nastav SUPABASE_SERVICE_ROLE_KEY.')
  }
  _client = createClient(cfg.url, cfg.key, { auth: { persistSession: false } })
  return _client
}

export function isSupabaseConfigured(): boolean {
  return !!loadSupabaseConfig()
}
