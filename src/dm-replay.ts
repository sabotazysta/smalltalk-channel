// DM replay after reconnect (O-STC-DM-REPLAY, measured 2026-12-04 on a live rotation).
//
// With ergo `always-on`, a DM sent while the plugin is restarting gets `301 User is currently
// disconnected` and is STORED in the account's history — but ergo only replays it on reconnect when
// the account has AutoreplayMissed=true (ours don't), so it never reached the agent. After every
// REGISTERED we ask the server for the DMs since the last DM we delivered (IRCv3 CHATHISTORY TARGETS
// + LATEST) and deliver the missed ones once each.
//
// This module holds the logic that does not need a live connection (state file, planning, the
// orchestration with injected queries) so it can be unit tested; server.ts wires it to IRC.

import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, unlinkSync } from 'fs'
import { dirname } from 'path'

export const DM_REPLAY_MAX_MESSAGES = 50
export const DM_REPLAY_MAX_AGE_MS = 24 * 60 * 60_000
// History query window starts this much before the last delivered timestamp: the timestamp bound is
// exclusive and several messages can share a millisecond. Overlap is removed by msgid dedup. Kept
// at 1 ms: a wider overlap would also pull in DMs that predate a first run (never delivered, so
// not in the dedup list) and replay them.
export const DM_REPLAY_OVERLAP_MS = 1
// Per-conversation fetch size (CHATHISTORY LATEST = the newest N after the resume point): more than
// the delivery cap so the summary can count what is skipped.
export const DM_REPLAY_FETCH_LIMIT = 100
// CHATHISTORY TARGETS page size and page cap (20 x 50 = 1000 correspondents per pass)
export const DM_REPLAY_TARGET_PAGE = 50
export const DM_REPLAY_TARGET_PAGES = 20
// How many delivered ids we remember (live + replayed), newest kept.
export const DM_REPLAY_REMEMBER = 500
export const REPLAY_MARKER = '[missed while offline]'

// pending: resume points of history queries that failed (nick -> since; '*' = the TARGETS listing)
export type DmState = { lastTs: string; delivered: string[]; pending?: Record<string, string> }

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
      return {
        lastTs: s.lastTs,
        delivered: Array.isArray(s.delivered) ? s.delivered.slice(-DM_REPLAY_REMEMBER) : [],
        ...(s.pending && typeof s.pending === 'object' ? { pending: s.pending } : {}),
      }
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
  all[key] = { lastTs: state.lastTs, delivered: state.delivered.slice(-DM_REPLAY_REMEMBER), ...(state.pending ? { pending: state.pending } : {}) }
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

/**
 * Live DM fragments accepted but not yet delivered (dedup key -> server-time ms). They sit in the
 * coalesce buffer for up to its max wait, while ANOTHER sender's DM may be delivered and move
 * lastTs past them; a restart then would replay only what is newer than lastTs and lose them.
 */
export type InFlight = Map<string, number>

/**
 * Keep the replay watermark strictly below every DM not yet delivered that we know of: lastTs =
 * earliest - 1 ms when it got there or past it (a lower watermark only costs re-fetches, which msgid
 * dedup drops). `failed` = DMs whose notification failed (the replay after the next (re)connect
 * delivers them); entries older than the replay age cutoff are ignored — replay would only announce
 * them, and pinning the watermark on them would announce them on every reconnect.
 */
export function clampToInFlight(state: DmState, inFlight: InFlight, failed?: InFlight, nowMs = Date.now()): void {
  let earliest = Infinity
  for (const t of inFlight.values()) if (Number.isFinite(t) && t < earliest) earliest = t
  for (const t of failed?.values() ?? []) if (Number.isFinite(t) && t < earliest && t >= nowMs - DM_REPLAY_MAX_AGE_MS) earliest = t
  if (earliest === Infinity) return
  if (Date.parse(state.lastTs) >= earliest) state.lastTs = new Date(earliest - 1).toISOString()
}

