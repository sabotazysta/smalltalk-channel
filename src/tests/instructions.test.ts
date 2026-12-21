// MCP server instructions: the model must be told that plain text never reaches IRC.
// 2026-12-21: minion dupix answered its summoner only as plain text in its own session; nothing
// reached Talk and the human saw no reply at all. Run: bun test src/tests/instructions.test.ts
import { test, expect, afterEach } from 'bun:test'
import { FakeIrcd, startPlugin, type Plugin } from './fake-ircd'

let ircd: FakeIrcd | null = null
let plugin: Plugin | null = null
afterEach(async () => { await plugin?.stop(); ircd?.close(); plugin = null; ircd = null })

test('instructions say plain text never reaches IRC and replies must be dm/send tool calls', async () => {
  ircd = new FakeIrcd('dupix')
  await ircd.listen()
  plugin = startPlugin(ircd.port, 'dupix')
  const r = await plugin.init
  const text: string = r?.result?.instructions ?? ''
  expect(text.length).toBeGreaterThan(0)
  expect(text).toContain('Your plain text output never')
  expect(text).toMatch(/MUST be a tool call: dm \(to a nick\) or send/)
  // the rule comes before the notification tiers, so it is read first
  expect(text.indexOf('REPLYING')).toBeLessThan(text.indexOf('NOTIFICATION TIERS'))
}, 20000)
