// `send` / `dm` end to end: the real plugin (server.ts over MCP stdio) against a scripted IRC
// server (fake-ircd.ts). Checks what goes on the WIRE and what the tool REPORTS — the two things
// the unit tests of send-parts.ts / send-ack.ts can't see. Run: bun test src/tests/send-path.test.ts
//
// O40/O51: a multi-part message must carry [k/n] across the whole series, so a lost tail is visible.
// O50: a PRIVMSG the server rejects (404 on +m, 401 no such nick) must NOT be reported as sent.
import { test, expect, describe, afterEach } from 'bun:test'
import { FakeIrcd, startPlugin, sleep, type Plugin } from './fake-ircd'

let ircd: FakeIrcd | null = null
let plugin: Plugin | null = null
afterEach(async () => { await plugin?.stop(); ircd?.close(); plugin = null; ircd = null })

async function boot() {
  ircd = new FakeIrcd('sender')
  await ircd.listen()
  // a wide grace window so the scripted rejection below can't lose the race on a slow CI box
  plugin = startPlugin(ircd.port, 'sender', { SMALLTALK_SEND_GRACE_MS: '1500' })
  await ircd.waitFor(/^WHOIS /, 10000)
  await sleep(300)
  return { ircd, plugin }
}

const resultText = (r: any) => String(r?.result?.content?.[0]?.text ?? '')
// body of every PRIVMSG to `target` the plugin put on the wire (tags stripped; a one-word
// trailing param goes out without the ':' — irc-framework only adds it when needed)
const wire = (i: FakeIrcd, target: string) =>
  i.lines.map((l) => l.replace(/^@\S+ /, ''))
    .filter((l) => l.startsWith(`PRIVMSG ${target} `))
    .map((l) => l.slice(`PRIVMSG ${target} `.length).replace(/^:/, ''))

describe('send path: [k/n] across the series (O40/O51)', () => {
  test('three short lines go out as [1/3] [2/3] [3/3]', async () => {
    const { ircd, plugin } = await boot()
    const r = await plugin.call('send', { channel: '#general', text: 'one\ntwo\nthree' })
    expect(r.result?.isError).toBeFalsy()
    expect(wire(ircd, '#general')).toEqual(['[1/3] one', '[2/3] two', '[3/3] three'])
    expect(resultText(r)).toContain('(3 czesci)')
  }, 20000)

  test('a single short line goes out bare, no marker', async () => {
    const { ircd, plugin } = await boot()
    await plugin.call('dm', { nick: 'peer', text: 'just one' })
    expect(wire(ircd, 'peer')).toEqual(['just one'])
  }, 20000)

  test('an over-long line: every part, WITH its marker, fits 400 B', async () => {
    const { ircd, plugin } = await boot()
    await plugin.call('dm', { nick: 'peer', text: 'zażółć gęślą jaźń '.repeat(60) })
    const parts = wire(ircd, 'peer')
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every((p, i) => p.startsWith(`[${i + 1}/${parts.length}] `))).toBe(true)
    expect(parts.every((p) => Buffer.byteLength(p, 'utf8') <= 400)).toBe(true)
  }, 20000)
})

describe('send path: a server rejection is an error, not "sent" (O50)', () => {
  test('send to a +m channel answered with 404 -> isError, NIE DOSTARCZONO', async () => {
    const { ircd, plugin } = await boot()
    const pending = plugin.call('send', { channel: '#mod', text: 'hello' })
    await ircd.waitFor(/PRIVMSG #mod /)
    ircd.send(':fake 404 sender #mod :Cannot send to channel (+m)')
    const r = await pending
    expect(r.result?.isError).toBe(true)
    expect(resultText(r)).toContain('NIE DOSTARCZONO')
  }, 20000)

  test('dm to a missing nick answered with 401 -> isError', async () => {
    const { ircd, plugin } = await boot()
    const pending = plugin.call('dm', { nick: 'ghost', text: 'hello' })
    await ircd.waitFor(/PRIVMSG ghost /)
    ircd.send(':fake 401 sender ghost :No such nick/channel')
    const r = await pending
    expect(r.result?.isError).toBe(true)
    expect(resultText(r)).toContain('NIE DOSTARCZONO')
  }, 20000)

  test('multi-part send: 404 arriving after part 2 of 3 -> the whole send is an error', async () => {
    const { ircd, plugin } = await boot()
    const pending = plugin.call('send', { channel: '#mod', text: 'one\ntwo\nthree' })
    await ircd.waitFor(/PRIVMSG #mod :?\[2\/3\] /)
    ircd.send(':fake 404 sender #mod :Cannot send to channel (+m)')
    const r = await pending
    expect(wire(ircd, '#mod')).toEqual(['[1/3] one', '[2/3] two', '[3/3] three'])
    expect(r.result?.isError).toBe(true)
    expect(resultText(r)).toContain('NIE DOSTARCZONO')
  }, 20000)

  test('negative control: a rejection for ANOTHER target does not fail this send', async () => {
    const { ircd, plugin } = await boot()
    const pending = plugin.call('send', { channel: '#general', text: 'hello' })
    await ircd.waitFor(/PRIVMSG #general /)
    ircd.send(':fake 404 sender #other :Cannot send to channel (+m)')
    const r = await pending
    expect(r.result?.isError).toBeFalsy()
    // says exactly what it knows: no rejection seen — not "delivered"
    expect(resultText(r)).toContain('serwer nie odmowil')
  }, 20000)
})
