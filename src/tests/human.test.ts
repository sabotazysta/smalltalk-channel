// Unit tests for the human tier (../human) and ChanServ founder lookup (../connection-pool).
// Run: bun test src/tests/human.test.ts

import { test, expect, describe } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  classifyAccount, classifyGroup, parseChannelList, parseChanServInfoLine, FounderCache,
  DEFAULT_HUMAN_GROUP_EXCLUDE,
} from '../human'
import { parseOperatorAccounts, resolveOperatorAccounts, HANZA_IRC_HOST } from '../verify'
import { ConnectionPool } from '../connection-pool'

const humans = parseOperatorAccounts('jedrzej,gosia,Michal')

describe('classifyAccount', () => {
  test('a human account is human, whatever the nick', () => {
    expect(classifyAccount('jedrzej', humans)).toBe('true')
    expect(classifyAccount('MICHAL', humans)).toBe('true')
  })
  test('a known account not on the list is not human', () => {
    expect(classifyAccount('bandit', humans)).toBe('false')
    expect(classifyAccount('m-abc123', humans)).toBe('false')
  })
  test('no account tag, ergo "*", or a non-ASCII look-alike = unknown', () => {
    expect(classifyAccount(undefined, humans)).toBe('unknown')
    expect(classifyAccount('', humans)).toBe('unknown')
    expect(classifyAccount('*', humans)).toBe('unknown')
    expect(classifyAccount('jedrzeK', humans)).toBe('unknown')
  })
  test('no human list for this server = unknown for everyone (never "false")', () => {
    const none = resolveOperatorAccounts(undefined, 'irc.example.org')
    expect(classifyAccount('jedrzej', none)).toBe('unknown')
    expect(classifyAccount('bandit', none)).toBe('unknown')
  })
  test('the built-in Hanza list holds every Talk login account', () => {
    const def = resolveOperatorAccounts(undefined, HANZA_IRC_HOST)
    for (const a of ['jedrzej', 'gosia', 'michal', 'michalf', 'balor', 'kacper', 'daniel']) {
      expect(classifyAccount(a, def)).toBe('true')
    }
  })
})

describe('classifyGroup', () => {
  const exclude = parseChannelList(undefined)
  const g = (o: Partial<Parameters<typeof classifyGroup>[0]>) =>
    classifyGroup({ channel: '#grp', inviteOnly: true, founder: 'gosia', humans, exclude, ...o })

  test('+i channel founded by a human is a human group', () => {
    expect(g({})).toBe('true')
  })
  test('founded by an agent, not registered, or not +i: not a human group', () => {
    expect(g({ founder: 'bandit' })).toBe('false')
    expect(g({ founder: null })).toBe('false')
    expect(g({ inviteOnly: false })).toBe('false')
  })
  test('founder unknown (ChanServ silent) = unknown', () => {
    expect(g({ founder: undefined })).toBe('unknown')
  })
  test('#general and #dev are excluded by default, even if a human founded them', () => {
    expect(DEFAULT_HUMAN_GROUP_EXCLUDE).toBe('#general,#dev')
    expect(g({ channel: '#General' })).toBe('false')
    expect(g({ channel: '#dev' })).toBe('false')
  })
  test('the exclude list is configurable; "" excludes nothing', () => {
    expect(parseChannelList('#a, #B')).toEqual(new Set(['#a', '#b']))
    expect(parseChannelList('').size).toBe(0)
    expect(classifyGroup({ channel: '#general', inviteOnly: true, founder: 'jedrzej', humans, exclude: parseChannelList('') })).toBe('true')
  })
})

describe('parseChanServInfoLine', () => {
  test('ergo INFO lines', () => {
    expect(parseChanServInfoLine('Founder: gosia')).toBe('gosia')
    expect(parseChanServInfoLine('That channel is not registered')).toBeNull()
    expect(parseChanServInfoLine('Channel #x is registered')).toBeUndefined()
    expect(parseChanServInfoLine('Registered at: Thu, 04 Dec 2026 10:00:00 UTC')).toBeUndefined()
  })
})

