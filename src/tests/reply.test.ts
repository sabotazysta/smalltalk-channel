// Reply context (`+draft/reply`): unit tests for reply.ts and the server.ts wiring end to end
// (the real plugin over MCP stdio against fake-ircd.ts).
// Run: bun test src/tests/reply.test.ts
import { test, expect, describe, afterEach } from 'bun:test'
import { FakeIrcd, startPlugin, sleep, type Plugin } from './fake-ircd'
import { ReplyBuffer, replyTagOf, replyPrefix } from '../reply'

describe('reply.ts', () => {
  test('replyTagOf: +draft/reply, draft/reply, absent, malformed', () => {
    expect(replyTagOf({ '+draft/reply': 'abc123' })).toBe('abc123')
    expect(replyTagOf({ 'draft/reply': 'abc123' })).toBe('abc123')
    expect(replyTagOf({ msgid: 'x' })).toBeNull()
    expect(replyTagOf(undefined)).toBeNull()
    expect(replyTagOf({ '+draft/reply': '' })).toBe('malformed')
    expect(replyTagOf({ '+draft/reply': 'a b' })).toBe('malformed')
    expect(replyTagOf({ '+draft/reply': 'a\r\nQUIT' })).toBe('malformed')
    expect(replyTagOf({ '+draft/reply': 'x'.repeat(200) })).toBe('malformed')
  })

  test('ReplyBuffer evicts the least recently used entry', () => {
    const b = new ReplyBuffer(2)
    b.set('a', { nick: 'n', text: 'A', target: '#c' })
    b.set('b', { nick: 'n', text: 'B', target: '#c' })
    b.get('a')  // a is now the most recent
    b.set('c', { nick: 'n', text: 'C', target: '#c' })
    expect(b.get('b')).toBeUndefined()
    expect(b.get('a')?.text).toBe('A')
    expect(b.size).toBe(2)
  })

  test('replyPrefix: newlines collapsed, 300 chars + …, unavailable form', () => {
    expect(replyPrefix({ nick: 'jedrzej', text: 'raz\ndwa\r\n  trzy' }, 'id')).toBe('[odpowiedź na jedrzej: „raz dwa trzy”] ')
    const long = replyPrefix({ nick: 'x', text: 'ą'.repeat(301) }, 'id')
    expect(long).toBe(`[odpowiedź na x: „${'ą'.repeat(300)}…”] `)
    expect(replyPrefix({ nick: 'x', text: 'b'.repeat(300) }, 'id')).toBe(`[odpowiedź na x: „${'b'.repeat(300)}”] `)
    expect(replyPrefix(null, 'm1')).toBe('[odpowiedź na wiadomość m1, treść niedostępna] ')
  })
})

let ircd: FakeIrcd | null = null
let plugin: Plugin | null = null
afterEach(async () => { await plugin?.stop(); ircd?.close(); plugin = null; ircd = null })

async function boot() {
  ircd = new FakeIrcd('chilli')
  ircd.capLs += ' draft/multiline=max-bytes=4096,max-lines=100'
  await ircd.listen()
  plugin = startPlugin(ircd.port, 'chilli')
  await ircd.waitFor(/^WHOIS /, 10000)
  await sleep(300)
  return { ircd, plugin }
}

const now = () => new Date().toISOString()
const J = ':jedrzej!u@h'
const B = ':bob!u@h'
const high = (p: Plugin) => p.notes.filter((n) => n.meta?.priority === 'high')
async function waitHigh(p: Plugin, n: number, ms = 4000) {
  const end = Date.now() + ms
  while (Date.now() < end && high(p).length < n) await sleep(25)
  return high(p)
}

