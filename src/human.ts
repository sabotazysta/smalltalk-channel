// Human tier: is this line from a human, and is this channel a group a human created?
//
// Rule (Jędrzej, 2026-12-04): a line from a HUMAN, and every line in a Talk group a human CREATED,
// is delivered at once (priority high); agent chatter in shared channels stays throttled.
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
// registered them.
//
// Kept out of server.ts so it can be unit-tested (server.ts can't be imported from a test).

import { ASCII_IRC_NAME, parseOperatorAccounts, HANZA_IRC_HOST } from './verify'

/**
 * Human accounts used when SMALLTALK_HUMAN_ACCOUNTS is NOT set — and ONLY on the Hanza ergo: a
 * mirror of Talk's ALLOWED_ACCOUNTS (hanza-chat-talk deploy/values.yaml). Priority only, see above.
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

/**
 * One NOTICE line from ChanServ in answer to `INFO #chan` (ergo, English):
 *   "Channel #x is registered" / "Founder: <account>" / "Registered at: ..." / "That channel is not registered".
 * Returns the founder account, null for "not registered", undefined for any other line.
 */
export function parseChanServInfoLine(line: string): Founder {
  const m = /^Founder:\s*(\S+)\s*$/i.exec(line.trim())
  if (m) return m[1]
  if (/not registered/i.test(line)) return null
  return undefined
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
