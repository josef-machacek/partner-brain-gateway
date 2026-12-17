// ---------------------------------------------------------------------------
// Kalendáře — Google Calendar API (přes OAuth token z mail.ts) + iCloud CalDAV.
// Sdílí účty i OAuth konfiguraci s mailem. Údaje zůstávají lokálně.
// ---------------------------------------------------------------------------

import { Hono } from 'hono'
import { loadAccounts, refreshAccess, type MailAccount } from './mail.ts'
import { getSupabase } from '../supabase.ts'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface CalEvent {
  account: string
  id:      string
  title:   string
  start:   string   // ISO
  end:     string   // ISO
  allDay:  boolean
  location?: string
  calendar?: string   // název kalendáře (iCloud)
  href?:     string   // URL .ics souboru (iCloud) — pro úpravu/smazání
}

let cache: { at: number; events: CalEvent[] } | null = null
const CACHE_MS = 120_000

// ── Google Calendar ──────────────────────────────────────────────────────────
async function googleEvents(acc: MailAccount, timeMin: string, timeMax: string): Promise<CalEvent[]> {
  const token = await refreshAccess(acc.refreshToken!)
  const url = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?' + new URLSearchParams({
    timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '30',
  })
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  const j = await r.json() as { items?: Array<Record<string, unknown>>; error?: { message?: string } }
  if (!r.ok) throw new Error(j.error?.message || `google calendar ${r.status}`)
  return (j.items || []).map(ev => {
    const s = ev.start as { dateTime?: string; date?: string } | undefined
    const e = ev.end as { dateTime?: string; date?: string } | undefined
    const allDay = !!(s?.date && !s?.dateTime)
    return {
      account: acc.email,
      id: String(ev.id ?? Math.random()),
      title: String(ev.summary ?? '(bez názvu)'),
      start: s?.dateTime || (s?.date ? `${s.date}T00:00:00` : ''),
      end: e?.dateTime || (e?.date ? `${e.date}T00:00:00` : ''),
      allDay,
      location: ev.location ? String(ev.location) : undefined,
    }
  }).filter(ev => ev.start)
}

