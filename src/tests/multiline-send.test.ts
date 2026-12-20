// draft/multiline end to end: the real plugin (server.ts over MCP stdio) against the scripted IRC
// server (fake-ircd.ts). Run: bun test src/tests/multiline-send.test.ts
//
// Outgoing: with SMALLTALK_MULTILINE_SEND=1 and `batch` + `draft/multiline=max-bytes=…` acked, a long `send`/`dm` goes out as ONE
// batch (signed once, on the BATCH + line, over the reassembled text — ergo drops per-line client
// tags); without the cap, the wire output is the plain path: one signed PRIVMSG per part, [k/n]
// across the series (send-parts.ts). Both paths go through the rejection watch (send-ack.ts).
// Inbound: a batch from someone else is ONE notification.
import { test, expect, describe, afterEach, afterAll } from 'bun:test'
import * as crypto from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import IRC from 'irc-framework'
import { FakeIrcd, startPlugin, sleep, type Plugin } from './fake-ircd'
import { buildCanonicalBytes } from '../verify'
import { buildSendParts } from '../send-parts'

const ML_CAPS = 'sasl server-time message-tags batch account-tag draft/multiline=max-bytes=4096,max-lines=100'

let ircd: FakeIrcd | null = null
let plugin: Plugin | null = null
afterEach(async () => { await plugin?.stop(); ircd?.close(); plugin = null; ircd = null })

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
const keyDir = mkdtempSync(join(tmpdir(), 'stc-ml-key-'))
const keyPath = join(keyDir, 'id.pem')
afterAll(() => rmSync(keyDir, { recursive: true, force: true }))
writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, { mode: 0o600 })

// send = SMALLTALK_MULTILINE_SEND (outgoing batches are opt-in; inbound assembly is always on)
async function boot(caps?: string, send = true) {
  ircd = new FakeIrcd('chilli')
  if (caps) ircd.capLs = caps
  await ircd.listen()
  plugin = startPlugin(ircd.port, 'chilli', { HANZA_IDENTITY_KEY_PATH: keyPath, ...(send ? { SMALLTALK_MULTILINE_SEND: '1' } : {}) })
  await ircd.waitFor(/^WHOIS /, 10000)
  await sleep(300)
  return { ircd, plugin }
}

const parse = (l: string) => IRC.ircLineParser(l) as { command: string; params: string[]; tags: Record<string, string> }
const sentAfter = (i: FakeIrcd, from: number) => i.lines.slice(from).filter((l) => /(^| )(PRIVMSG|BATCH) /.test(l)).map(parse)
async function settle(i: FakeIrcd) { let n = -1; while (n !== i.lines.length) { n = i.lines.length; await sleep(200) } }

function sigOk(tags: Record<string, string>, target: string, body: string) {
  const c = buildCanonicalBytes(tags['+hanza.v'], tags['+hanza.ts'], 'chilli', target, body)
  return crypto.verify(null, c, publicKey, Buffer.from(tags['+hanza.sig'], 'base64'))
}

// A long line (> 400 B) + Polish text + an empty line, so both splits are exercised.
const LONG = 'zażółć gęślą jaźń '.repeat(40).trim()   // 40 * 27 B - 1 = 1079 B
const TEXT = `Cześć, raport:\n\n${LONG}\nkoniec`

// The plain path: one signed PRIVMSG per part, [k/n] across the series (== send-parts), no BATCH.
async function expectSplitPath(ircd: FakeIrcd, plugin: Plugin) {
  const from = ircd.lines.length
  const r = await plugin.call('send', { channel: '#general', text: TEXT })
  await settle(ircd)
  const out = sentAfter(ircd, from)
  expect(out.length).toBeGreaterThan(0)
  expect(out.every((m) => m.command === 'PRIVMSG' && m.params[0] === '#general' && m.tags.batch === undefined)).toBe(true)
  expect(ircd.lines.slice(from).some((l) => /(^| )BATCH /.test(l))).toBe(false)
  // 5 parts (header, 3 word-boundary chunks of LONG, 'koniec'); the empty line is dropped
  const expected = buildSendParts(TEXT)
  expect(expected.length).toBe(5)
  expect(out.map((m) => m.params[1])).toEqual(expected)
  expect(expected.every((p, i) => p.startsWith(`[${i + 1}/5] `) && Buffer.byteLength(p, 'utf8') <= 400)).toBe(true)
  for (const m of out) expect(sigOk(m.tags, '#general', m.params[1])).toBe(true)
  expect(String(r.result?.content?.[0]?.text)).toContain('(5 czesci)')
}

describe('outgoing without draft/multiline (fallback = old behaviour)', () => {
  test('flag on, cap missing -> split path, [k/n] across the series, no BATCH', async () => {
    const { ircd, plugin } = await boot()
    await expectSplitPath(ircd, plugin)
  }, 20000)
})

