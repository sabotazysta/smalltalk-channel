// Incoming coalescing end to end: the real plugin (server.ts over MCP stdio) against a scripted IRC
// server (fake-ircd.ts). Unit tests for the buffer itself live in coalesce.test.ts; these check the
// wiring in server.ts — one notification per utterance, a completed multiline batch not delayed or
// merged, SMALLTALK_COALESCE_MS=0 restoring one notification per PRIVMSG.
// Run: bun test src/tests/coalesce-e2e.test.ts
import { test, expect, describe, afterEach } from 'bun:test'
import { FakeIrcd, startPlugin, sleep, type Plugin } from './fake-ircd'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

let ircd: FakeIrcd | null = null
let plugin: Plugin | null = null
afterEach(async () => { await plugin?.stop(); ircd?.close(); plugin = null; ircd = null })

async function boot(extra: Record<string, string> = {}) {
  ircd = new FakeIrcd('chilli')
  ircd.capLs += ' draft/multiline=max-bytes=4096,max-lines=100'
  await ircd.listen()
  plugin = startPlugin(ircd.port, 'chilli', extra)
  await ircd.waitFor(/^WHOIS /, 10000)
  await sleep(300)
  return { ircd, plugin }
}

const H = ':jedrzej!u@h'

/** The DM replay state the plugin persisted (one server+account entry), or null when none yet. */
function dmState(p: Plugin): { lastTs: string; delivered: string[] } | null {
  const f = join(p.home, '.claude', 'channels', 'smalltalk', 'dm-replay.json')
  if (!existsSync(f)) return null
  const all = JSON.parse(readFileSync(f, 'utf8'))
  const vals = Object.values(all) as any[]
  return vals.length ? vals[0] : null
}
/** A DM fragment with server-time + msgid tags, like ergo sends them. */
const dmLine = (msgid: string, time: string, text: string, extraTags = '') =>
  `@time=${time};msgid=${msgid}${extraTags} ${H} PRIVMSG chilli :${text}`
const dms = (p: Plugin) => p.notes.filter((n) => n.meta?.channel === 'dm')