describe('+draft/reply end to end', () => {
  test('channel: reply to a buffered message gets the quote, meta.reply_to(_nick), no extra notification', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`@time=${now()};msgid=orig1 ${B} PRIVMSG #general :pierwsza linia`)
    await sleep(100)
    ircd.send(`@time=${now()};msgid=r1;+draft/reply=orig1 ${J} PRIVMSG #general :chilli: zgadzam się`)
    const got = await waitHigh(plugin, 1)
    expect(got.length).toBe(1)
    expect(got[0].content).toBe('[odpowiedź na bob: „pierwsza linia”] [MENTION] <jedrzej> in #general: chilli: zgadzam się')
    expect(got[0].meta.reply_to).toBe('orig1')
    expect(got[0].meta.reply_to_nick).toBe('bob')
    expect(ircd.count(/^CHATHISTORY AROUND/)).toBe(0)  // served from the buffer
  }, 20000)

  test('DM: reply to an earlier DM; a multiline batch is quoted whole under the BATCH msgid', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`@time=${now()};msgid=mlb BATCH +ml1 draft/multiline chilli`)
    ircd.send(`@batch=ml1 ${J} PRIVMSG chilli :linia jeden`)
    ircd.send(`@batch=ml1 ${J} PRIVMSG chilli :linia dwa`)
    ircd.send(`BATCH -ml1`)
    await waitHigh(plugin, 1)
    ircd.send(`@time=${now()};msgid=r2;+draft/reply=mlb ${J} PRIVMSG chilli :to wyżej`)
    const got = await waitHigh(plugin, 2)
    expect(got.length).toBe(2)
    expect(got[0].meta.reply_to).toBeUndefined()
    expect(got[1].content).toBe('[odpowiedź na jedrzej: „linia jeden linia dwa”] [DM from jedrzej]: to wyżej')
    expect(got[1].meta.reply_to).toBe('mlb')
  }, 20000)

  test('buffer miss (e.g. our own message: no echo-message) ⇒ CHATHISTORY AROUND fallback', async () => {
    const { ircd, plugin } = await boot()
    ircd.aroundHistory.push(
      { from: 'jedrzej', to: 'chilli', ts: now(), msgid: 'before', text: 'sąsiad' },
      { from: 'chilli', to: 'jedrzej', ts: now(), msgid: 'own1', text: 'moja wcześniejsza odpowiedź' },
      { from: 'jedrzej', to: 'chilli', ts: now(), msgid: 'after', text: 'następna' },
    )
    ircd.send(`@time=${now()};msgid=r3;+draft/reply=own1 ${J} PRIVMSG chilli :a to?`)
    const got = await waitHigh(plugin, 1)
    expect(got.length).toBe(1)
    expect(got[0].content).toBe('[odpowiedź na chilli: „moja wcześniejsza odpowiedź”] [DM from jedrzej]: a to?')
    expect(got[0].meta.reply_to_nick).toBe('chilli')
    expect(await ircd.waitFor(/^CHATHISTORY AROUND/)).toBe('CHATHISTORY AROUND jedrzej msgid=own1 3')
    // the fetched lines are history: never notifications of their own
    await sleep(500)
    expect(plugin.notes.length).toBe(1)
    // a second reply to the same message comes from the buffer now
    ircd.send(`@time=${now()};msgid=r4;+draft/reply=own1 ${J} PRIVMSG chilli :jeszcze raz`)
    await waitHigh(plugin, 2)
    expect(ircd.count(/^CHATHISTORY AROUND/)).toBe(1)
    // fetch_history still works next to the reply machinery
    const r = await plugin.call('fetch_history', { channel: 'jedrzej' })
    expect(String(r?.result?.content?.[0]?.text)).toContain('no history')
  }, 20000)

  test('fallback: unknown msgid ⇒ "treść niedostępna", delivered at once', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`@time=${now()};msgid=r5;+draft/reply=gone ${J} PRIVMSG chilli :pamiętasz?`)
    const got = await waitHigh(plugin, 1)
    expect(got[0].content).toBe('[odpowiedź na wiadomość gone, treść niedostępna] [DM from jedrzej]: pamiętasz?')
    expect(got[0].meta.reply_to).toBe('gone')
    expect(got[0].meta.reply_to_nick).toBeUndefined()
  }, 20000)

  test('fallback timeout: delivered after ~2 s with "treść niedostępna"; other senders not held', async () => {
    const { ircd, plugin } = await boot()
    ircd.beforeHistory = () => sleep(4000)
    const t0 = Date.now()
    ircd.send(`@time=${now()};msgid=r6;+draft/reply=slow ${J} PRIVMSG chilli :hej`)
    await sleep(100)
    ircd.send(`@time=${now()};msgid=x7 ${B} PRIVMSG chilli :niezależna`)
    const first = await waitHigh(plugin, 1)
    expect(first[0].content).toContain('[DM from bob]: niezależna')
    expect(Date.now() - t0).toBeLessThan(1500)
    const got = await waitHigh(plugin, 2, 5000)
    const elapsed = Date.now() - t0
    expect(got[1].content).toBe('[odpowiedź na wiadomość slow, treść niedostępna] [DM from jedrzej]: hej')
    expect(elapsed).toBeGreaterThanOrEqual(1900)
    expect(elapsed).toBeLessThan(3500)
  }, 20000)

  test('truncation at 300 chars in the delivered notification', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`@time=${now()};msgid=long1 ${J} PRIVMSG chilli :${'x'.repeat(350)}`)
    await waitHigh(plugin, 1)
    ircd.send(`@time=${now()};msgid=r8;+draft/reply=long1 ${J} PRIVMSG chilli :za długie`)
    const got = await waitHigh(plugin, 2)
    expect(got[1].content).toBe(`[odpowiedź na jedrzej: „${'x'.repeat(300)}…”] [DM from jedrzej]: za długie`)
  }, 20000)

  test('malformed tag value: no crash, no query, message delivered unchanged', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(`@time=${now()};msgid=r9;+draft/reply=a\\sb\\r\\nQUIT ${J} PRIVMSG chilli :dziwny tag`)
    ircd.send(`@time=${now()};msgid=r10;+draft/reply= ${J} PRIVMSG chilli :pusty tag`)
    const got = await waitHigh(plugin, 1)
    await sleep(800)
    const all = high(plugin).map((n) => n.content).join('\n')
    expect(all).toContain('[DM from jedrzej]: dziwny tag')
    expect(all).toContain('pusty tag')
    expect(all).not.toContain('odpowiedź')
    expect(got[0].meta.reply_to).toBeUndefined()
    expect(ircd.count(/^CHATHISTORY AROUND/)).toBe(0)
    expect(plugin.proc.exitCode).toBeNull()
    expect(plugin.err()).toContain('malformed +draft/reply')
  }, 20000)
})