// ── iCloud CalDAV ────────────────────────────────────────────────────────────
async function dav(url: string, method: string, body: string, acc: MailAccount, depth = '0'): Promise<string> {
  const auth = 'Basic ' + Buffer.from(`${acc.email}:${acc.password}`).toString('base64')
  const r = await fetch(url, {
    method,
    headers: { Authorization: auth, 'Content-Type': 'application/xml; charset=utf-8', Depth: depth },
    body, redirect: 'follow',
  })
  if (r.status >= 400) throw new Error(`caldav ${method} ${r.status}`)
  return await r.text()
}
function firstMatch(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<[a-z0-9]*:?${tag}[^>]*>([^<]+)</`, 'i'))
  return m ? m[1].trim() : null
}
function allHrefs(xml: string): string[] {
  return [...xml.matchAll(/<[a-z0-9]*:?href[^>]*>([^<]+)<\/[a-z0-9]*:?href>/gi)].map(m => m[1].trim())
}

async function icloudDiscover(acc: MailAccount): Promise<{ homeOrigin: string; cals: Array<{ href: string; name: string }> }> {
  const base = 'https://caldav.icloud.com'
  // 1) principal
  const p = await dav(base + '/', 'PROPFIND',
    `<A:propfind xmlns:A="DAV:"><A:prop><A:current-user-principal/></A:prop></A:propfind>`, acc, '0')
  const principal = allHrefs(p).find(h => h.includes('principal')) || firstMatch(p, 'href')
  if (!principal) throw new Error('icloud: principal nenalezen')
  // 2) calendar-home-set
  const home = await dav(base + principal, 'PROPFIND',
    `<A:propfind xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><A:prop><C:calendar-home-set/></A:prop></A:propfind>`, acc, '0')
  const homeHref = allHrefs(home).find(h => h.includes('/calendars')) || ''
  if (!homeHref) throw new Error('icloud: calendar-home nenalezen')
  const homeUrl = homeHref.startsWith('http') ? homeHref : base + homeHref
  const homeOrigin = new URL(homeUrl).origin
  // 3) seznam kalendářů (přeskoč svátky/jmeniny/narozeniny — v pracovním Flow šum)
  const list = await dav(homeUrl, 'PROPFIND',
    `<A:propfind xmlns:A="DAV:"><A:prop><A:resourcetype/><A:displayname/></A:prop></A:propfind>`, acc, '1')
  const NOISE = /sv[aá]tk|j?menin|narozenin|holiday|birthday|svatky|siri|us holiday|czech|reminders/i
  const cals = [...list.matchAll(/<[a-z0-9]*:?response[^>]*>([\s\S]*?)<\/[a-z0-9]*:?response>/gi)]
    .filter(m => /<([a-z0-9]+:)?calendar(\s[^>]*)?\/>/i.test(m[1]))   // jen skutečné kalendáře (ne domovská složka, inbox, outbox)
    .filter(m => !NOISE.test(firstMatch(m[1], 'displayname') || ''))
    .map(m => ({ href: allHrefs(m[1])[0] || '', name: firstMatch(m[1], 'displayname') || 'Kalendář' }))
    .filter(c => c.href)
  return { homeOrigin, cals }
}

export async function icloudCalendars(acc: MailAccount): Promise<Array<{ url: string; name: string }>> {
  const { homeOrigin, cals } = await icloudDiscover(acc)
  return cals.map(c => ({ url: c.href.startsWith('http') ? c.href : homeOrigin + c.href, name: c.name }))
}

async function icloudEvents(acc: MailAccount, timeMin: string, timeMax: string): Promise<CalEvent[]> {
  const { homeOrigin, cals } = await icloudDiscover(acc)
  // 4) REPORT každý kalendář (expand = server rozvine opakující se události na reálná data)
  const out: CalEvent[] = []
  const fmt = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+/, '').replace(/T/, 'T').slice(0, 15) + 'Z'
  for (const cal of cals) {
    const href = cal.href
    const calUrl = href.startsWith('http') ? href : homeOrigin + href
    let xml: string
    try {
      xml = await dav(calUrl, 'REPORT',
        `<C:calendar-query xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><A:prop><C:calendar-data><C:expand start="${fmt(timeMin)}" end="${fmt(timeMax)}"/></C:calendar-data></A:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="${fmt(timeMin)}" end="${fmt(timeMax)}"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`,
        acc, '1')
    } catch { continue }
    for (const resp of xml.split(/<[a-z0-9]*:?response[\s>]/i).slice(1)) {
    const evHref = allHrefs(resp)[0] || ''
    for (const block of resp.split(/BEGIN:VEVENT/).slice(1)) {
      const ics = 'BEGIN:VEVENT' + block.split('END:VEVENT')[0]
      const g = (k: string) => { const m = ics.match(new RegExp(`${k}[^:\\n]*:([^\\r\\n]+)`)); return m ? m[1].trim() : '' }
      const dtStart = g('DTSTART'); if (!dtStart) continue
      const allDay = /VALUE=DATE/.test(ics.match(new RegExp('DTSTART[^:\\n]*'))?.[0] || '') || dtStart.length === 8
      out.push({
        account: acc.email, id: g('UID') || Math.random().toString(),
        title: g('SUMMARY') || '(bez názvu)',
        start: parseIcsDate(dtStart), end: parseIcsDate(g('DTEND') || dtStart),
        allDay, location: g('LOCATION') || undefined,
        calendar: cal.name, href: evHref ? (evHref.startsWith('http') ? evHref : homeOrigin + evHref) : undefined,
      })
    }
    }
  }
  return out
}
function parseIcsDate(v: string): string {
  // 20260814T093000Z | 20260814T093000 | 20260814
  const m = v.match(/(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?(Z)?/)
  if (!m) return new Date().toISOString()
  const [, y, mo, d, h = '00', mi = '00', s = '00', z] = m
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${z ? 'Z' : ''}`
  return iso
}