describe('incoming coalescing (server.ts wiring)', () => {
  test('a DM split into a [k/n] series arrives as ONE notification, in order, with meta.parts', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`${H} PRIVMSG chilli :[2/3] druga`)
    ircd.send(`${H} PRIVMSG chilli :[1/3] pierwsza`)
    ircd.send(`${H} PRIVMSG chilli :[3/3] trzecia`)
    await sleep(1200)
    const got = dms(plugin)
    expect(got.length).toBe(1)
    expect(String(got[0].content)).toContain('[DM from jedrzej]: pierwsza\ndruga\ntrzecia')
    expect(String(got[0].content)).not.toContain('⚠️')
    expect(got[0].meta?.parts).toBe('3')
  }, 20000)

  test('an incomplete series is delivered after the window with a LOUD gap warning', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`${H} PRIVMSG chilli :[1/2] tylko pierwsza`)
    await sleep(1200)
    const got = dms(plugin)
    expect(got.length).toBe(1)
    expect(String(got[0].content)).toContain('brakuje czesci 2 z 2')
  }, 20000)

  test('a received multiline BATCH is one message already: delivered at once, not merged, no parts meta', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`BATCH +ml1 draft/multiline chilli`)
    ircd.send(`@batch=ml1 ${H} PRIVMSG chilli :linia jeden`)
    ircd.send(`@batch=ml1 ${H} PRIVMSG chilli :linia dwa`)
    ircd.send(`BATCH -ml1`)
    const t0 = Date.now()
    while (Date.now() - t0 < 3000 && dms(plugin).length === 0) await sleep(10)
    const latency = Date.now() - t0
    const got = dms(plugin)
    expect(got.length).toBe(1)
    expect(String(got[0].content)).toContain('linia jeden\nlinia dwa')
    expect(got[0].meta?.parts).toBeUndefined()
    // not held for the 400 ms window (generous bound: process + socket overhead)
    expect(latency).toBeLessThan(350)
    // a plain line right after is its own utterance, not glued onto the batch
    ircd.send(`${H} PRIVMSG chilli :osobno`)
    await sleep(1000)
    expect(dms(plugin).length).toBe(2)
  }, 20000)

  test('SMALLTALK_COALESCE_MS=0: one notification per PRIVMSG, raw text (pre-coalesce behaviour)', async () => {
    const { ircd, plugin } = await boot({ SMALLTALK_COALESCE_MS: '0' })
    ircd.send(`${H} PRIVMSG chilli :[1/2] a`)
    ircd.send(`${H} PRIVMSG chilli :[2/2] b`)
    await sleep(800)
    const got = dms(plugin)
    expect(got.length).toBe(2)
    expect(String(got[0].content)).toContain('[1/2] a')
  }, 20000)

  test('status reports the coalesce window and counters', async () => {
    const { plugin } = await boot()
    const r = await plugin.call('status')
    expect(String(r?.result?.content?.[0]?.text)).toContain('coalesce: window 400 ms')
  }, 20000)

  // DM replay guarantee (review 2026-12-17): a fragment counts as delivered only once the
  // notification went out — not when it entered the coalesce buffer.
  test('bridge closes (stdin EOF) with fragments still buffered ⇒ DM state NOT advanced past them', async () => {
    const { ircd, plugin } = await boot()
    await sleep(200)  // first-run state written at registration
    const before = dmState(plugin)
    const t = new Date(Date.now() + 1000).toISOString()
    ircd.send(dmLine('eof-1', t, '[1/2] zostaje w buforze'))
    await sleep(100)  // inside the 400 ms window, series incomplete
    const exited = new Promise<void>((r) => plugin.proc.on('close', () => r()))
    plugin.proc.stdin!.end()  // a normal Claude restart: MCP client gone
    await Promise.race([exited, sleep(3000)])
    const after = dmState(plugin)
    // the state file exists (first run recorded at registration), so the checks below aren't vacuous
    expect(before).not.toBeNull()
    expect(after).not.toBeNull()
    expect(after!.delivered).not.toContain('id:eof-1')
    expect(Date.parse(after!.lastTs)).toBeLessThan(Date.parse(t))
    expect(after!.lastTs).toBe(before!.lastTs)
  }, 20000)

  test('two senders: A flushes while B is still buffered, then stdin EOF ⇒ watermark stays below B', async () => {
    const { ircd, plugin } = await boot()
    await sleep(200)
    const tB = new Date(Date.now() + 1000).toISOString()
    const tA1 = new Date(Date.now() + 2000).toISOString()
    const tA2 = new Date(Date.now() + 3000).toISOString()
    ircd.send(`@time=${tB};msgid=b-1 :kacper!u@h PRIVMSG chilli :[1/2] czeka w buforze`)
    await sleep(50)
    ircd.send(dmLine('a-1', tA1, '[1/2] raz'))
    ircd.send(dmLine('a-2', tA2, '[2/2] dwa'))  // complete series ⇒ immediate flush, marks A delivered
    await sleep(250)  // A delivered and saved, B still inside its 400 ms window
    const mid = dmState(plugin)!
    expect(mid.delivered).toContain('id:a-2')  // A's save happened, so the check below is not vacuous
    expect(mid.delivered).not.toContain('id:b-1')
    const exited = new Promise<void>((r) => plugin.proc.on('close', () => r()))
    plugin.proc.stdin!.end()
    await Promise.race([exited, sleep(3000)])
    const after = dmState(plugin)!
    expect(after.delivered).not.toContain('id:b-1')
    // replay after the restart fetches DMs newer than lastTs: B's fragment must be above it
    expect(Date.parse(after.lastTs)).toBeLessThan(Date.parse(tB))
  }, 20000)

  test('normal flush ⇒ every fragment recorded, and only AFTER the notification', async () => {
    const { ircd, plugin } = await boot()
    await sleep(200)
    const t1 = new Date(Date.now() + 1000).toISOString()
    const t2 = new Date(Date.now() + 2000).toISOString()
    ircd.send(dmLine('ok-1', t1, '[1/2] raz'))
    await sleep(150)  // buffered, not delivered yet
    expect(dms(plugin).length).toBe(0)
    expect(dmState(plugin)?.delivered ?? []).not.toContain('id:ok-1')
    ircd.send(dmLine('ok-2', t2, '[2/2] dwa'))  // complete series ⇒ immediate flush
    await sleep(600)
    expect(dms(plugin).length).toBe(1)
    const st = dmState(plugin)!
    expect(st.delivered).toContain('id:ok-1')
    expect(st.delivered).toContain('id:ok-2')
    expect(st.lastTs).toBe(t2)
  }, 20000)

  test('a fragment already delivered (same msgid) is still dropped — live repeat and in-buffer repeat', async () => {
    const { ircd, plugin } = await boot()
    await sleep(200)
    const t = new Date(Date.now() + 1000).toISOString()
    ircd.send(dmLine('dup-1', t, 'jedna wiadomosc'))
    ircd.send(dmLine('dup-1', t, 'jedna wiadomosc'))  // repeated while still in the buffer
    await sleep(1000)
    expect(dms(plugin).length).toBe(1)
    expect(dms(plugin)[0].meta?.parts).toBeUndefined()
    ircd.send(dmLine('dup-1', t, 'jedna wiadomosc'))  // repeated after delivery
    await sleep(1000)
    expect(dms(plugin).length).toBe(1)
  }, 20000)

  test('invalid SMALLTALK_COALESCE_MS: loud warning on stderr, default window used', async () => {
    const { plugin } = await boot({ SMALLTALK_COALESCE_MS: 'abc' })
    expect(plugin.err()).toContain('invalid SMALLTALK_COALESCE_MS')
    const r = await plugin.call('status')
    expect(String(r?.result?.content?.[0]?.text)).toContain('coalesce: window 400 ms')
  }, 20000)

  test('coalesced fragments take the WORST human tier, not the first fragment\'s', async () => {
    const { ircd, plugin } = await boot()
    await sleep(200)
    const t = new Date(Date.now() + 1000).toISOString()
    ircd.send(dmLine('h-1', t, '[1/2] od czlowieka', ';account=jedrzej'))
    ircd.send(dmLine('h-2', t, '[2/2] bez konta'))
    await sleep(800)
    const got = dms(plugin)
    expect(got.length).toBe(1)
    expect(got[0].meta?.human).toBe('unknown')
  }, 20000)
})
