// DM replay after reconnect (dm-replay.ts). Run: bun test src/tests/dm-replay.test.ts
import { test, expect, describe } from 'bun:test'
import { mkdtempSync, statSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  loadDmState, saveDmState, markDelivered, planReplay, runDmReplay, summaryNotice, acquireLock, releaseLock,
  clampToInFlight, holdInFlight, dedupKey, type InFlight,
  DM_REPLAY_MAX_AGE_MS, DM_REPLAY_FETCH_LIMIT, DM_REPLAY_TARGET_PAGE, REPLAY_MARKER, type DmState, type DmMessage,
} from '../dm-replay'

const NOW = Date.parse('2026-12-04T18:00:00.000Z')
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()
const msg = (nick: string, text: string, msAgo: number, msgid?: string): DmMessage => ({ nick, text, ts: iso(msAgo), msgid })

describe('state file', () => {
  test('round-trips per key, 0600, keeps other keys', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'dmr-')), 'dm-replay.json')
    saveDmState(f, 'a:1|x', { lastTs: iso(0), delivered: ['id:1'] })
    saveDmState(f, 'b:2|y', { lastTs: iso(5), delivered: [] })
    expect(loadDmState(f, 'a:1|x')).toEqual({ lastTs: iso(0), delivered: ['id:1'] })
    expect(loadDmState(f, 'b:2|y')?.lastTs).toBe(iso(5))
    expect(statSync(f).mode & 0o777).toBe(0o600)
  })
  test('missing or corrupt file = no state (first run), not "replay everything"', () => {
    const d = mkdtempSync(join(tmpdir(), 'dmr-'))
    expect(loadDmState(join(d, 'nope.json'), 'k')).toBeNull()
    const f = join(d, 'bad.json'); require('fs').writeFileSync(f, '{not json')
    expect(loadDmState(f, 'k')).toBeNull()
  })
})

describe('markDelivered', () => {
  test('dedups by msgid, advances lastTs only forward, bounded memory', () => {
    const s: DmState = { lastTs: iso(1000), delivered: [] }
    expect(markDelivered(s, msg('a', 'x', 500, 'm1'))).toBe(true)
    expect(markDelivered(s, msg('a', 'x', 500, 'm1'))).toBe(false)
    expect(s.lastTs).toBe(iso(500))
    markDelivered(s, msg('a', 'older', 2000, 'm0'))
    expect(s.lastTs).toBe(iso(500))
    for (let i = 0; i < 700; i++) markDelivered(s, msg('a', 'x', 0, `n${i}`))
    expect(s.delivered.length).toBe(500)
  })
  test('without msgid: content key', () => {
    const s: DmState = { lastTs: iso(1000), delivered: [] }
    expect(markDelivered(s, msg('a', 'x', 5))).toBe(true)
    expect(markDelivered(s, msg('A', 'x', 5))).toBe(false)
    expect(markDelivered(s, msg('a', 'y', 5))).toBe(true)
  })
})

describe('planReplay', () => {
  const base = { myNicks: ['agent'], nowMs: NOW }
  test('inbound only, not delivered, deduped, in time order', () => {
    const state: DmState = { lastTs: iso(10_000), delivered: ['id:old'] }
    const p = planReplay({ ...base, state, messages: [
      msg('bob', 'b2', 100, 'b2'), msg('agent', 'my reply', 150, 'r'), msg('amy', 'a1', 300, 'a1'),
      msg('bob', 'b2', 100, 'b2'), msg('bob', 'old', 9000, 'old'),
    ] })
    expect(p.deliver.map((m) => m.text)).toEqual(['a1', 'b2'])
    expect(p.skippedTotal).toBe(0)
  })
  test('cap keeps the NEWEST, counts the rest per sender', () => {
    const msgs = Array.from({ length: 60 }, (_, i) => msg(i < 7 ? 'amy' : 'bob', `m${i}`, 1000 - i, `id${i}`))
    const p = planReplay({ ...base, state: { lastTs: iso(5000), delivered: [] }, messages: msgs })
    expect(p.deliver.length).toBe(50)
    expect(p.deliver[0].text).toBe('m10')
    expect(p.deliver[49].text).toBe('m59')
    expect(p.skippedTotal).toBe(10)
    expect([...p.skipped]).toEqual([['amy', 7], ['bob', 3]])
    expect(summaryNotice(p, [])).toBe(`${REPLAY_MARKER} 10 older DM(s) not replayed (only the newest 50 are): amy (7), bob (3) — read them with fetch_history <nick>`)
  })
  test('max age', () => {
    const p = planReplay({ ...base, state: { lastTs: iso(3 * DM_REPLAY_MAX_AGE_MS), delivered: [] },
      messages: [msg('bob', 'ancient', DM_REPLAY_MAX_AGE_MS + 1000, 'x'), msg('bob', 'recent', 1000, 'y')] })
    expect(p.deliver.map((m) => m.text)).toEqual(['recent'])
  })
  test('no notice when nothing skipped', () => {
    expect(summaryNotice({ deliver: [], skipped: new Map(), skippedTotal: 0, atLeast: false }, [])).toBeNull()
  })
})