// ── Čtení napříč účty (sdílí /events i Eywa) ─────────────────────────────────
const isIcloud = (a: MailAccount) => /icloud|me\.com|mac\.com/.test(a.host) || /icloud|me\.com|mac\.com/.test(a.email)
// Přístupy ke kalendářům: Mac je má v souboru a zrcadlí je do Supabase (tabulka
// calendar_credentials, jen service role), cloud (Render, bez souboru) si je odtud načte.
let cloudAccounts: MailAccount[] = []
let cloudAt = 0
export function calendarAccounts(): MailAccount[] {
  const local = loadAccounts()
  return (local.length ? local : cloudAccounts).filter(a => a.type === 'google-oauth' || isIcloud(a))
}
async function syncCredentials(): Promise<void> {
  const sb = getSupabase(); if (!sb) return
  const local = loadAccounts().filter(a => a.type === 'google-oauth' || isIcloud(a))
  if (local.length) {
    let oauth: unknown = null
    try { oauth = JSON.parse(readFileSync(join(homedir(), '.config/partner-voice/google-oauth.json'), 'utf8')) } catch { /* bez Google */ }
    const now = new Date().toISOString()
    const rows = local.map(a => ({ id: a.email, data: a, updated_at: now }))
    if (oauth) rows.push({ id: '_google_oauth', data: oauth as MailAccount, updated_at: now })
    const { error } = await sb.from('calendar_credentials').upsert(rows)
    if (error) console.warn('[calendar] sync přístupů selhal:', error.message)
    return
  }
  if (Date.now() - cloudAt < 5 * 60_000) return
  const { data, error } = await sb.from('calendar_credentials').select('id, data')
  if (error) { console.warn('[calendar] načtení přístupů selhalo:', error.message); return }
  const rows = (data ?? []) as Array<{ id: string; data: Record<string, unknown> }>
  const oauth = rows.find(r => r.id === '_google_oauth')
  if (oauth) process.env['GOOGLE_OAUTH_JSON'] = JSON.stringify(oauth.data)
  cloudAccounts = rows.filter(r => r.id !== '_google_oauth').map(r => r.data as unknown as MailAccount)
  cloudAt = Date.now()
}
export async function ensureCalendarAccounts(): Promise<MailAccount[]> {
  await syncCredentials().catch(e => console.warn('[calendar] přístupy:', e))
  return calendarAccounts()
}
setTimeout(() => { void syncCredentials().catch(() => {}) }, 5_000)
setInterval(() => { void syncCredentials().catch(() => {}) }, 10 * 60_000)

export async function fetchEvents(timeMin: string, timeMax: string) {
  const accounts = await ensureCalendarAccounts()
  const results = await Promise.allSettled(accounts.map(a =>
    a.type === 'google-oauth' ? googleEvents(a, timeMin, timeMax) : icloudEvents(a, timeMin, timeMax)))
  const events = results.flatMap(r => r.status === 'fulfilled' ? r.value : [])
    .sort((a, b) => a.start.localeCompare(b.start))
  const errors = results.map((r, i) => r.status === 'rejected'
    ? { email: accounts[i]?.email ?? '', error: String((r as PromiseRejectedResult).reason) } : null)
    .filter((x): x is { email: string; error: string } => !!x)
  return { events, errors }
}

// ── Zápis ────────────────────────────────────────────────────────────────────
export interface NewEvent { title: string; start: string; end: string; allDay: boolean; location?: string; calendar?: string }

/** „2026-12-18T10:00“ (pražský čas) → ISO v UTC. */
export function pragueToUtc(local: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(local)
  if (!m) throw new Error(`neplatné datum: ${local}`)
  const guess = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0))
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(guess)).map(x => [x.type, x.value]))
  const shown = Date.UTC(+p['year']!, +p['month']! - 1, +p['day']!, +p['hour']!, +p['minute']!)
  return new Date(guess - (shown - guess)).toISOString()
}
const nextDay = (d: string) => new Date(Date.parse(d.slice(0, 10) + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10)

async function googleFetch(acc: MailAccount, path: string, init: RequestInit = {}) {
  const token = await refreshAccess(acc.refreshToken!)
  const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events' + path, {
    ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  })
  if (r.status === 204) return {}
  const j = await r.json().catch(() => ({})) as { id?: string; error?: { message?: string } }
  if (!r.ok) {
    const msg = j.error?.message || `google calendar ${r.status}`
    if (/insufficient/i.test(msg)) throw new Error(`Účet ${acc.email} má jen oprávnění ke čtení — je potřeba ho znovu připojit v Nastavení → Poštovní účty.`)
    throw new Error(msg)
  }
  return j
}
function googleBody(ev: NewEvent) {
  return ev.allDay
    ? { summary: ev.title, location: ev.location, start: { date: ev.start.slice(0, 10) }, end: { date: ev.end && ev.end.slice(0, 10) > ev.start.slice(0, 10) ? ev.end.slice(0, 10) : nextDay(ev.start) } }
    : { summary: ev.title, location: ev.location, start: { dateTime: pragueToUtc(ev.start) }, end: { dateTime: pragueToUtc(ev.end) } }
}

