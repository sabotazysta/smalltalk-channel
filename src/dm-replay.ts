// DM replay after reconnect (O-STC-DM-REPLAY, measured 2026-12-04 on a live rotation).
//
// With ergo `always-on`, a DM sent while the plugin is restarting gets `301 User is currently
// disconnected` and is STORED in the account's history — but ergo only replays it on reconnect when
// the account has AutoreplayMissed=true (ours don't), so it never reached the agent. After every
// REGISTERED we ask the server for the DMs since the last DM we delivered (IRCv3 CHATHISTORY TARGETS
// + AFTER) and deliver the missed ones once each.
//
// This module holds the logic that does not need a live connection (state file, planning, the
// orchestration with injected queries) so it can be unit tested; server.ts wires it to IRC.

import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from 'fs'
import { dirname } from 'path'

export const DM_REPLAY_MAX_MESSAGES = 50
export const DM_REPLAY_MAX_AGE_MS = 24 * 60 * 60_000
// History query window starts this much before the last delivered timestamp: ergo's AFTER is
// exclusive and several messages can share a millisecond. Overlap is removed by msgid dedup. Kept
// at 1 ms: a wider overlap would also pull in DMs that predate a first run (never delivered, so
// not in the dedup list) and replay them.
export const DM_REPLAY_OVERLAP_MS = 1
// Per-conversation fetch size: more than the delivery cap so the summary can count what is skipped.
export const DM_REPLAY_FETCH_LIMIT = 100
// How many delivered ids we remember (live + replayed), newest kept.
export const DM_REPLAY_REMEMBER = 500
export const REPLAY_MARKER = '[missed while offline]'

export type DmState = { lastTs: string; delivered: string[] }

export type DmMessage = {
  ts: string
  nick: string
  text: string
  msgid?: string
  tags?: Record<string, string>
}

/** Dedup key: the server msgid, or the content when the server sent none. */
export function dedupKey(m: { ts: string; nick: string; text: string; msgid?: string }): string {
  return m.msgid ? `id:${m.msgid}` : `t:${m.ts}|${m.nick.toLowerCase()}|${m.text}`
}

export function loadDmState(file: string, key: string): DmState | null {
  try {
    const all = JSON.parse(readFileSync(file, 'utf8')) as Record<string, DmState>
    const s = all[key]
    if (s && typeof s.lastTs === 'string' && Number.isFinite(Date.parse(s.lastTs))) {
      return { lastTs: s.lastTs, delivered: Array.isArray(s.delivered) ? s.delivered.slice(-DM_REPLAY_REMEMBER) : [] }
    }
  } catch {
    // missing or corrupt: treated as first run (no replay), never as "replay everything"
  }
  return null
}