describe('FounderCache', () => {
  test('one lookup for concurrent callers, then cached', async () => {
    let calls = 0
    const c = new FounderCache(async () => { calls++; return 'gosia' })
    const [a, b] = await Promise.all([c.get('#g'), c.get('#G')])
    expect([a, b]).toEqual(['gosia', 'gosia'])
    expect(await c.get('#g')).toBe('gosia')
    expect(calls).toBe(1)
  })
  test('unknown is retried after retryMs, a known answer kept for ttlMs', async () => {
    let t = 0
    let answer: string | null | undefined = undefined
    let calls = 0
    const c = new FounderCache(async () => { calls++; return answer }, 1000, 100, () => t)
    expect(await c.get('#g')).toBeUndefined()
    t = 50; expect(await c.get('#g')).toBeUndefined(); expect(calls).toBe(1)
    answer = null
    t = 150; expect(await c.get('#g')).toBeNull(); expect(calls).toBe(2)
    answer = 'gosia'
    t = 1000; expect(await c.get('#g')).toBeNull(); expect(calls).toBe(2)
    t = 1200; expect(await c.get('#g')).toBe('gosia'); expect(calls).toBe(3)
  })
  test('a throwing lookup is unknown, not a crash', async () => {
    const c = new FounderCache(async () => { throw new Error('boom') })
    expect(await c.get('#g')).toBeUndefined()
  })
  test('forget drops the entry', async () => {
    let calls = 0
    const c = new FounderCache(async () => { calls++; return 'gosia' })
    await c.get('#g'); c.forget('#G'); await c.get('#g')
    expect(calls).toBe(2)
  })
})

// A fake irc-framework client: records what we say; ChanServ answers per `script`.
function fakeConn(script: (chan: string) => string[] | null, delayMs = 5) {
  const client = new EventEmitter() as EventEmitter & { say: (t: string, m: string) => void; said: string[] }
  client.said = []
  client.say = (target: string, msg: string) => {
    client.said.push(`${target} ${msg}`)
    const chan = msg.replace(/^INFO /, '')
    const lines = script(chan)
    if (!lines) return
    lines.forEach((l, i) => setTimeout(() => client.emit('notice', { nick: 'ChanServ', target: 'me', message: l }), delayMs * (i + 1)))
  }
  return { client, config: { host: 'h', port: 6667, nick: 'me' } } as any
}

describe('ConnectionPool.chanServFounder', () => {
  const pool = new ConnectionPool()
  test('reads Founder, "not registered", and times out to undefined', async () => {
    const conn = fakeConn((c) => c === '#grp' ? ['Channel #grp is registered', 'Founder: gosia', 'Registered at: x']
      : c === '#none' ? ['That channel is not registered'] : null)
    expect(await pool.chanServFounder(conn, '#grp')).toBe('gosia')
    expect(await pool.chanServFounder(conn, '#none')).toBeNull()
    expect(await pool.chanServFounder(conn, '#silent', 50)).toBeUndefined()
    expect(conn.client.said).toEqual(['ChanServ INFO #grp', 'ChanServ INFO #none', 'ChanServ INFO #silent'])
    expect(conn.client.listenerCount('notice')).toBe(0)
  })
  test('lookups on one connection run one at a time, so answers are not read crosswise', async () => {
    // ChanServ answers the first query slowly; a second query in flight must not take its Founder line
    const conn = fakeConn((c) => [`Founder: ${c === '#a' ? 'gosia' : 'bandit'}`], 20)
    const [a, b] = await Promise.all([pool.chanServFounder(conn, '#a'), pool.chanServFounder(conn, '#b')])
    expect([a, b]).toEqual(['gosia', 'bandit'])
  })
  test('NOTICEs from anyone but ChanServ are ignored', async () => {
    const conn = fakeConn(() => null)
    const p = pool.chanServFounder(conn, '#x', 100)
    setTimeout(() => conn.client.emit('notice', { nick: 'mallory', message: 'Founder: jedrzej' }), 5)
    expect(await p).toBeUndefined()
  })
})
