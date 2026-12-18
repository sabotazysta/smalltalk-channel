// DM replay racing a live coalesced DM, end to end: the real plugin (server.ts over MCP stdio)
// against the scripted IRC server answering CHATHISTORY TARGETS/LATEST from its `history`.
// Review 2026-12-18 (27cd0eb): replay skipped DM B because B sat in the live coalesce buffer, yet
// saved lastTs = newest fetched ≥ B.ts after B's live flush had failed ⇒ B never replayed.
// Run: bun test src/tests/dm-replay-e2e.test.ts
import { test, expect, afterEach } from 'bun:test'
import { FakeIrcd, startPlugin, sleep, type Plugin } from './fake-ircd'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

let ircd: FakeIrcd | null = null
let plugins: Plugin[] = []
let keyring: ReturnType<typeof Bun.serve> | null = null
afterEach(async () => {
  for (const p of plugins) await p.stop()
  ircd?.close(); keyring?.stop(true)
  plugins = []; ircd = null; keyring = null
})

const stateFile = (home: string) => join(home, '.claude', 'channels', 'smalltalk', 'dm-replay.json')
function readState(home: string): Record<string, { lastTs: string; delivered: string[] }> {
  return JSON.parse(readFileSync(stateFile(home), 'utf8'))
}
async function until(cond: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(25)
  }
}
const exited = (p: Plugin) => new Promise<void>((r) => { if (p.proc.exitCode !== null) r(); else p.proc.on('close', () => r()) })

test('replay skips a buffered live DM whose flush then fails (stdin EOF) ⇒ it is replayed after the restart', async () => {
  ircd = new FakeIrcd('chilli')
  ircd.capLs += ' draft/chathistory'
  await ircd.listen()
  // keyring answers only when the test lets it: holds the REPLAYED signed DM's notification open
  let keyHits = 0
  let openGate!: () => void
  const gate = new Promise<void>((r) => { openGate = r })
  keyring = Bun.serve({ port: 0, fetch: async () => { keyHits++; await gate; return new Response('no', { status: 404 }) } })
  const env = {
    HANZA_KEYRING_URL: `http://127.0.0.1:${keyring.port}`,
    SMALLTALK_COALESCE_MS: '3000',  // B stays in the coalesce buffer for the whole race
  }

  // run 1: first run records the state entry (key) — then the watermark is moved a minute back
  const p1 = startPlugin(ircd.port, 'chilli', env); plugins.push(p1)
  const home = p1.home
  await until(() => existsSync(stateFile(home)), 10000, 'first-run state')
  await p1.stop(); await exited(p1)
  const seeded = readState(home)
  const key = Object.keys(seeded)[0]
  seeded[key] = { lastTs: new Date(Date.now() - 60_000).toISOString(), delivered: [] }
  writeFileSync(stateFile(home), JSON.stringify(seeded))

  const tB = new Date(Date.now()).toISOString()
  const tZ = new Date(Date.now() + 1000).toISOString()
  const B = { nick: 'kacper', ts: tB, msgid: 'b-1', text: '[1/2] B czeka w buforze' }
  ircd.history.push(B, {
    nick: 'zosia', ts: tZ, msgid: 'z-1', text: 'Z podpisana',
    tags: '+hanza.v=1;+hanza.sig=AAAA;+hanza.kid=k-zosia;+hanza.ts=1',
  })
  // B arrives live (and is buffered, in flight) just before the replay lists its targets
  let sentLive = false
  ircd.beforeHistory = async (q) => {
    if (sentLive || !/^TARGETS/i.test(q)) return
    sentLive = true
    ircd!.send(`@time=${tB};msgid=b-1 :kacper!u@h PRIVMSG chilli :${B.text}`)
    await sleep(300)
  }

  // run 2: replay fetches B (skipped: in flight) and Z, then waits on Z's keyring lookup
  const p2 = startPlugin(ircd.port, 'chilli', { ...env, HOME: home }); plugins.push(p2)
  await until(() => keyHits >= 1, 15000, 'replay emitting Z')
  expect(sentLive).toBe(true)
  expect(p2.notes.filter((n) => n.meta?.channel === 'dm').length).toBe(0)  // B still buffered
  // meanwhile another sender's complete series is delivered live and SAVES the state
  const tC1 = new Date(Date.now() + 2000).toISOString()
  const tC2 = new Date(Date.now() + 2001).toISOString()
  ircd.history.push({ nick: 'ola', ts: tC1, msgid: 'c-1', text: '[1/2] C raz' }, { nick: 'ola', ts: tC2, msgid: 'c-2', text: '[2/2] C dwa' })
  ircd.send(`@time=${tC1};msgid=c-1 :ola!u@h PRIVMSG chilli :[1/2] C raz`)
  ircd.send(`@time=${tC2};msgid=c-2 :ola!u@h PRIVMSG chilli :[2/2] C dwa`)
  await until(() => readState(home)[key].delivered.includes('id:c-2'), 5000, 'live save of C')
  p2.proc.stdin!.end()  // Claude restarts: B's flush now fails (client gone) while replay is mid-pass
  await sleep(100)
  openGate()  // Z's notification "completes" into the dead pipe, replay reaches its save
  await Promise.race([exited(p2), sleep(3000)])

  const after = readState(home)[key]
  expect(after.delivered).toContain('id:c-2')  // the live save happened: the checks below are not vacuous
  expect(after.delivered).not.toContain('id:b-1')
  // Z's notification was still pending (then went to a dead pipe): not recorded as delivered
  expect(after.delivered).not.toContain('id:z-1')
  // the next replay fetches DMs newer than lastTs: B must be above it
  expect(Date.parse(after.lastTs)).toBeLessThan(Date.parse(tB))

  // run 3 (restart): B and Z are replayed
  ircd.beforeHistory = null
  const p3 = startPlugin(ircd.port, 'chilli', { ...env, HOME: home }); plugins.push(p3)
  await until(() => p3.notes.some((n) => n.meta?.replayed === 'true' && String(n.content).includes('B czeka w buforze')), 15000, 'B replayed')
  await until(() => p3.notes.some((n) => n.meta?.replayed === 'true' && String(n.content).includes('Z podpisana')), 5000, 'Z replayed')
  expect(p3.notes.some((n) => String(n.content).includes('C dwa'))).toBe(false)  // C was delivered: not again
}, 60000)