export function saveDmState(file: string, key: string, state: DmState): void {
  mkdirSync(dirname(file), { recursive: true })
  let all: Record<string, DmState> = {}
  try { all = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  all[key] = { lastTs: state.lastTs, delivered: state.delivered.slice(-DM_REPLAY_REMEMBER) }
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
  chmodSync(tmp, 0o600)  // writeFileSync's mode is masked by umask
  renameSync(tmp, file)
}

/** Record a delivered DM (live or replayed). Returns false when it was already delivered. */
export function markDelivered(state: DmState, m: { ts: string; nick: string; text: string; msgid?: string }): boolean {
  const k = dedupKey(m)
  if (state.delivered.includes(k)) return false
  state.delivered.push(k)
  if (state.delivered.length > DM_REPLAY_REMEMBER) state.delivered.splice(0, state.delivered.length - DM_REPLAY_REMEMBER)
  const t = Date.parse(m.ts)
  if (Number.isFinite(t) && t > Date.parse(state.lastTs)) state.lastTs = new Date(t).toISOString()
  return true
}

export function isDelivered(state: DmState, m: { ts: string; nick: string; text: string; msgid?: string }): boolean {
  return state.delivered.includes(dedupKey(m))
}

export type ReplayPlan = {
  deliver: DmMessage[]
  /** Not delivered because of the count cap, per sender. */
  skipped: Map<string, number>
  skippedTotal: number
  /** A conversation hit the fetch limit: counts are lower bounds. */
  atLeast: boolean
}

/**
 * Pick what to deliver from the fetched messages: inbound only (not our own lines), newer than the
 * age cutoff, not already delivered, deduplicated, in time order; the NEWEST `max` are delivered,
 * older surplus is only counted.
 */
export function planReplay(opts: {
  messages: DmMessage[]
  state: DmState
  myNicks: string[]
  nowMs: number
  max?: number
  maxAgeMs?: number
  atLeast?: boolean
}): ReplayPlan {
  const max = opts.max ?? DM_REPLAY_MAX_MESSAGES
  const cutoff = opts.nowMs - (opts.maxAgeMs ?? DM_REPLAY_MAX_AGE_MS)
  const mine = new Set(opts.myNicks.map((n) => n.toLowerCase()))
  const seen = new Set<string>()
  const fresh: DmMessage[] = []
  for (const m of opts.messages) {
    if (mine.has(m.nick.toLowerCase())) continue
    const t = Date.parse(m.ts)
    if (!Number.isFinite(t) || t < cutoff) continue
    const k = dedupKey(m)
    if (seen.has(k) || isDelivered(opts.state, m)) continue
    seen.add(k)
    fresh.push(m)
  }
  // stable sort: same-ms messages keep the server's order
  fresh.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  const cut = Math.max(0, fresh.length - max)
  const skipped = new Map<string, number>()
  for (const m of fresh.slice(0, cut)) skipped.set(m.nick, (skipped.get(m.nick) ?? 0) + 1)
  return { deliver: fresh.slice(cut), skipped, skippedTotal: cut, atLeast: !!opts.atLeast }
}

export function summaryNotice(plan: ReplayPlan, olderThanCutoff: string[], maxAgeMs = DM_REPLAY_MAX_AGE_MS): string | null {
  const parts: string[] = []
  if (plan.skippedTotal > 0) {
    const who = [...plan.skipped].map(([n, c]) => `${n} (${c})`).join(', ')
    parts.push(`${plan.atLeast ? 'at least ' : ''}${plan.skippedTotal} older DM(s) not replayed (only the newest ${plan.deliver.length} are): ${who}`)
  }
  if (olderThanCutoff.length > 0) {
    parts.push(`DMs older than ${Math.round(maxAgeMs / 3_600_000)} h not replayed, from: ${olderThanCutoff.join(', ')}`)
  }
  if (parts.length === 0) return null
  return `${REPLAY_MARKER} ${parts.join('; ')} — read them with fetch_history <nick>`
}

export type ReplayDeps = {
  state: DmState | null
  /**
   * Where to resume: state.lastTs as it was when the connection registered (before any live DM of
   * this session moved it forward — otherwise a live DM racing the replay would hide older missed
   * ones). Defaults to state.lastTs.
   */
  sinceTs?: string
  myNicks: string[]
  nowMs: number
  /** CHATHISTORY TARGETS: DM correspondents (channels already filtered out) with their latest ts. */
  listTargets: (sinceIso: string, untilIso: string) => Promise<Array<{ nick: string; ts: string }>>
  /** CHATHISTORY AFTER <nick> timestamp=<since> <limit>, in server order. */
  fetchAfter: (nick: string, sinceIso: string, limit: number) => Promise<DmMessage[]>
  /** Awaited one by one so the agent sees them in order. */
  deliver: (m: DmMessage) => void | Promise<void>
  notice: (text: string) => void
  save: (state: DmState) => void
  log?: (line: string) => void
}

/**
 * One replay pass. First run (no state): record "now", replay nothing. Otherwise deliver missed
 * DMs once each; the stored timestamp only moves forward when every query succeeded (a failed
 * conversation is retried next time; msgid dedup makes the retry safe).
 */
export async function runDmReplay(d: ReplayDeps): Promise<{ delivered: number; skipped: number; firstRun: boolean; complete: boolean }> {
  const nowIso = new Date(d.nowMs).toISOString()
  if (!d.state) {
    d.save({ lastTs: nowIso, delivered: [] })
    d.log?.('first run: no DM replay state, recorded now (old history is not replayed)')
    return { delivered: 0, skipped: 0, firstRun: true, complete: true }
  }
  const state = d.state
  const snap = d.sinceTs !== undefined ? Date.parse(d.sinceTs) : NaN
  const lastMs = Number.isFinite(snap) ? snap : Date.parse(state.lastTs)
  const cutoffMs = d.nowMs - DM_REPLAY_MAX_AGE_MS
  const sinceMs = lastMs - DM_REPLAY_OVERLAP_MS
  const targets = await d.listTargets(new Date(sinceMs).toISOString(), new Date(d.nowMs + 60_000).toISOString())

  const mine = new Set(d.myNicks.map((n) => n.toLowerCase()))
  const messages: DmMessage[] = []
  const olderThanCutoff: string[] = []
  let atLeast = false
  let complete = true
  let maxSeen = lastMs
  for (const t of targets) {
    if (mine.has(t.nick.toLowerCase())) continue
    const latest = Date.parse(t.ts)
    if (Number.isFinite(latest) && latest <= sinceMs) continue
    if (Number.isFinite(latest) && latest < cutoffMs) { olderThanCutoff.push(t.nick); continue }
    if (sinceMs < cutoffMs) olderThanCutoff.push(t.nick)  // may also have pre-cutoff messages
    try {
      const got = await d.fetchAfter(t.nick, new Date(Math.max(sinceMs, cutoffMs)).toISOString(), DM_REPLAY_FETCH_LIMIT)
      if (got.length >= DM_REPLAY_FETCH_LIMIT) atLeast = true
      for (const m of got) {
        messages.push(m)
        const mt = Date.parse(m.ts)
        if (Number.isFinite(mt) && mt > maxSeen) maxSeen = mt
      }
    } catch (e) {
      complete = false
      d.log?.(`history for ${t.nick} failed: ${e instanceof Error ? e.message : e}`)
    }
  }

  const plan = planReplay({ messages, state, myNicks: d.myNicks, nowMs: d.nowMs, atLeast })
  const notice = summaryNotice(plan, olderThanCutoff.filter((n, i, a) => a.indexOf(n) === i))
  if (notice) d.notice(notice)
  for (const m of plan.deliver) {
    if (!markDelivered(state, m)) continue  // a live delivery got there first
    await d.deliver(m)
  }
  // Skipped (over the cap) messages count as handled: they were announced in the notice.
  if (complete) {
    if (maxSeen > Date.parse(state.lastTs)) state.lastTs = new Date(maxSeen).toISOString()
  } else if (Date.parse(state.lastTs) > lastMs) {
    // retry the failed conversation next time (a later live DM moves it forward again: known limit)
    state.lastTs = new Date(lastMs).toISOString()
  }
  d.save(state)
  return { delivered: plan.deliver.length, skipped: plan.skippedTotal, firstRun: false, complete }
}
