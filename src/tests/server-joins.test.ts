// Server-side joins and small private groups, end to end: the real plugin (server.ts over MCP
// stdio) against a scripted IRC server (fake-ircd.ts). Run: bun test src/tests/server-joins.test.ts
//
// Measured 2026-12-09 (chilli, #chilli-x-morswin-x-wilk): ergo forces nick = account
// (force-nick-equals-account), so IRC_NICK=Chilli registers as `chilli`. Talk INVITEs, the plugin
// auto-joins, ergo echoes `:chilli!… JOIN #grp` — and the plugin compared that to the CONFIGURED
// nick case-sensitively ("chilli" !== "Chilli"), took it for someone else's join, never added the
// channel, and dropped every message in it.
import { test, expect, describe, afterEach } from 'bun:test'
import { FakeIrcd, startPlugin, sleep, type Plugin } from './fake-ircd'

let ircd: FakeIrcd | null = null
let plugin: Plugin | null = null
afterEach(async () => { await plugin?.stop(); ircd?.close(); plugin = null; ircd = null })

async function boot(extra: Record<string, string> = {}, forced = 'chilli', configured = 'Chilli') {
  ircd = new FakeIrcd(forced)
  await ircd.listen()
  plugin = startPlugin(ircd.port, configured, extra)
  await ircd.waitFor(/^WHOIS /, 10000)  // registered + seed asked
  await sleep(300)
  return { ircd, plugin }
}

const find = (p: Plugin, s: string) => p.notes.find((n) => String(n.content).includes(s))
async function waitNote(p: Plugin, s: string, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) { const n = find(p, s); if (n) return n; await sleep(25) }
  return undefined
}

describe('server-side joins', () => {
  test('invite -> JOIN echo under the server-forced nick (other case) is OUR join', async () => {
    const { ircd, plugin } = await boot()
    ircd.send(':jedrzej!u@h INVITE chilli #grp')
    await ircd.waitFor(/^JOIN #grp/)
    await sleep(300)
    const before = ircd.count(/^WHOIS /)
    ircd.send(':jedrzej!u@h PRIVMSG #grp :hello group')
    expect(await waitNote(plugin, 'hello group')).toBeDefined()
    expect(ircd.count(/^WHOIS /)).toBe(before)  // known from the JOIN line, no verification needed
  }, 20000)

  test('message in a channel we were put in with NO JOIN line: verified by WHOIS, then delivered', async () => {
    const { ircd, plugin } = await boot()
    ircd.addMember('#silent', '+nt', ['gosia', 'jedrzej', 'x1', 'x2', 'x3'])
    const before = ircd.count(/^WHOIS /)
    ircd.send(':gosia!u@h PRIVMSG #silent :first line')
    ircd.send(':gosia!u@h PRIVMSG #silent :second line')
    const n = await waitNote(plugin, 'first line')
    expect(n).toBeDefined()
    expect(ircd.count(/^WHOIS /)).toBe(before + 1)  // one check for both lines
    const ch = await plugin.call('list_channels')
    expect(JSON.stringify(ch)).toContain('#silent')
  }, 20000)

  test('a channel the server does NOT list stays dropped, and is not re-checked per message', async () => {
    const { ircd, plugin } = await boot()
    const before = ircd.count(/^WHOIS /)
    for (let i = 0; i < 5; i++) ircd.send(`:spam!u@h PRIVMSG #notmine :line ${i}`)
    await sleep(1500)
    for (let i = 5; i < 10; i++) ircd.send(`:spam!u@h PRIVMSG #notmine :line ${i}`)
    await sleep(1000)
    expect(plugin.notes.some((n) => String(n.content).includes('#notmine'))).toBe(false)
    expect(ircd.count(/^WHOIS /)).toBe(before + 1)
  }, 20000)

  test('periodic reconciliation picks up a server-side join with no JOIN line and no message', async () => {
    const { ircd, plugin } = await boot({ SMALLTALK_RECONCILE_MS: '1000' })
    ircd.addMember('#later', '+is', ['jedrzej'])
    await sleep(2500)
    expect(JSON.stringify(await plugin.call('list_channels'))).toContain('#later')
  }, 20000)
})

describe('small private groups', () => {
  test('+i with <= 5 members: an AGENT line is high priority, full text, every line', async () => {
    const { ircd, plugin } = await boot()
    ircd.addMember('#trio', '+is', ['jedrzej', 'gosia'])
    ircd.send(':jedrzej!u@h INVITE chilli #trio')  // plugin JOINs; already a member, gets JOIN + NAMES
    await ircd.waitFor(/^MODE #trio$/)
    await sleep(500)
    ircd.send(':bob!u@h PRIVMSG #trio :agent line one')
    ircd.send(':bob!u@h PRIVMSG #trio :agent line two')
    const a = await waitNote(plugin, 'agent line one'), b = await waitNote(plugin, 'agent line two')
    expect(a?.meta?.priority).toBe('high')
    expect(b?.meta?.priority).toBe('high')
    expect(String(a?.content)).toContain('[GROUP] [#trio] <bob> agent line one')
    expect(a?.meta?.small_group).toBe('true')
  }, 20000)

  test('small group learned from a message (no JOIN line): first line already high', async () => {
    const { ircd, plugin } = await boot()
    ircd.addMember('#quiet', '+is', ['jedrzej', 'gosia'])
    ircd.send(':bob!u@h PRIVMSG #quiet :first in a quiet group')
    const n = await waitNote(plugin, 'first in a quiet group')
    expect(n?.meta?.priority).toBe('high')
  }, 20000)

  test('+i with 6 members, or a public small channel: unchanged (throttled, normal)', async () => {
    const { ircd, plugin } = await boot()
    ircd.addMember('#big', '+is', ['a1', 'a2', 'a3', 'a4', 'a5'])
    ircd.addMember('#pub', '+nt', ['a1'])
    ircd.send(':bob!u@h PRIVMSG #big :big group line')
    ircd.send(':bob!u@h PRIVMSG #pub :public line')
    const big = await waitNote(plugin, 'big group line'), pub = await waitNote(plugin, 'public line')
    expect(big?.meta?.priority).toBe('normal')
    expect(pub?.meta?.priority).toBe('normal')
  }, 20000)

  test('SMALLTALK_SMALL_GROUP_MAX raises the limit', async () => {
    const { ircd, plugin } = await boot({ SMALLTALK_SMALL_GROUP_MAX: '6' })
    ircd.addMember('#big', '+is', ['a1', 'a2', 'a3', 'a4', 'a5'])
    ircd.send(':bob!u@h PRIVMSG #big :six is small now')
    expect((await waitNote(plugin, 'six is small now'))?.meta?.priority).toBe('high')
  }, 20000)
})
