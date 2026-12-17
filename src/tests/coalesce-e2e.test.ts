// Incoming coalescing end to end: the real plugin (server.ts over MCP stdio) against a scripted IRC
// server (fake-ircd.ts). Unit tests for the buffer itself live in coalesce.test.ts; these check the
// wiring in server.ts — one notification per utterance, a completed multiline batch not delayed or
// merged, SMALLTALK_COALESCE_MS=0 restoring one notification per PRIVMSG.
// Run: bun test src/tests/coalesce-e2e.test.ts
import { test, expect, describe, afterEach } from 'bun:test'
import { FakeIrcd, startPlugin, sleep, type Plugin } from './fake-ircd'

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
})
