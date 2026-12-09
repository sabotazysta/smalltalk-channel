// Unit tests for the IRCv3 `+typing` delivery-receipt logic in ../typing.
// Run: bun test src/tests/typing.test.ts

import { test, expect, describe } from 'bun:test'
import {
  TypingTracker, isServiceNick, defaultShouldAck, channelTypingTrigger, applyChannelModes, isMention,
  SMALL_GROUP_MAX_MEMBERS, isSmallGroup, parseSmallGroupMax, type TypingClient,
} from '../typing'

function fakeClient(caps: string[] = ['message-tags']) {
  const sent: Array<[string, Record<string, string>]> = []
  const client: TypingClient = {
    network: { cap: { isEnabled: (c: string) => caps.includes(c) } },
    tagmsg: (target, tags) => { sent.push([target, tags]) },
  }
  return { client, sent }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('TypingTracker', () => {
  test('DM in -> active sent to the sender', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    t.onDmReceived(client, 'pony', 'jedrzej')
    expect(sent).toEqual([['jedrzej', { '+typing': 'active' }]])
    t.onReplySent(client, 'jedrzej') // clear timer
  })

  test('reply via dm tool -> done, and no paused afterwards', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 20 })
    t.onDmReceived(client, 'pony', 'Jedrzej')
    t.onReplySent(client, 'jedrzej')
    await sleep(40)
    expect(sent).toEqual([
      ['Jedrzej', { '+typing': 'active' }],
      ['jedrzej', { '+typing': 'done' }],
    ])
  })

  test('reply to a nick that never DMed us -> nothing', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    t.onReplySent(client, 'bandit')
    t.onReplySent(client, '#general')
    expect(sent).toEqual([])
  })

  test('timeout -> paused once, entry deleted; a late reply sends nothing', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 20 })
    t.onDmReceived(client, 'pony', 'jedrzej')
    await sleep(60)
    expect(sent).toEqual([
      ['jedrzej', { '+typing': 'active' }],
      ['jedrzej', { '+typing': 'paused' }],
    ])
    expect(t.pendingCount()).toBe(0)
    t.onReplySent(client, 'jedrzej')
    expect(sent.length).toBe(2)
  })

  test('rate limit: burst of DMs -> one active, timer still resets', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 40 })
    t.onDmReceived(client, 'pony', 'jedrzej')
    t.onDmReceived(client, 'pony', 'jedrzej')
    t.onDmReceived(client, 'pony', 'jedrzej')
    expect(sent.map(s => s[1]['+typing'])).toEqual(['active'])
    await sleep(25)
    t.onDmReceived(client, 'pony', 'jedrzej') // <2 s: skipped, but resets the 40 ms timer
    await sleep(25)
    expect(sent.map(s => s[1]['+typing'])).toEqual(['active'])
    await sleep(30)
    expect(sent.map(s => s[1]['+typing'])).toEqual(['active', 'paused'])
  })

  test('rate limit: active again once the interval has passed', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, activeMinIntervalMs: 20 })
    t.onDmReceived(client, 'pony', 'jedrzej')
    await sleep(30)
    t.onDmReceived(client, 'pony', 'jedrzej')
    expect(sent.map(s => s[1]['+typing'])).toEqual(['active', 'active'])
    t.onReplySent(client, 'jedrzej')
  })

  test('rate limit is per nick', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    t.onDmReceived(client, 'pony', 'jedrzej')
    t.onDmReceived(client, 'pony', 'bandit')
    expect(sent.map(s => s[0])).toEqual(['jedrzej', 'bandit'])
    t.onReplySent(client, 'jedrzej')
    t.onReplySent(client, 'bandit')
  })

  test('shouldAck override is the first check and replaces the defaults', () => {
    const { client, sent } = fakeClient()
    const asked: string[] = []
    const t = new TypingTracker({
      enabled: true,
      shouldAck: (nick) => { asked.push(nick); return nick === 'NickServ' },
    })
    t.onDmReceived(client, 'pony', 'jedrzej')  // rejected by the override
    t.onDmReceived(client, 'pony', 'NickServ') // allowed by the override
    expect(asked).toEqual(['jedrzej', 'NickServ'])
    expect(sent).toEqual([['NickServ', { '+typing': 'active' }]])
    t.onReplySent(client, 'NickServ')
  })

  test('throwing shouldAck -> nothing, no throw', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, shouldAck: () => { throw new Error('boom') } })
    expect(() => t.onDmReceived(client, 'pony', 'jedrzej')).not.toThrow()
    expect(sent).toEqual([])
  })

  test('a new DM resets the paused timer', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 40, activeMinIntervalMs: 10 })
    t.onDmReceived(client, 'pony', 'jedrzej')
    await sleep(25)
    t.onDmReceived(client, 'pony', 'jedrzej')
    await sleep(25)
    expect(sent.map(s => s[1]['+typing'])).toEqual(['active', 'active'])
    await sleep(30)
    expect(sent.map(s => s[1]['+typing'])).toEqual(['active', 'active', 'paused'])
  })

  test('channel message -> nothing (send to a channel without prior DM)', () => {
    // server.ts only calls onDmReceived on the DM branch; a channel reply via `send`
    // finds no pending entry and sends nothing.
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    t.onReplySent(client, '#general')
    expect(sent).toEqual([])
  })

  test('flag off -> nothing', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: false })
    t.onDmReceived(client, 'pony', 'jedrzej')
    t.onReplySent(client, 'jedrzej')
    expect(sent).toEqual([])
  })

  test('no message-tags cap -> nothing', async () => {
    const { client, sent } = fakeClient([])
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 10 })
    t.onDmReceived(client, 'pony', 'jedrzej')
    await sleep(30)
    t.onReplySent(client, 'jedrzej')
    expect(sent).toEqual([])
  })

  test('self and services -> nothing', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    t.onDmReceived(client, 'pony', 'Pony')
    t.onDmReceived(client, 'pony', 'NickServ')
    t.onDmReceived(client, 'pony', 'irc.hanza.local')
    expect(sent).toEqual([])
  })

  test('tagmsg throwing never propagates', () => {
    const client: TypingClient = {
      network: { cap: { isEnabled: () => true } },
      tagmsg: () => { throw new Error('socket gone') },
    }
    const t = new TypingTracker({ enabled: true })
    expect(() => t.onDmReceived(client, 'pony', 'jedrzej')).not.toThrow()
    expect(() => t.onReplySent(client, 'jedrzej')).not.toThrow()
  })
})