// Review 2026-12-18 (199fc11, pre-existing since b33d72f): while a replay pass is still fetching, the
// DMs it fetched-but-not-emitted (Alice) or not fetched yet (Bob, slow LATEST) are in no in-flight
// set. A live DM from Carol delivered meanwhile saved lastTs = Carol's ts; a SIGKILL before the
// replay's final save ⇒ the next start replays only after Carol ⇒ Alice's and Bob's DMs lost.
test('live save during a replay pass keeps lastTs at the replay snapshot ⇒ SIGKILL mid-replay loses nothing', async () => {
  ircd = new FakeIrcd('chilli')
  ircd.capLs += ' draft/chathistory'
  await ircd.listen()
  const env = { SMALLTALK_COALESCE_MS: '200' }

  const p1 = startPlugin(ircd.port, 'chilli', env); plugins.push(p1)
  const home = p1.home
  await until(() => existsSync(stateFile(home)), 10000, 'first-run state')
  await p1.stop(); await exited(p1)
  const seeded = readState(home)
  const key = Object.keys(seeded)[0]
  const snapshot = new Date(Date.now() - 60_000).toISOString()
  seeded[key] = { lastTs: snapshot, delivered: [] }
  writeFileSync(stateFile(home), JSON.stringify(seeded))

  const tA = new Date(Date.now() - 30_000).toISOString()
  const tB = new Date(Date.now() - 20_000).toISOString()
  ircd.history.push(
    { nick: 'alice', ts: tA, msgid: 'a-1', text: 'Alice przegapiona' },
    { nick: 'bob', ts: tB, msgid: 'b-1', text: 'Bob przegapiony' },
  )
  // Bob's LATEST hangs (well under the 10 s query timeout) until the test lets it go
  let bobAsked = false
  let releaseBob!: () => void
  const bobGate = new Promise<void>((r) => { releaseBob = r })
  ircd.beforeHistory = async (q) => {
    if (/^LATEST bob /i.test(q)) { bobAsked = true; await bobGate }
  }

  const p2 = startPlugin(ircd.port, 'chilli', { ...env, HOME: home }); plugins.push(p2)
  try {
    await until(() => bobAsked, 15000, 'replay querying bob')  // Alice fetched, not emitted yet
    const tC = new Date().toISOString()
    ircd.history.push({ nick: 'carol', ts: tC, msgid: 'c-1', text: 'Carol na zywo' })
    ircd.send(`@time=${tC};msgid=c-1 :carol!u@h PRIVMSG chilli :Carol na zywo`)
    await until(() => readState(home)[key].delivered.includes('id:c-1'), 5000, 'live save of Carol')
    expect(p2.notes.some((n) => String(n.content).includes('Alice przegapiona'))).toBe(false)  // replay still mid-pass
    p2.proc.kill('SIGKILL')  // no graceful save
    await exited(p2)
  } finally {
    releaseBob()
  }

  const after = readState(home)[key]
  expect(after.delivered).toContain('id:c-1')  // the live save happened: the check below is not vacuous
  expect(Date.parse(after.lastTs)).toBeLessThanOrEqual(Date.parse(snapshot))

  // restart: Alice and Bob are replayed, Carol is not delivered twice
  ircd.beforeHistory = null
  const p3 = startPlugin(ircd.port, 'chilli', { ...env, HOME: home }); plugins.push(p3)
  await until(() => p3.notes.some((n) => n.meta?.replayed === 'true' && String(n.content).includes('Alice przegapiona')), 15000, 'Alice replayed')
  await until(() => p3.notes.some((n) => n.meta?.replayed === 'true' && String(n.content).includes('Bob przegapiony')), 5000, 'Bob replayed')
  expect(p3.notes.some((n) => String(n.content).includes('Carol na zywo'))).toBe(false)
}, 60000)