/**
 * Fake server with ergo's semantics: TARGETS = correspondents whose latest message is after `since`,
 * oldest-active first, at most `limit`; LATEST = the NEWEST `limit` messages after `since`, in order
 * (truncates the OLDEST). Messages: chronological per conversation.
 */
function harness(state: DmState | null, convo: Record<string, DmMessage[]>, opts: { failFor?: string[]; failTargets?: boolean } = {}) {
  const out = { delivered: [] as DmMessage[], notices: [] as string[], saved: [] as DmState[], calls: [] as string[], pages: 0 }
  const deps = {
    state, myNicks: ['agent'], nowMs: NOW,
    listTargetsPage: async (since: string, limit: number) => {
      out.pages++
      if (opts.failTargets) throw new Error('TARGETS timed out')
      const all = Object.entries(convo)
        .filter(([, ms]) => ms.length && Date.parse(ms[ms.length - 1].ts) > Date.parse(since))
        .map(([nick, ms]) => ({ nick, ts: ms[ms.length - 1].ts }))
        .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
        .slice(0, limit)
      return { targets: all, rawCount: all.length }
    },
    fetchLatest: async (nick: string, since: string, limit: number) => {
      out.calls.push(`${nick}@${since}`)
      if (opts.failFor?.includes(nick)) throw new Error('timeout')
      return (convo[nick] ?? []).filter((m) => Date.parse(m.ts) > Date.parse(since)).slice(-limit)
    },
    deliver: (m: DmMessage) => { out.delivered.push(m) },
    notice: (t: string) => { out.notices.push(t) },
    save: (s: DmState) => { out.saved.push(JSON.parse(JSON.stringify(s))) },
  }
  return { deps, out }
}

