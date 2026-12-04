// Unit tests for the human tier (../human).
// Run: bun test src/tests/human.test.ts

import { test, expect, describe } from 'bun:test'
import {
  classifyAccount, parseChannelList, DEFAULT_SHARED_CHANNELS, DEFAULT_HUMAN_ACCOUNTS,
  resolveHumanAccounts, parseFlag, summaryContent,
} from '../human'
import { parseOperatorAccounts, resolveOperatorAccounts, HANZA_IRC_HOST, isVerifiedOperator, verificationPrefix } from '../verify'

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
    const none = resolveHumanAccounts(undefined, 'irc.example.org')
    expect(classifyAccount('jedrzej', none)).toBe('unknown')
    expect(classifyAccount('bandit', none)).toBe('unknown')
  })
  test('the built-in Hanza human list holds every Talk login account', () => {
    const def = resolveHumanAccounts(undefined, HANZA_IRC_HOST)
    for (const a of ['jedrzej', 'gosia', 'michal', 'michalf', 'balor', 'kacper', 'daniel']) {
      expect(classifyAccount(a, def)).toBe('true')
    }
  })
  test('the built-in copy is in Talk ALLOWED_ACCOUNTS / env format: same set as the env override, nothing dropped', () => {
    expect(DEFAULT_HUMAN_ACCOUNTS).toMatch(/^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*$/)
    const asEnv = resolveHumanAccounts(DEFAULT_HUMAN_ACCOUNTS, 'irc.example.org')
    expect(asEnv).toEqual(resolveHumanAccounts(undefined, HANZA_IRC_HOST))
    expect(asEnv.size).toBe(DEFAULT_HUMAN_ACCOUNTS.split(',').length)
  })
  test('SMALLTALK_HUMAN_ACCOUNTS overrides on every server; "" = nobody', () => {
    expect(classifyAccount('x', resolveHumanAccounts('x', 'irc.example.org'))).toBe('true')
    expect(classifyAccount('jedrzej', resolveHumanAccounts('', HANZA_IRC_HOST))).toBe('unknown')
  })
})

describe('HUMAN (priority) is not OPERATOR (authority)', () => {
  const humansDef = resolveHumanAccounts(undefined, HANZA_IRC_HOST)
  const opsDef = resolveOperatorAccounts(undefined, HANZA_IRC_HOST)
  test('a human who is not an operator gets human=true and NO [verified-operator]', () => {
    const tags = { account: 'kacper' }
    expect(classifyAccount(tags.account, humansDef)).toBe('true')
    expect(isVerifiedOperator(tags, 'kacper', opsDef)).toBe(false)
    expect(verificationPrefix('unverified', tags, 'kacper', opsDef)).toBe('')
  })
  test('the operator list is unchanged by the human list', () => {
    expect([...opsDef].sort()).toEqual(['balor', 'gosia', 'jedrzej', 'michal', 'michalf'])
    expect(opsDef.has('daniel')).toBe(false)
  })
})

describe('shared channels (SMALLTALK_HUMAN_SHARED_CHANNELS)', () => {
  test('default #general,#dev; configurable; "" = none', () => {
    expect(DEFAULT_SHARED_CHANNELS).toBe('#general,#dev')
    expect(parseChannelList(undefined)).toEqual(new Set(['#general', '#dev']))
    expect(parseChannelList('#a, #B')).toEqual(new Set(['#a', '#b']))
    expect(parseChannelList('').size).toBe(0)
  })
})

describe('parseFlag (SMALLTALK_HUMAN_HIGH_SHARED)', () => {
  test('default off; on only for an explicit yes', () => {
    expect(parseFlag(undefined)).toBe(false)
    expect(parseFlag('')).toBe(false)
    expect(parseFlag('0')).toBe(false)
    expect(parseFlag('false')).toBe(false)
    expect(parseFlag('1')).toBe(true)
    expect(parseFlag(' TRUE ')).toBe(true)
    expect(parseFlag('on')).toBe(true)
  })
})

describe('summaryContent', () => {
  test('no human: as before', () => {
    expect(summaryContent({ channel: '#general', count: 1, lastNick: 'bob', lastText: 'hi' })).toBe('[#general] <bob> hi')
    expect(summaryContent({ channel: '#general', count: 3, lastNick: 'bob', lastText: 'x'.repeat(80) }))
      .toBe(`[3 messages in #general — last: "<bob> ${'x'.repeat(57)}..."] Use fetch_history to read all.`)
  })
  test('a human line in the window is shown instead of the latest agent line', () => {
    const human = { nick: 'jedrzej', text: 'czy ktoś to widzi?' }
    expect(summaryContent({ channel: '#general', count: 3, lastNick: 'bob', lastText: 'agent', human }))
      .toBe('[3 messages in #general — human jedrzej: "czy ktoś to widzi?"] Use fetch_history to read all.')
    expect(summaryContent({ channel: '#general', count: 1, lastNick: 'jedrzej', lastText: 'x', human }))
      .toBe('[HUMAN] [#general] <jedrzej> czy ktoś to widzi?')
  })
})