describe('SMALLTALK_MULTILINE_SEND (outgoing batches opt-in, default off)', () => {
  test('flag off + cap acked -> split path, no BATCH on the wire', async () => {
    const { ircd, plugin } = await boot(ML_CAPS, false)
    expect(ircd.lines.some((l) => /^CAP REQ .*draft\/multiline/.test(l))).toBe(true)   // still requested
    await expectSplitPath(ircd, plugin)
  }, 20000)

  test('flag on + cap acked -> batch', async () => {
    const { ircd, plugin } = await boot(ML_CAPS, true)
    const from = ircd.lines.length
    await plugin.call('send', { channel: '#general', text: TEXT })
    await settle(ircd)
    expect(ircd.lines.slice(from).some((l) => /(^| )BATCH \+\S+ draft\/multiline #general$/.test(l))).toBe(true)
  }, 20000)
})

describe('outgoing with draft/multiline', () => {
  test('long send -> ONE batch: line per PRIVMSG, concat for the long line, signature on BATCH +', async () => {
    const { ircd, plugin } = await boot(ML_CAPS)
    const from = ircd.lines.length
    await plugin.call('send', { channel: '#general', text: TEXT })
    await settle(ircd)
    const out = sentAfter(ircd, from)
    const [start, ...rest] = out
    const end = rest.pop()!
    expect(start.command).toBe('BATCH')
    expect(start.params.slice(1)).toEqual(['draft/multiline', '#general'])
    const ref = start.params[0].slice(1)
    expect(end.command).toBe('BATCH')
    expect(end.params).toEqual(['-' + ref])
    expect(rest.every((m) => m.command === 'PRIVMSG' && m.tags.batch === ref && m.tags['+hanza.sig'] === undefined)).toBe(true)
    expect(rest.map((m) => m.tags['draft/multiline-concat'] !== undefined)).toEqual([false, false, false, true, true, false])
    for (const m of rest) expect(Buffer.byteLength(m.params[1], 'utf8')).toBeLessThanOrEqual(400)
    // the blank line travels as an EMPTY trailing param, written with the ':' (else the server sees no text)
    expect(rest[1].params[1]).toBe('')
    expect(ircd.lines.slice(from).some((l) => /^@batch=\S+ PRIVMSG #general :$/.test(l))).toBe(true)
    // what a multiline receiver reassembles == the text, blank line included, exactly
    const joined = rest.map((m, i) => (i === 0 || m.tags['draft/multiline-concat'] !== undefined ? '' : '\n') + m.params[1]).join('')
    expect(joined).toBe(TEXT)
    expect(sigOk(start.tags, '#general', joined)).toBe(true)
    expect(rest.some((m) => /^\[\d+\/\d+\]/.test(m.params[1]))).toBe(false)   // one batch: no marker
  }, 20000)

  test('over max-bytes -> several batches, [k/n] on each, each signed', async () => {
    const { ircd, plugin } = await boot(ML_CAPS)
    const from = ircd.lines.length
    const text = Array.from({ length: 12 }, (_, i) => `${i} ${LONG}`).join('\n')   // ~12 KB
    await plugin.call('dm', { nick: 'jedrzej', text })
    await settle(ircd)
    const out = sentAfter(ircd, from)
    const starts = out.filter((m) => m.command === 'BATCH' && m.params[0].startsWith('+'))
    expect(starts.length).toBeGreaterThan(1)
    const n = starts.length
    starts.forEach((s, k) => {
      const ref = s.params[0].slice(1)
      const lines = out.filter((m) => m.command === 'PRIVMSG' && m.tags.batch === ref)
      const joined = lines.map((m, i) => (i === 0 || m.tags['draft/multiline-concat'] !== undefined ? '' : '\n') + m.params[1]).join('')
      expect(joined.startsWith(`[${k + 1}/${n}] `)).toBe(true)
      expect(Buffer.byteLength(joined, 'utf8')).toBeLessThanOrEqual(4096)
      expect(lines.length).toBeLessThanOrEqual(100)
      expect(s.params[2]).toBe('jedrzej')
      expect(sigOk(s.tags, 'jedrzej', joined)).toBe(true)
    })
    expect(out.filter((m) => m.command === 'BATCH' && m.params[0].startsWith('-')).length).toBe(n)
  }, 20000)

  test('a single short line is a plain PRIVMSG even with the cap', async () => {
    const { ircd, plugin } = await boot(ML_CAPS)
    const from = ircd.lines.length
    await plugin.call('send', { channel: '#general', text: 'krótko' })
    await settle(ircd)
    const out = sentAfter(ircd, from)
    expect(out.length).toBe(1)
    expect(out[0].command).toBe('PRIVMSG')
    expect(out[0].params).toEqual(['#general', 'krótko'])
    expect(sigOk(out[0].tags, '#general', 'krótko')).toBe(true)
  }, 20000)

  test('cap advertised without max-bytes -> fallback to plain PRIVMSGs', async () => {
    const { ircd, plugin } = await boot('sasl server-time message-tags batch draft/multiline')
    const from = ircd.lines.length
    await plugin.call('send', { channel: '#general', text: 'a\nb' })
    await settle(ircd)
    expect(sentAfter(ircd, from).map((m) => `${m.command} ${m.params.join(' ')}`)).toEqual(['PRIVMSG #general [1/2] a', 'PRIVMSG #general [2/2] b'])
  }, 20000)
})

describe('multiline batch under the rejection watch (O50)', () => {
  test('batch to a +m channel answered with 404 -> isError, NIE DOSTARCZONO', async () => {
    const { ircd, plugin } = await boot(ML_CAPS)
    const pending = plugin.call('send', { channel: '#mod', text: TEXT })
    await ircd.waitFor(/^BATCH -/)
    ircd.send(':fake 404 chilli #mod :Cannot send to channel (+m)')
    const r = await pending
    expect(ircd.lines.some((l) => /(^| )BATCH \+\S+ draft\/multiline #mod$/.test(l))).toBe(true)
    expect(r.result?.isError).toBe(true)
    expect(String(r.result?.content?.[0]?.text)).toContain('NIE DOSTARCZONO')
  }, 20000)

  test('batch rejected with FAIL BATCH (no target) -> isError', async () => {
    const { ircd, plugin } = await boot(ML_CAPS)
    const pending = plugin.call('dm', { nick: 'jedrzej', text: TEXT })
    await ircd.waitFor(/^BATCH -/)
    ircd.send(':fake FAIL BATCH MULTILINE_INVALID :Invalid multiline batch')
    const r = await pending
    expect(r.result?.isError).toBe(true)
    expect(String(r.result?.content?.[0]?.text)).toContain('FAIL BATCH MULTILINE_INVALID')
  }, 20000)

  test('negative control: accepted batch -> success, reports one multiline message', async () => {
    const { plugin } = await boot(ML_CAPS)
    const r = await plugin.call('send', { channel: '#general', text: TEXT })
    expect(r.result?.isError).toBeFalsy()
    expect(String(r.result?.content?.[0]?.text)).toContain('draft/multiline: 1 wiadomosc')
    expect(String(r.result?.content?.[0]?.text)).toContain('serwer nie odmowil')
  }, 20000)
})

describe('inbound multiline batch', () => {
  test('a batch from someone else is delivered as ONE notification (flag off: receiving is always on)', async () => {
    const { ircd, plugin } = await boot(ML_CAPS, false)
    ircd.send('@time=2026-12-14T10:00:00.000Z;msgid=m1;account=bob BATCH +b1 draft/multiline #general')
    ircd.send('@batch=b1 :bob!u@h PRIVMSG #general :pierwsza linia chilli')
    ircd.send('@batch=b1 :bob!u@h PRIVMSG #general :druga zażółć ')
    ircd.send('@batch=b1;draft/multiline-concat :bob!u@h PRIVMSG #general :gęślą')
    ircd.send(':fake BATCH -b1')
    const end = Date.now() + 5000
    let notes: any[] = []
    while (Date.now() < end) {
      notes = plugin.notes.filter((n) => String(n.content).includes('pierwsza linia'))
      if (notes.length) break
      await sleep(25)
    }
    await sleep(500)
    notes = plugin.notes.filter((n) => /pierwsza linia|druga|gęślą/.test(String(n.content)))
    expect(notes.length).toBe(1)
    expect(String(notes[0].content)).toContain('pierwsza linia chilli\ndruga zażółć gęślą')
  }, 20000)

  test('a blank line inside an inbound batch survives (empty PRIVMSG)', async () => {
    const { ircd, plugin } = await boot(ML_CAPS, false)
    ircd.send('@time=2026-12-20T20:00:00.000Z;msgid=m2;account=bob BATCH +b2 draft/multiline #general')
    ircd.send('@batch=b2 :bob!u@h PRIVMSG #general :przed pusta')
    ircd.send('@batch=b2 :bob!u@h PRIVMSG #general :')
    ircd.send('@batch=b2 :bob!u@h PRIVMSG #general :po pustej')
    ircd.send(':fake BATCH -b2')
    const end = Date.now() + 5000
    let notes: any[] = []
    while (Date.now() < end) {
      notes = plugin.notes.filter((n) => String(n.content).includes('przed pusta'))
      if (notes.length) break
      await sleep(25)
    }
    await sleep(500)
    notes = plugin.notes.filter((n) => /przed pusta|po pustej/.test(String(n.content)))
    expect(notes.length).toBe(1)
    expect(String(notes[0].content)).toContain('przed pusta\n\npo pustej')
  }, 20000)
})