describe('runDmReplay', () => {
  test('first run: records now, fetches nothing, delivers nothing', async () => {
    const { deps, out } = harness(null, { bob: [msg('bob', 'from last week', 1000, 'x')] })
    const r = await runDmReplay(deps)
    expect(r.firstRun).toBe(true)
    expect(out.delivered).toEqual([])
    expect(out.calls).toEqual([])
    expect(out.saved[0]).toEqual({ lastTs: iso(0), delivered: [] })
  })
  test('delivers the missed DMs once, in order; second pass delivers nothing', async () => {
    const state: DmState = { lastTs: iso(60_000), delivered: ['id:seen'] }
    const convo = {
      bob: [msg('bob', 'seen before', 61_000, 'seen'), msg('bob', 'while away 1', 30_000, 'b1'), msg('agent', 'mine', 25_000, 'r1')],
      amy: [msg('amy', 'while away 2', 20_000, 'a1')],
    }
    const { deps, out } = harness(state, convo)
    await runDmReplay(deps)
    expect(out.delivered.map((m) => m.text)).toEqual(['while away 1', 'while away 2'])
    expect(out.notices).toEqual([])
    expect(state.lastTs).toBe(iso(20_000))
    const again = harness(state, convo)
    await runDmReplay(again.deps)
    expect(again.out.delivered).toEqual([])
  })
  test('a live delivery racing the replay hides nothing and is not repeated', async () => {
    // the live DM moved lastTs past the missed one; the REGISTERED snapshot wins
    const state: DmState = { lastTs: iso(60_000), delivered: [] }
    const sinceTs = state.lastTs
    markDelivered(state, msg('bob', 'live', 10_000, 'L'))
    const { deps, out } = harness(state, { bob: [msg('bob', 'missed', 30_000, 'M'), msg('bob', 'live', 10_000, 'L')] })
    await runDmReplay({ ...deps, sinceTs })
    expect(out.delivered.map((m) => m.text)).toEqual(['missed'])
  })
  test('queries start just before lastTs and never before the age cutoff', async () => {
    const { deps, out } = harness({ lastTs: iso(60_000), delivered: [] }, { bob: [msg('bob', 'x', 1000, 'x')] })
    await runDmReplay(deps)
    expect(out.calls).toEqual([`bob@${iso(60_001)}`])
    const old = harness({ lastTs: iso(3 * DM_REPLAY_MAX_AGE_MS), delivered: [] }, { bob: [msg('bob', 'x', 1000, 'x')] })
    await runDmReplay(old.deps)
    expect(old.out.calls).toEqual([`bob@${iso(DM_REPLAY_MAX_AGE_MS)}`])
    expect(old.out.notices[0]).toContain('older than 24 h not replayed, from: bob')
  })
  test('stale DM whose latest line is our own: no notice, watermark moves (no repeat on reconnect)', async () => {
    const A = DM_REPLAY_MAX_AGE_MS
    const state: DmState = { lastTs: iso(3 * A), delivered: [] }
    const convo = { bob: [msg('bob', 'old question', 2.5 * A, 'q'), msg('agent', 'old answer', 1.5 * A, 'r')] }
    const first = harness(state, convo)
    await runDmReplay(first.deps)
    expect(first.out.notices).toEqual([])
    expect(first.out.delivered).toEqual([])
    expect(Date.parse(state.lastTs)).toBeGreaterThanOrEqual(NOW - 1.5 * A)
  })
  test('stale inbound DM: noticed once, not on the next reconnect', async () => {
    const A = DM_REPLAY_MAX_AGE_MS
    const state: DmState = { lastTs: iso(3 * A), delivered: [] }
    const convo = { bob: [msg('bob', 'old', 1.5 * A, 'o')] }
    const first = harness(state, convo)
    await runDmReplay(first.deps)
    expect(first.out.notices.length).toBe(1)
    expect(first.out.notices[0]).toContain('older than 24 h not replayed, from: bob')
    const again = harness(state, convo)
    await runDmReplay(again.deps)
    expect(again.out.notices).toEqual([])
  })
  test('more than the fetch limit from one sender: the NEWEST are delivered, the dropped ones are older', async () => {
    const n = DM_REPLAY_FETCH_LIMIT + 30
    const msgs = Array.from({ length: n }, (_, i) => msg('bob', `m${i}`, 50_000 - i, `id${i}`))
    const state: DmState = { lastTs: iso(60_000), delivered: [] }
    const { deps, out } = harness(state, { bob: msgs })
    await runDmReplay(deps)
    expect(out.delivered.length).toBe(50)
    expect(out.delivered[0].text).toBe(`m${n - 50}`)
    expect(out.delivered[49].text).toBe(`m${n - 1}`)  // the very newest is delivered
    expect(out.notices.length).toBe(1)
    expect(out.notices[0]).toContain('at least 50 older DM(s) not replayed')
    expect(state.lastTs).toBe(msgs[n - 1].ts)  // nothing NEWER than lastTs went unfetched
    const again = harness(state, { bob: [...msgs, msg('bob', 'after', 100, 'after')] })
    await runDmReplay(again.deps)
    expect(again.out.delivered.map((m) => m.text)).toEqual(['after'])
  })
  test('over the cap across senders: one notice first, then the newest 50', async () => {
    const msgs = Array.from({ length: 70 }, (_, i) => msg(i % 2 ? 'bob' : 'amy', `m${i}`, 10_000 - i, `id${i}`))
    const convo = { amy: msgs.filter((m) => m.nick === 'amy'), bob: msgs.filter((m) => m.nick === 'bob') }
    const { deps, out } = harness({ lastTs: iso(60_000), delivered: [] }, convo)
    await runDmReplay(deps)
    expect(out.notices.length).toBe(1)
    expect(out.notices[0]).toContain('20 older DM(s) not replayed')
    expect(out.notices[0]).not.toContain('at least')
    expect(out.delivered.map((m) => m.text)).toEqual(msgs.slice(20).map((m) => m.text))
  })
  test('a failed conversation is retried from its own point, even after lastTs moved on (live DM)', async () => {
    const state: DmState = { lastTs: iso(60_000), delivered: [] }
    const convo = { bob: [msg('bob', 'b', 30_000, 'b')], amy: [msg('amy', 'a', 20_000, 'a')] }
    const first = harness(state, convo, { failFor: ['amy'] })
    const r = await runDmReplay(first.deps)
    expect(r.complete).toBe(false)
    expect(first.out.delivered.map((m) => m.text)).toEqual(['b'])
    expect(state.pending).toEqual({ amy: iso(60_000) })
    // a live DM later in the session pushes lastTs past amy's message
    markDelivered(state, msg('zed', 'live', 1_000, 'z'))
    const second = harness(state, { ...convo, zed: [msg('zed', 'live', 1_000, 'z')] })
    await runDmReplay(second.deps)
    expect(second.out.delivered.map((m) => m.text)).toEqual(['a'])
    expect(state.pending).toBeUndefined()
  })
  test('a failed TARGETS listing is retried from its point too', async () => {
    const state: DmState = { lastTs: iso(60_000), delivered: [] }
    const convo = { bob: [msg('bob', 'b', 30_000, 'b')] }
    await runDmReplay(harness(state, convo, { failTargets: true }).deps)
    expect(state.pending).toEqual({ '*': iso(60_000) })
    markDelivered(state, msg('zed', 'live', 1_000, 'z'))
    const second = harness(state, convo)
    await runDmReplay(second.deps)
    expect(second.out.delivered.map((m) => m.text)).toEqual(['b'])
    expect(state.pending).toBeUndefined()
  })
  test('TARGETS is paginated: more correspondents than one page all get replayed', async () => {
    const convo: Record<string, DmMessage[]> = {}
    const total = DM_REPLAY_TARGET_PAGE * 2 + 7
    for (let i = 0; i < total; i++) convo[`u${i}`] = [msg(`u${i}`, `hi ${i}`, 50_000 - i * 10, `x${i}`)]
    const { deps, out } = harness({ lastTs: iso(60_000), delivered: [] }, convo)
    await runDmReplay(deps)
    expect(out.pages).toBe(3)
    expect(new Set(out.calls.map((c) => c.split('@')[0])).size).toBe(total)
    // capped at 50 delivered, the rest announced — but every conversation was looked at
    expect(out.delivered.length).toBe(50)
    expect(out.notices[0]).toContain(`${total - 50} older DM(s)`)
  })
})

