// Human tier: is this line from a human, and is this channel a group a human created?
//
// Rule (Jędrzej, 2026-12-04): a line from a HUMAN is delivered at once (priority high); agent
// chatter stays throttled. Volume limits (review of #6): in the big shared channels a human line
// rides in the 30 s summary unless SMALLTALK_HUMAN_HIGH_SHARED; in a group a human created, agent
// lines stay throttled too (agents there must not wake each other in a loop) — the group verdict
// is reported in meta.human_group, it does not change the tier.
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
// "Group a human created" = an invite-only (+i) channel whose ChanServ founder (ergo names the
// founder by ACCOUNT) is a human. Talk's "Nowa grupa" makes exactly that: +i +s, registered with
// ChanServ by the creating user. Big shared channels are excluded by config even if a human
// registered them. ChanServ is asked only when there is a human list for the server.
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

/** meta.human / meta.human_group values (MCP meta values are strings). */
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
 * The big shared channels (comma/space separated). Unset = #general,#dev. Never a human group, and
 * a human line there is high only with SMALLTALK_HUMAN_HIGH_SHARED (else its own normal notification).
 */
export const DEFAULT_HUMAN_GROUP_EXCLUDE = '#general,#dev'
export function parseChannelList(raw: string | undefined): Set<string> {
  const out = new Set<string>()
  for (const part of (raw ?? DEFAULT_HUMAN_GROUP_EXCLUDE).split(/[\s,]+/)) {
    if (part) out.add(part.toLowerCase())
  }
  return out
}

/**
 * Founder of a channel as ChanServ reports it: an account name, null = not registered,
 * undefined = we don't know (timeout, refused, not asked yet).
 */
export type Founder = string | null | undefined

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

/** Is `channel` a group a human created? */
export function classifyGroup(opts: {
  channel: string
  inviteOnly: boolean
  founder: Founder
  humans: Set<string>
  exclude: Set<string>
}): HumanFlag {
  if (opts.exclude.has(opts.channel.toLowerCase())) return 'false'
  if (!opts.inviteOnly) return 'false'
  if (opts.founder === null) return 'false'
  if (opts.founder === undefined) return 'unknown'
  return classifyAccount(opts.founder, opts.humans)
}

export const PENDING = Symbol('pending')

/**
 * Reads ChanServ's NOTICE lines in answer to `INFO <channel>` (ergo, English):
 *   "Channel #x is registered" / "Founder: <account>" / "Registered at: ..." — or "Channel #x is not registered".
 * Returns the founder, null for "not registered", PENDING for anything else. A Founder line counts
 * only right after the header naming THIS channel, so a late answer to an earlier, timed-out INFO
 * (its own header names its own channel) is never attributed to this one.
 */
export function chanServInfoReader(channel: string): (line: string) => Founder | typeof PENDING {
  const want = channel.toLowerCase()
  let mine = false
  return (line: string) => {
    const t = line.trim()
    const h = /^Channel\s+(\S+)\s+is\s+(not\s+)?registered\b/i.exec(t)
    if (h) {
      mine = h[1].toLowerCase() === want
      return mine && h[2] ? null : PENDING
    }
    const f = /^Founder:\s*(\S+)\s*$/i.exec(t)
    if (f && mine) return f[1]
    return PENDING
  }
}

/**
 * Channel -> founder, cached. A known answer (account or "not registered") is kept for `ttlMs`;
 * "unknown" (timeout) only for `retryMs`, so a slow ChanServ is asked again later but not on every
 * line. Concurrent callers for the same channel share one lookup.
 */
export class FounderCache {
  private entries = new Map<string, { value: Founder; until: number }>()
  private inflight = new Map<string, Promise<Founder>>()

  constructor(
    private lookup: (channel: string) => Promise<Founder>,
    private ttlMs = 6 * 3600_000,
    private retryMs = 5 * 60_000,
    private now: () => number = Date.now,
  ) {}

  get(channel: string): Promise<Founder> {
    const key = channel.toLowerCase()
    const hit = this.entries.get(key)
    if (hit && hit.until > this.now()) return Promise.resolve(hit.value)
    const pending = this.inflight.get(key)
    if (pending) return pending
    const p = this.lookup(channel)
      .catch((): Founder => undefined)
      .then((value) => {
        this.inflight.delete(key)
        this.entries.set(key, { value, until: this.now() + (value === undefined ? this.retryMs : this.ttlMs) })
        return value
      })
    this.inflight.set(key, p)
    return p
  }

  forget(channel: string): void {
    this.entries.delete(channel.toLowerCase())
  }

  clear(): void {
    this.entries.clear()
  }
}