describe('isServiceNick', () => {
  test('services, server names and empty nick', () => {
    expect(isServiceNick('NickServ')).toBe(true)
    expect(isServiceNick('histserv')).toBe(true)
    expect(isServiceNick('irc.example.com')).toBe(true)
    expect(isServiceNick('')).toBe(true)
    expect(isServiceNick('bandit')).toBe(false)
  })
})

describe('defaultShouldAck', () => {
  test('rejects self (case-insensitive), services, server names; accepts people', () => {
    expect(defaultShouldAck('Pony', 'pony')).toBe(false)
    expect(defaultShouldAck('NickServ', 'pony')).toBe(false)
    expect(defaultShouldAck('irc.hanza.local', 'pony')).toBe(false)
    expect(defaultShouldAck('jedrzej', 'pony')).toBe(true)
  })
})

// Channel typing: server.ts calls onChannelAddressed only when channelTypingTrigger says the
// message is addressed to us; these tests drive both halves the way server.ts does.
describe('channel typing', () => {
  // What server.ts does for one live channel message.
  function deliver(t: TypingTracker, client: TypingClient, o: {
    channel: string, nick: string, mention?: boolean, inviteOnly?: Set<string>, members?: number,
  }) {
    if (channelTypingTrigger({
      channel: o.channel, mention: !!o.mention, inviteOnly: o.inviteOnly ?? new Set(), memberCount: o.members,
    })) {
      t.onChannelAddressed(client, 'pony', o.nick, o.channel)
    }
  }

  test('mention -> active to the channel', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    deliver(t, client, { channel: '#general', nick: 'jedrzej', mention: true })
    expect(sent).toEqual([['#general', { '+typing': 'active' }]])
    t.onReplySent(client, '#general')
  })

  test('#urgent without a mention -> nothing (fleet-wide storm); with a mention -> active', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    deliver(t, client, { channel: '#urgent', nick: 'jedrzej', members: 30 })
    expect(sent).toEqual([])
    deliver(t, client, { channel: '#urgent', nick: 'jedrzej', mention: true, members: 30 })
    expect(sent).toEqual([['#urgent', { '+typing': 'active' }]])
    t.onReplySent(client, '#urgent')
  })

  test('small invite-only group (<= 4 members), no mention -> active', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    const inviteOnly = new Set<string>()
    applyChannelModes(inviteOnly, '#Team-Pony', [{ mode: '+n' }, { mode: '+i' }], true)
    deliver(t, client, { channel: '#team-pony', nick: 'jedrzej', inviteOnly, members: SMALL_GROUP_MAX_MEMBERS })
    expect(sent).toEqual([['#team-pony', { '+typing': 'active' }]])
    t.onReplySent(client, '#team-pony')
  })

  test('invite-only group too big, or member count unknown, no mention -> nothing', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    const inviteOnly = new Set(['#ops'])
    deliver(t, client, { channel: '#ops', nick: 'jedrzej', inviteOnly, members: SMALL_GROUP_MAX_MEMBERS + 1 })
    deliver(t, client, { channel: '#ops', nick: 'jedrzej', inviteOnly })              // no NAMES yet
    deliver(t, client, { channel: '#general', nick: 'jedrzej', members: 2 })        // small but open
    expect(sent).toEqual([])
    deliver(t, client, { channel: '#ops', nick: 'jedrzej', inviteOnly, members: 12, mention: true })
    expect(sent).toEqual([['#ops', { '+typing': 'active' }]])
    t.onReplySent(client, '#ops')
  })

  test('unaddressed message in an open channel -> nothing, and send stays silent', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 10 })
    deliver(t, client, { channel: '#general', nick: 'jedrzej' })
    await sleep(30)
    t.onReplySent(client, '#general')
    expect(sent).toEqual([])
    expect(t.pendingCount()).toBe(0)
  })

  test('send to that channel -> done, and no paused afterwards', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 20 })
    deliver(t, client, { channel: '#general', nick: 'jedrzej', mention: true })
    t.onReplySent(client, '#General')
    await sleep(40)
    expect(sent).toEqual([
      ['#general', { '+typing': 'active' }],
      ['#General', { '+typing': 'done' }],
    ])
  })

  test('no send within pausedAfterMs -> paused once, then nothing (no refresh)', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 20 })
    deliver(t, client, { channel: '#general', nick: 'jedrzej', mention: true })
    await sleep(60)
    expect(sent).toEqual([
      ['#general', { '+typing': 'active' }],
      ['#general', { '+typing': 'paused' }],
    ])
    expect(t.pendingCount()).toBe(0)
    t.onReplySent(client, '#general')
    expect(sent.length).toBe(2)
  })

  test('default paused delay is 60 s', () => {
    const { client } = fakeClient()
    const delays: number[] = []
    const orig = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void, ms?: number) => { delays.push(ms ?? 0); return orig(fn, 0) }) as typeof setTimeout
    try {
      new TypingTracker({ enabled: true }).onChannelAddressed(client, 'pony', 'jedrzej', '#general')
    } finally {
      globalThis.setTimeout = orig
    }
    expect(delays).toEqual([60_000])
  })

  test('channels are independent: done in one, paused in the other', async () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true, pausedAfterMs: 20 })
    deliver(t, client, { channel: '#a', nick: 'jedrzej', mention: true })
    deliver(t, client, { channel: '#b', nick: 'jedrzej', mention: true })
    t.onReplySent(client, '#a')
    await sleep(50)
    expect(sent).toEqual([
      ['#a', { '+typing': 'active' }],
      ['#b', { '+typing': 'active' }],
      ['#a', { '+typing': 'done' }],
      ['#b', { '+typing': 'paused' }],
    ])
  })

  test('DM unchanged alongside a channel: DM and channel keys never mix', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    t.onDmReceived(client, 'pony', 'jedrzej')
    deliver(t, client, { channel: '#general', nick: 'jedrzej', mention: true })
    t.onReplySent(client, '#general')
    t.onReplySent(client, 'jedrzej')
    expect(sent).toEqual([
      ['jedrzej', { '+typing': 'active' }],
      ['#general', { '+typing': 'active' }],
      ['#general', { '+typing': 'done' }],
      ['jedrzej', { '+typing': 'done' }],
    ])
  })

  test('mention from self or a service -> nothing', () => {
    const { client, sent } = fakeClient()
    const t = new TypingTracker({ enabled: true })
    deliver(t, client, { channel: '#general', nick: 'Pony', mention: true })
    deliver(t, client, { channel: '#general', nick: 'ChanServ', mention: true })
    expect(sent).toEqual([])
  })
})

