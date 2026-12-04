// Human tier: is this line from a human?
//
// Rule (Jędrzej, 2026-12-04): a line from a HUMAN is delivered at once (priority high); agent
// chatter stays throttled. Volume limit (review of #6): in the big shared channels (#general, #dev)
// a human line rides in the regular 30 s summary, shown in preference to agent lines, unless
// SMALLTALK_HUMAN_HIGH_SHARED. A "group a human created" needs no rule of its own: it is not a
// shared channel, so the human's lines there are high and agent lines throttled like anywhere.
//
// "Human" is decided from data the server attests, never from the nick:
//   - the `account` server tag (account-tag cap; ergo sets it after SASL, a client cannot) and
//   - the human account list = Talk's ALLOWED_ACCOUNTS (the only accounts that may log in to
//     talk.hanza.dev).
// HUMAN is about PRIORITY only. It is NOT the operator list (verify.ts, HANZA_OPERATOR_ACCOUNTS,
// the [verified-operator] label = authority in agents' eyes): a human need not be an operator, and
// nothing here adds or reads that label.
// On the Hanza ergo account self-registration is off, so every account is provisioned: a known
// account that is not on the human list is an agent or a minion ("false"). No account tag, or no
// list for this server, means we cannot tell ("unknown") — never guessed from the nick.
//
// Kept out of server.ts so it can be unit-tested (server.ts can't be imported from a test).

import { ASCII_IRC_NAME, parseOperatorAccounts, HANZA_IRC_HOST } from './verify'

/**
 * Human accounts used when SMALLTALK_HUMAN_ACCOUNTS is NOT set — and ONLY on the Hanza ergo.
 * A COPY of Talk's login list: repo hanza-chat-talk, file deploy/values.yaml, key env.ALLOWED_ACCOUNTS
 * (same comma format, so the line can be pasted as is). Copied 2026-12-04 from hanza-chat-talk main;
 * when Talk's list changes, update this line or set SMALLTALK_HUMAN_ACCOUNTS. Priority only, see above.
 */
export const DEFAULT_HUMAN_ACCOUNTS = 'jedrzej,gosia,Michal,michalf,balor,kacper,daniel'

/** Human list for one connection: env set (even "") -> that value; unset -> the default on the Hanza ergo only. */
export function resolveHumanAccounts(env: string | undefined, host: string): Set<string> {
  if (env !== undefined) return parseOperatorAccounts(env)
  return parseOperatorAccounts(host === HANZA_IRC_HOST ? DEFAULT_HUMAN_ACCOUNTS : '')
}

/** SMALLTALK_HUMAN_HIGH_SHARED: "true"/"1"/"yes"/"on" = a human line in a shared channel is high too. Default off. */
export function parseFlag(raw: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((raw ?? '').trim())
}

/** meta.human values (MCP meta values are strings). */
export type HumanFlag = 'true' | 'false' | 'unknown'

/** Lowercased account key, or null when it is not a plain ASCII IRC name (or is ergo's "*"). */
function accountKey(account: string | undefined): string | null {
  if (!account || account === '*' || !ASCII_IRC_NAME.test(account)) return null
  return account.toLowerCase()
}

/**
 * Human or not, from the server `account` tag only. `humans` = the human account list for this
 * connection (lowercased); empty = no list for this server = "unknown" for everyone.
 */
export function classifyAccount(account: string | undefined, humans: Set<string>): HumanFlag {
  const key = accountKey(account)
  if (key === null || humans.size === 0) return 'unknown'
  return humans.has(key) ? 'true' : 'false'
}

/**
 * The big shared channels (SMALLTALK_HUMAN_SHARED_CHANNELS, comma/space separated). Unset =
 * #general,#dev. A human line there rides in the summary unless SMALLTALK_HUMAN_HIGH_SHARED.
 */
export const DEFAULT_SHARED_CHANNELS = '#general,#dev'
export function parseChannelList(raw: string | undefined): Set<string> {
  const out = new Set<string>()
  for (const part of (raw ?? DEFAULT_SHARED_CHANNELS).split(/[\s,]+/)) {
    if (part) out.add(part.toLowerCase())
  }
  return out
}

/**
 * Content of a channel's 30 s summary. A human's line in the window is shown in preference to the
 * latest agent line (a human line lands here only in a shared channel with SMALLTALK_HUMAN_HIGH_SHARED
 * off), so the agent sees it at the cost of the one summary it gets anyway.
 */
export function summaryContent(o: {
  channel: string
  count: number
  lastNick: string
  lastText: string
  human?: { nick: string; text: string }
}): string {
  const cut = (t: string, n: number) => (t.length > n ? t.slice(0, n - 3) + '...' : t)
  if (o.human) {
    return o.count === 1
      ? `[HUMAN] [${o.channel}] <${o.human.nick}> ${o.human.text}`
      : `[${o.count} messages in ${o.channel} — human ${o.human.nick}: "${cut(o.human.text, 400)}"] Use fetch_history to read all.`
  }
  return o.count === 1
    ? `[${o.channel}] <${o.lastNick}> ${o.lastText}`
    : `[${o.count} messages in ${o.channel} — last: "<${o.lastNick}> ${cut(o.lastText, 60)}"] Use fetch_history to read all.`
}