/**
 * Put a live fragment in flight and run the work that hands it to the buffer. If that work throws
 * the key is released — left behind, it would silently drop every live repeat of the DM forever.
 * On success the key stays until the delivery (or its failure) releases it.
 */
export async function holdInFlight<T>(inFlight: InFlight, key: string, ts: string, work: () => Promise<T>): Promise<T> {
  inFlight.set(key, Date.parse(ts))
  let handedOff = false
  try {
    const r = await work()
    handedOff = true
    return r
  } finally {
    if (!handedOff) inFlight.delete(key)
  }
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

export function summaryNotice(plan: ReplayPlan, olderThanCutoff: string[], maxAgeMs = DM_REPLAY_MAX_AGE_MS, targetsTruncated = false, truncatedNicks: string[] = []): string | null {
  const parts: string[] = []
  if (targetsTruncated) parts.push(`more than ${DM_REPLAY_TARGET_PAGE * DM_REPLAY_TARGET_PAGES} conversations had DMs, only those were checked`)
  if (plan.skippedTotal > 0) {
    const who = [...plan.skipped].map(([n, c]) => `${n} (${c})`).join(', ')
    parts.push(`${plan.atLeast ? 'at least ' : ''}${plan.skippedTotal} older DM(s) not replayed (only the newest ${plan.deliver.length} are): ${who}`)
  } else if (truncatedNicks.length > 0) {
    parts.push(`older DMs not fetched (more than ${DM_REPLAY_FETCH_LIMIT} since the last session) from: ${truncatedNicks.join(', ')}`)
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
  /** Not delivered nor marked by this pass (a live fragment still in flight). */
  skip?: (m: DmMessage) => boolean
  /**
   * One page of CHATHISTORY TARGETS from `sinceIso` to the end of time, oldest-active first (ergo's
   * order when start < end): DM correspondents (channels already filtered out) with their latest ts.
   * `rawCount` = entries in the server's page before filtering, for truncation detection.
   */
  listTargetsPage: (sinceIso: string, limit: number) => Promise<{ targets: Array<{ nick: string; ts: string }>; rawCount: number }>
  /** CHATHISTORY LATEST <nick> timestamp=<since> <limit>: the NEWEST `limit` after `since`, in order. */
  fetchLatest: (nick: string, sinceIso: string, limit: number) => Promise<DmMessage[]>
  /** Awaited one by one so the agent sees them in order. */
  deliver: (m: DmMessage) => void | Promise<void>
  notice: (text: string) => void
  save: (state: DmState) => void
  log?: (line: string) => void
}

const minIso = (a: string, b: string | undefined) => (b !== undefined && Date.parse(b) < Date.parse(a) ? b : a)

/** All DM correspondents active after `sinceIso`, paginated; `truncated` if the page cap was hit. */
async function listAllTargets(d: ReplayDeps, sinceIso: string): Promise<{ targets: Map<string, string>; truncated: boolean }> {
  const targets = new Map<string, string>()  // lowercased nick -> latest ts (and keep display nick)
  const display = new Map<string, string>()
  let since = sinceIso
  for (let page = 0; page < DM_REPLAY_TARGET_PAGES; page++) {
    const { targets: got, rawCount } = await d.listTargetsPage(since, DM_REPLAY_TARGET_PAGE)
    let last = since
    for (const t of got) {
      targets.set(t.nick.toLowerCase(), t.ts)
      display.set(t.nick.toLowerCase(), t.nick)
      if (Date.parse(t.ts) > Date.parse(last)) last = t.ts
    }
    if (rawCount < DM_REPLAY_TARGET_PAGE) {
      return { targets: new Map([...targets].map(([k, ts]) => [display.get(k)!, ts])), truncated: false }
    }
    // next page starts just before the last one seen (entries sharing its timestamp come again; the
    // Map dedups them); a page that did not move forward cannot be paged past
    const next = new Date(Date.parse(last) - 1).toISOString()
    if (Date.parse(next) <= Date.parse(since)) break
    since = next
  }
  return { targets: new Map([...targets].map(([k, ts]) => [display.get(k)!, ts])), truncated: true }
}

/**
 * One replay pass. First run (no state): record "now", replay nothing. Otherwise deliver missed
 * DMs once each (newest first when bounded, announced otherwise). A failed query is remembered in
 * state.pending (per correspondent, '*' for the TARGETS listing) and retried from its own resume
 * point on the next pass, independent of lastTs, so a later live DM can't skip it.
 */
export async function runDmReplay(d: ReplayDeps): Promise<{ delivered: number; skipped: number; firstRun: boolean; complete: boolean }> {
  const nowIso = new Date(d.nowMs).toISOString()
  if (!d.state) {
    d.save({ lastTs: nowIso, delivered: [] })
    d.log?.('first run: no DM replay state, recorded now (old history is not replayed)')
    return { delivered: 0, skipped: 0, firstRun: true, complete: true }
  }
  const state = d.state
  const pending = { ...(state.pending ?? {}) }
  const base = d.sinceTs !== undefined && Number.isFinite(Date.parse(d.sinceTs)) ? d.sinceTs : state.lastTs
  const cutoffMs = d.nowMs - DM_REPLAY_MAX_AGE_MS
  const listSince = minIso(base, pending['*'])
  const mine = new Set(d.myNicks.map((n) => n.toLowerCase()))
  let complete = true

  let targets = new Map<string, string>()
  let targetsTruncated = false
  try {
    const r = await listAllTargets(d, new Date(Date.parse(listSince) - DM_REPLAY_OVERLAP_MS).toISOString())
    targets = r.targets
    targetsTruncated = r.truncated
    delete pending['*']
  } catch (e) {
    complete = false
    pending['*'] = listSince
    d.log?.(`TARGETS failed: ${e instanceof Error ? e.message : e}`)
  }

  // correspondents to query: active since the resume point, plus earlier failures
  const queries = new Map<string, { since: string; latest?: string }>()
  for (const [nick, ts] of targets) {
    if (mine.has(nick.toLowerCase())) continue
    if (Date.parse(ts) <= Date.parse(listSince) - DM_REPLAY_OVERLAP_MS) continue
    // too old to replay and already at/below the watermark: seen (and reported) on an earlier pass
    if (Date.parse(ts) < cutoffMs && Date.parse(ts) <= Date.parse(listSince)) continue
    queries.set(nick, { since: minIso(listSince, pending[nick]), latest: ts })
  }
  for (const [nick, since] of Object.entries(pending)) {
    if (nick === '*' || [...queries.keys()].some((k) => k.toLowerCase() === nick.toLowerCase())) continue
    queries.set(nick, { since })
  }

  const messages: DmMessage[] = []
  const olderThanCutoff: string[] = []
  const truncatedNicks: string[] = []
  let maxSeen = Date.parse(state.lastTs)
  for (const [nick, q] of queries) {
    const sinceMs = Date.parse(q.since) - DM_REPLAY_OVERLAP_MS
    if (q.latest !== undefined && Date.parse(q.latest) < cutoffMs) {
      // Everything here is too old to replay. Report it only if the newest message is inbound (a DM
      // whose latest line is our own needs no notice), and move the watermark past it either way:
      // lastTs otherwise stays put and the same notice fires on every reconnect.
      try {
        const newest = await d.fetchLatest(nick, new Date(sinceMs).toISOString(), 1)
        if (newest.length === 0 || !mine.has(newest[newest.length - 1].nick.toLowerCase())) olderThanCutoff.push(nick)
        delete pending[nick]
        const lt = Date.parse(q.latest)
        if (Number.isFinite(lt) && lt > maxSeen) maxSeen = lt
      } catch (e) {
        complete = false
        pending[nick] = q.since
        d.log?.(`history for ${nick} failed: ${e instanceof Error ? e.message : e}`)
      }
      continue
    }
    if (sinceMs < cutoffMs) olderThanCutoff.push(nick)  // may also have pre-cutoff messages
    try {
      const got = await d.fetchLatest(nick, new Date(Math.max(sinceMs, cutoffMs)).toISOString(), DM_REPLAY_FETCH_LIMIT)
      // LATEST returns the newest; a full page means OLDER ones were not fetched (announced below)
      if (got.length >= DM_REPLAY_FETCH_LIMIT) truncatedNicks.push(nick)
      for (const m of got) {
        messages.push(m)
        const mt = Date.parse(m.ts)
        if (Number.isFinite(mt) && mt > maxSeen) maxSeen = mt
      }
      delete pending[nick]
    } catch (e) {
      complete = false
      pending[nick] = q.since
      d.log?.(`history for ${nick} failed: ${e instanceof Error ? e.message : e}`)
    }
  }

  const plan = planReplay({ messages, state, myNicks: d.myNicks, nowMs: d.nowMs, atLeast: truncatedNicks.length > 0 })
  const notice = summaryNotice(plan, olderThanCutoff.filter((n, i, a) => a.indexOf(n) === i), DM_REPLAY_MAX_AGE_MS, targetsTruncated, truncatedNicks)
  if (notice) d.notice(notice)
  for (const m of plan.deliver) {
    // still in the live coalesce buffer: the live flush delivers (and marks) it — not marked here,
    // so a flush lost to a restart is replayed next time
    if (d.skip?.(m)) continue
    if (isDelivered(state, m)) continue  // a live delivery got there first
    // marked only AFTER the notification went out: a mark taken before it could be persisted by a
    // concurrent live save while this delivery is still pending (and then fails)
    await d.deliver(m)
    markDelivered(state, m)
  }
  // lastTs moves to the newest message FETCHED: with LATEST nothing newer than that went unfetched.
  // Older surplus (over the cap, or a full LATEST page) is announced in the notice — that is its
  // handling. Failed queries live in `pending`, so they don't depend on lastTs.
  if (maxSeen > Date.parse(state.lastTs)) state.lastTs = new Date(maxSeen).toISOString()
  if (Object.keys(pending).length) state.pending = pending
  else delete state.pending
  d.save(state)
  return { delivered: plan.deliver.length, skipped: plan.skippedTotal, firstRun: false, complete }
}

// ---------------------------------------------------------------------------
// Single writer: a pid lock next to the state file
// ---------------------------------------------------------------------------
// A second plugin process for the same HOME (an orphan whose Claude Code went away, a duplicate
// spawn) would consume DMs and write the state too. The lock holds "pid starttime boot_id": a lock
// left by a dead process — including one from before a container/pod restart, where pids are
// reused at once — does not match any live process and is taken over. (No flock: Bun has no
// portable binding for it.)

export function processIdentity(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]  // field 22: starttime
    let boot = ''
    try { boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } catch {}
    return `${pid} ${start} ${boot}`
  } catch {
    // no /proc (macOS): pid only, liveness by signal 0
    try { process.kill(pid, 0); return `${pid}` } catch (e: any) { return e?.code === 'EPERM' ? `${pid}` : null }
  }
}

/** Take the lock (or confirm we hold it). False when another live process holds it. */
export function acquireLock(path: string, self = processIdentity(process.pid) ?? `${process.pid}`, identityOf = processIdentity): boolean {
  mkdirSync(dirname(path), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, self, { flag: 'wx', mode: 0o600 })
      return true
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e
    }
    let holder = ''
    try { holder = readFileSync(path, 'utf8').trim() } catch { continue }
    if (holder === self) return true
    const pid = parseInt(holder, 10)
    if (Number.isFinite(pid) && pid > 0 && identityOf(pid) === holder) return false  // live holder
    try { unlinkSync(path) } catch {}  // stale: dead process, or a pid reused after a restart
  }
  return false
}

export function releaseLock(path: string, self = processIdentity(process.pid) ?? `${process.pid}`): void {
  try { if (readFileSync(path, 'utf8').trim() === self) unlinkSync(path) } catch {}
}