describe('applyChannelModes', () => {
  test('full list sets/clears +i; changes toggle it; case-insensitive', () => {
    const s = new Set<string>()
    applyChannelModes(s, '#G', [{ mode: '+i' }, { mode: '+t' }], true)
    expect(s.has('#g')).toBe(true)
    applyChannelModes(s, '#g', [{ mode: '+o' }], false)   // unrelated change keeps +i
    expect(s.has('#g')).toBe(true)
    applyChannelModes(s, '#g', [{ mode: '-i' }], false)
    expect(s.has('#g')).toBe(false)
    applyChannelModes(s, '#g', [{ mode: '+i' }], false)
    applyChannelModes(s, '#g', [{ mode: '+nt' }], true)   // full list without +i clears it
    expect(s.has('#g')).toBe(false)
  })
})

describe('isMention', () => {
  test('accepts punctuation around the nick', () => {
    for (const text of ['bandit: hi', 'hi bandit.', '(bandit) look', 'ping @bandit', 'bandit, ok?', 'BANDIT!', 'bandit']) {
      expect(isMention(text, 'bandit')).toBe(true)
    }
  })
  test('rejects the nick glued to other nick characters', () => {
    for (const text of ['bandits rule', 'xbandit', 'bandit_bot here', 'bandit-2 said', '[bandit]x', 'no mention']) {
      expect(isMention(text, 'bandit')).toBe(false)
    }
  })
  test('nick with regex/special chars, and the CURRENT nick is what counts', () => {
    expect(isMention('hey bob[m]: there', 'bob[m]')).toBe(true)
    expect(isMention('hey bobxm: there', 'bob[m]')).toBe(false)
    // after a nick change server.ts passes the new nick: old one no longer matches
    expect(isMention('bandit: hi', 'bandit_')).toBe(false)
    expect(isMention('bandit_: hi', 'bandit_')).toBe(true)
    expect(isMention('anything', '')).toBe(false)
  })
})

describe('small private group', () => {
  test('default is 5 members (us included), env overrides, junk falls back', () => {
    expect(parseSmallGroupMax(undefined)).toBe(5)
    expect(parseSmallGroupMax('8')).toBe(8)
    expect(parseSmallGroupMax('x')).toBe(5)
    expect(parseSmallGroupMax('1')).toBe(5)
  })
  test('+i and a known count <= max; unknown count or public = not small', () => {
    const inviteOnly = new Set(['#grp'])
    expect(isSmallGroup('#GRP', inviteOnly, 5, 5)).toBe(true)
    expect(isSmallGroup('#grp', inviteOnly, 6, 5)).toBe(false)
    expect(isSmallGroup('#grp', inviteOnly, undefined, 5)).toBe(false)
    expect(isSmallGroup('#pub', inviteOnly, 2, 5)).toBe(false)
  })
})