describe('single-writer lock', () => {
  test('first taker wins; a live holder blocks; a dead or reused-pid holder is taken over; release', () => {
    const lock = join(mkdtempSync(join(tmpdir(), 'dmr-')), 'dm-replay.json.lock')
    const alive = new Map<number, string>([[100, '100 5 boot'], [200, '200 9 boot']])
    const identityOf = (pid: number) => alive.get(pid) ?? null
    expect(acquireLock(lock, '100 5 boot', identityOf)).toBe(true)
    expect(statSync(lock).mode & 0o777).toBe(0o600)
    expect(acquireLock(lock, '100 5 boot', identityOf)).toBe(true)   // re-entrant
    expect(acquireLock(lock, '200 9 boot', identityOf)).toBe(false)  // 100 is alive
    alive.set(100, '100 77 boot')  // pid 100 reused by another process after a restart
    expect(acquireLock(lock, '200 9 boot', identityOf)).toBe(true)
    expect(readFileSync(lock, 'utf8')).toBe('200 9 boot')
    releaseLock(lock, '100 5 boot')   // not ours: untouched
    expect(existsSync(lock)).toBe(true)
    releaseLock(lock, '200 9 boot')
    expect(existsSync(lock)).toBe(false)
  })
})

// Live DMs still in the coalesce buffer (review 2026-12-17, feat/coalesce-incoming).
describe('in-flight live DMs', () => {
  test('clampToInFlight keeps the watermark strictly below the earliest DM in flight', () => {
    const st: DmState = { lastTs: iso(1_000), delivered: [] }
    clampToInFlight(st, new Map([['id:b2', NOW - 5_000], ['id:b1', NOW - 8_000], ['id:bad', NaN]]))
    expect(st.lastTs).toBe(new Date(NOW - 8_000 - 1).toISOString())
    const below: DmState = { lastTs: iso(20_000), delivered: [] }
    clampToInFlight(below, new Map([['id:b1', NOW - 8_000]]))
    expect(below.lastTs).toBe(iso(20_000))  // already below: untouched
    clampToInFlight(below, new Map())
    expect(below.lastTs).toBe(iso(20_000))
  })

  test('replay skips a DM still in the live buffer: not delivered, not marked, watermark below it', async () => {
    const buffered = msg('bob', 'still in the live buffer', 30_000, 'live1')
    const missed = msg('amy', 'missed while away', 20_000, 'a1')
    const state: DmState = { lastTs: iso(60_000), delivered: [] }
    const inFlight: InFlight = new Map([[dedupKey(buffered), Date.parse(buffered.ts)]])
    const { deps, out } = harness(state, { bob: [buffered], amy: [missed] })
    // the server.ts wiring: skip what is in flight, clamp before saving
    const save = deps.save
    const wired = { ...deps, skip: (m: DmMessage) => inFlight.has(dedupKey(m)), save: (s: DmState) => { clampToInFlight(s, inFlight); save(s) } }
    await runDmReplay(wired)
    expect(out.delivered.map((m) => m.text)).toEqual(['missed while away'])
    const saved = out.saved[out.saved.length - 1]
    expect(saved.delivered).not.toContain('id:live1')
    expect(Date.parse(saved.lastTs)).toBeLessThan(Date.parse(buffered.ts))
  })

  test('a skipped in-flight DM whose live flush FAILS mid-pass stays above the saved watermark (review 27cd0eb)', async () => {
    const buffered = msg('bob', 'in the live buffer', 30_000, 'live1')
    const other = msg('amy', 'missed while away', 20_000, 'a1')
    const state: DmState = { lastTs: iso(60_000), delivered: [] }
    const inFlight: InFlight = new Map([[dedupKey(buffered), Date.parse(buffered.ts)]])
    const failed: InFlight = new Map()
    const { deps, out } = harness(state, { bob: [buffered], amy: [other] })
    const save = deps.save
    const wired = {
      ...deps,
      skip: (m: DmMessage) => inFlight.has(dedupKey(m)),
      // while replay delivers amy's DM, bob's live flush fails: recorded failed, leaves in-flight
      deliver: async (m: DmMessage) => {
        out.delivered.push(m)
        failed.set(dedupKey(buffered), Date.parse(buffered.ts)); inFlight.delete(dedupKey(buffered))
      },
      save: (s: DmState) => { clampToInFlight(s, inFlight, failed, NOW); save(s) },  // saveDmStateFor
    }
    await runDmReplay(wired)
    const saved = out.saved[out.saved.length - 1]
    expect(saved.delivered).not.toContain('id:live1')
    expect(Date.parse(saved.lastTs)).toBeLessThan(Date.parse(buffered.ts))
  })

  test('replay marks a DM delivered only after its notification went out', async () => {
    const m = msg('amy', 'x', 20_000, 'a1')
    const state: DmState = { lastTs: iso(60_000), delivered: [] }
    const { deps } = harness(state, { amy: [m] })
    let markedDuring: boolean | null = null
    await runDmReplay({ ...deps, deliver: async () => { markedDuring = state.delivered.includes('id:a1') } })
    expect(markedDuring).toBe(false)
    expect(state.delivered).toContain('id:a1')
  })

  test('a failed DM older than the replay age cutoff no longer pins the watermark', () => {
    const st: DmState = { lastTs: iso(1_000), delivered: [] }
    clampToInFlight(st, new Map(), new Map([['id:old', NOW - 25 * 3_600_000]]), NOW)
    expect(st.lastTs).toBe(iso(1_000))
    clampToInFlight(st, new Map(), new Map([['id:new', NOW - 5_000]]), NOW)
    expect(st.lastTs).toBe(new Date(NOW - 5_001).toISOString())
  })

  test('holdInFlight releases the key when the handoff throws, keeps it on success', async () => {
    const inFlight: InFlight = new Map()
    await expect(holdInFlight(inFlight, 'id:x', iso(0), async () => { throw new Error('classify failed') })).rejects.toThrow('classify failed')
    expect(inFlight.has('id:x')).toBe(false)
    await holdInFlight(inFlight, 'id:y', iso(0), async () => {})
    expect(inFlight.get('id:y')).toBe(NOW)
  })
})