const icsEsc = (t: string) => t.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n')
const icsUtc = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+/, '').slice(0, 15) + 'Z'
function icsBody(uid: string, ev: NewEvent): string {
  const when = ev.allDay
    ? [`DTSTART;VALUE=DATE:${ev.start.slice(0, 10).replace(/-/g, '')}`, `DTEND;VALUE=DATE:${(ev.end && ev.end.slice(0, 10) > ev.start.slice(0, 10) ? ev.end.slice(0, 10) : nextDay(ev.start)).replace(/-/g, '')}`]
    : [`DTSTART:${icsUtc(pragueToUtc(ev.start))}`, `DTEND:${icsUtc(pragueToUtc(ev.end))}`]
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Eywa//CS', 'BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${icsUtc(new Date().toISOString())}`,
    ...when, `SUMMARY:${icsEsc(ev.title)}`, ...(ev.location ? [`LOCATION:${icsEsc(ev.location)}`] : []), 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
}
async function davWrite(url: string, method: 'PUT' | 'DELETE', acc: MailAccount, body?: string, ifMatch?: boolean) {
  const auth = 'Basic ' + Buffer.from(`${acc.email}:${acc.password}`).toString('base64')
  const headers: Record<string, string> = { Authorization: auth }
  if (body) headers['Content-Type'] = 'text/calendar; charset=utf-8'
  if (method === 'PUT' && !ifMatch) headers['If-None-Match'] = '*'
  const r = await fetch(url, { method, headers, body })
  if (r.status >= 400) throw new Error(`iCloud ${method} ${r.status}`)
}

function account(email: string): MailAccount {
  const a = calendarAccounts().find(x => x.email.toLowerCase() === email.toLowerCase())
  if (!a) throw new Error(`Kalendář účtu ${email} neznám.`)
  return a
}

export async function createEvent(email: string, ev: NewEvent): Promise<string> {
  const acc = account(email)
  cache = null
  if (acc.type === 'google-oauth') {
    const j = await googleFetch(acc, '', { method: 'POST', body: JSON.stringify(googleBody(ev)) }) as { id?: string }
    return j.id ?? ''
  }
  const cals = await icloudCalendars(acc)
  const cal = (ev.calendar && cals.find(c => c.name.toLowerCase() === ev.calendar!.toLowerCase())) || cals[0]
  if (!cal) throw new Error('V iCloudu jsem nenašla žádný kalendář.')
  const uid = `${crypto.randomUUID()}@eywa`
  await davWrite(cal.url.replace(/\/?$/, '/') + encodeURIComponent(uid) + '.ics', 'PUT', acc, icsBody(uid, ev))
  return uid
}

export async function updateEvent(email: string, ev: CalEvent, next: NewEvent): Promise<void> {
  const acc = account(email)
  cache = null
  if (acc.type === 'google-oauth') {
    await googleFetch(acc, '/' + encodeURIComponent(ev.id), { method: 'PATCH', body: JSON.stringify(googleBody(next)) })
    return
  }
  if (!ev.href) throw new Error('Tuhle událost v iCloudu neumím upravit.')
  await davWrite(ev.href, 'PUT', acc, icsBody(ev.id, next), true)
}

export async function deleteEvent(email: string, ev: CalEvent): Promise<void> {
  const acc = account(email)
  cache = null
  if (acc.type === 'google-oauth') { await googleFetch(acc, '/' + encodeURIComponent(ev.id), { method: 'DELETE' }); return }
  if (!ev.href) throw new Error('Tuhle událost v iCloudu neumím smazat.')
  await davWrite(ev.href, 'DELETE', acc)
}

// ── Route ────────────────────────────────────────────────────────────────────
export function calendarRoutes() {
  const app = new Hono()

  app.get('/events', async c => {
    const days = Math.min(60, Math.max(1, Number(c.req.query('days') || 7)))
    if (cache && Date.now() - cache.at < CACHE_MS) return c.json({ events: cache.events, cached: true })
    const now = new Date()
    const timeMin = now.toISOString()
    const timeMax = new Date(now.getTime() + days * 86_400_000).toISOString()
    const { events, errors } = await fetchEvents(timeMin, timeMax)
    cache = { at: Date.now(), events }
    return c.json({ events, errors })
  })

  return app
}
