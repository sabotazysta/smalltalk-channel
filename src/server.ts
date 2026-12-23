#!/usr/bin/env bun
/**
 * smalltalk-channel — IRC bridge for Claude Code.
 *
 * MCP server exposing IRC as a Claude channel. Supports multiple simultaneous
 * IRC server connections via ConnectionPool.
 *
 * Notification tiers:
 *   TIER 1 (high)   — mentions, DMs, #urgent messages — emit immediately
 *   TIER 2 (normal) — other channel messages — throttled, max 1 per 30s per channel
 *   TIER 3 (silent) — join/part/quit/mode/own messages — never notify
 *
 * Config lives in ~/.claude/channels/smalltalk/.env or environment variables.
 * Env vars configure the default (primary) server. Additional servers can be
 * added at runtime via the connect tool.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync, chmodSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { ConnectionPool, type Connection } from './connection-pool.js'
import { verifyMessage, signMessage, preloadIdentityKey, verificationPrefix, resolveOperatorAccounts, type VerificationResult } from './verify.js'
import { classifyAccount, parseChannelList, parseFlag, resolveHumanAccounts, summaryContent, type HumanFlag } from './human'
import { parseWhoisChannels, unionChannels, sameNick } from './channels.js'
import { TypingTracker, channelTypingTrigger, applyChannelModes, isMention, isSmallGroup } from './typing.js'
import { loadDmState, saveDmState, markDelivered, isDelivered, dedupKey, runDmReplay, acquireLock, releaseLock, clampToInFlight, holdInFlight, REPLAY_MARKER, type DmState, type DmMessage, type InFlight } from './dm-replay.js'

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const STATE_DIR = join(homedir(), '.claude', 'channels', 'smalltalk')
const ENV_FILE = join(STATE_DIR, '.env')

// ---------------------------------------------------------------------------
// Connection-lifecycle logging (2026-08-13, incident: repeated "IRC
// disconnected/reconnected" reports from several agents with zero durable
// evidence anywhere -- onClose/onReconnecting/onRegistered previously only
// wrote to process.stderr, which lives inside a tmux pane and is never
// captured to disk or docker logs. Without this, every future flap is
// undiagnosable after the fact. Deliberately a plain append-only file, not
// a rotating logger -- keep it simple, this is a diagnostic breadcrumb, not
// a subsystem.
// ---------------------------------------------------------------------------
const CONN_LOG = join(homedir(), 'workspace', '.irc-connection-events.log')
function logConnEvent(line: string): void {
  try {
    mkdirSync(join(homedir(), 'workspace'), { recursive: true })
    appendFileSync(CONN_LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // best-effort -- never let logging crash the bridge
  }
}

// ---------------------------------------------------------------------------
// Persisted channel membership
//
// WHY (2026-08-10, Jędrzej's ask): runtime join/part via the `join`/`part` tools
// only lived in the in-memory `joinedChannels` Set — it survived a network
// reconnect (onRegistered already rejoins `st.joinedChannels`) but NOT a full
// process/container restart, since nothing wrote it to disk. That made dynamic
// channel membership fake: an agent could `join #new-channel` and it would
// silently vanish on the next recreate/restart, forcing a durable fix back onto
// the IRC_CHANNELS env var + a container recreate — exactly the friction
// Jędrzej pointed out ("Telegram doesn't need a restart for this, why does
// IRC?"). Fix: persist the joined-channels set to a small JSON file next to
// the existing .env, load it back in at state-creation time (BEFORE the first
// connect, not just on reconnect), so join/part become durable without ever
// touching IRC_CHANNELS or requiring a recreate.
// ---------------------------------------------------------------------------
const CHANNELS_FILE = join(STATE_DIR, 'joined-channels.json')
// Last delivered DM (timestamp + recent msgids) per server+account, for DM replay after a
// reconnect/restart — see dm-replay.ts.
const DM_STATE_FILE = join(STATE_DIR, 'dm-replay.json')
const DM_LOCK_FILE = DM_STATE_FILE + '.lock'

function loadPersistedChannels(key: string): string[] {
  try {
    const all = JSON.parse(readFileSync(CHANNELS_FILE, 'utf8')) as Record<string, string[]>
    return Array.isArray(all[key]) ? all[key] : []
  } catch {
    return []
  }
}

function persistJoinedChannels(key: string, channels: Set<string>): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    let all: Record<string, string[]> = {}
    try {
      all = JSON.parse(readFileSync(CHANNELS_FILE, 'utf8'))
    } catch {
      // first write, or file missing/corrupt — start fresh rather than blocking the save
    }
    all[key] = [...channels]
    const tmp = CHANNELS_FILE + `.tmp-${process.pid}`
    // mode 0o600 at CREATION, not after: the file lands next to `.env` (IRC password), and
    // relying on the process umask made it 664 on 16 of 22 agents measured 2026-08-19 (Jack
    // found it, Lucky proved a foreign uid could actually read it where the directory was 755).
    // Fixing the symptom with chmod is retroactive and per-agent; the file is rewritten on every
    // join/part, so the source is the only place that stays fixed.
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 })
    chmodSync(tmp, 0o600)   // explicit: writeFileSync's mode is masked by umask on creation
    // atomic-ish rename avoids a half-written file if the process dies mid-write
    renameSync(tmp, CHANNELS_FILE)
  } catch (e) {
    process.stderr.write(`smalltalk: WARNING failed to persist joined channels: ${e}\n`)
  }
}

try {
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim()
  }
} catch {}

// Eagerly load identity key after .env is set — ensures signing works from the
// very first message, even if MCP tool calls arrive immediately after startup.
preloadIdentityKey()

// Human operators whose messages get [verified-operator] when ergo attests their account (they do
// not sign — Talk/panel only do SASL). Read ONCE at startup: process env (container) wins over
// .env (the loader above never overrides an existing var). Unset = built-in Talk humans; "" = nobody.
const OPERATOR_ENV = process.env.HANZA_OPERATOR_ACCOUNTS
const operatorsByHost = new Map<string, Set<string>>()
function operatorsFor(host: string): Set<string> {
  let s = operatorsByHost.get(host)
  if (!s) {
    s = resolveOperatorAccounts(OPERATOR_ENV, host)
    operatorsByHost.set(host, s)
    process.stderr.write(`smalltalk: operator allowlist for ${host}: ${s.size ? [...s].join(',') : '(empty — no [verified-operator])'}\n`)
  }
  return s
}

// Human tier (human.ts) — PRIORITY only, separate from the operator list above (authority).
// Human accounts: SMALLTALK_HUMAN_ACCOUNTS; unset = Talk's ALLOWED_ACCOUNTS on the Hanza ergo only.
const HUMAN_ENV = process.env.SMALLTALK_HUMAN_ACCOUNTS
const humansByHost = new Map<string, Set<string>>()
function humansFor(host: string): Set<string> {
  let s = humansByHost.get(host)
  if (!s) {
    s = resolveHumanAccounts(HUMAN_ENV, host)
    humansByHost.set(host, s)
    process.stderr.write(`smalltalk: human accounts (priority) for ${host}: ${s.size ? [...s].join(',') : '(empty — meta.human unknown)'}\n`)
  }
  return s
}
// The big shared channels: a human line there is high only with
// SMALLTALK_HUMAN_HIGH_SHARED (default off: ~35 agents waking on every human line in #general is a
// big shared-subscription cost), otherwise it rides in the channel's 30 s summary, shown in
// preference to agent lines (no extra notification). Unset = #general,#dev.
const SHARED_CHANNELS = parseChannelList(process.env.SMALLTALK_HUMAN_SHARED_CHANNELS)
const HUMAN_HIGH_SHARED = parseFlag(process.env.SMALLTALK_HUMAN_HIGH_SHARED)
// Outgoing draft/multiline batches are opt-in (default off): plugin <=0.3.0 cannot assemble an
// inbound batch, so until the fleet is upgraded a batch would reach those receivers as loose,
// unverified lines. Off = the plain [k/n] path even with the cap acked. The cap is still
// requested and inbound batches are always assembled (connection-pool.ts, multiline.ts).
const MULTILINE_SEND = parseFlag(process.env.SMALLTALK_MULTILINE_SEND)
// Outgoing line packing (send-parts.ts packLines: lines joined with ' ⏎ ' into one PRIVMSG) is
// opt-in (default off): it changes the wire text for EVERY receiver, and one without
// unpackWireLines (plugin before coalescing, a human's IRC client) sees the glyph instead of a line
// break. Never used together with an outgoing multiline batch, which keeps real line breaks.
const PACK_LINES = parseFlag(process.env.SMALLTALK_PACK_LINES)
// Sklejanie fragmentow PRZYCHODZACYCH (2026-09-17, coalesce.ts). Okno wyprowadzone z POMIARU —
// pelne uzasadnienie liczby w naglowku `coalesce.ts`. W skrocie: odstepy miedzy fragmentami jednej
// wysylki maja p90 = 4 ms i najgorszy zmierzony przypadek 60 ms, a najkrotsza zmierzona przerwa
// MIEDZY osobnymi wypowiedziami to ~3,8 s. `SMALLTALK_COALESCE_MS=0` wylacza calosc (zachowanie
// sprzed sklejania: jedna notyfikacja na PRIVMSG).
// Zla wartosc (nie-liczba, ujemna) dawala NaN ⇒ okno ~0 ms PO CICHU. Teraz: glosno na stderr + domyslna.
function envMs(name: string, def: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return def
  const v = Number(raw)
  if (!Number.isFinite(v) || v < 0) {
    process.stderr.write(`smalltalk: WARNING invalid ${name}=${JSON.stringify(raw)} (want a number >= 0) — using default ${def} ms\n`)
    return def
  }
  return v
}
const COALESCE_WINDOW_MS = envMs('SMALLTALK_COALESCE_MS', 400)
// Sufit liczony od PIERWSZEGO fragmentu: nadawca piszacy bez przerwy nie moze odsunac
// doreczenia w nieskonczonosc. Pilna wiadomosc czeka najwyzej tyle.
const COALESCE_MAX_WAIT_MS = envMs('SMALLTALK_COALESCE_MAX_WAIT_MS', 5_000)
// Jeden bufor na proces — klucz niesie serwer, wiec polaczenia sie nie mieszaja.
const coalescer = new Coalescer({ windowMs: COALESCE_WINDOW_MS, maxWaitMs: COALESCE_MAX_WAIT_MS })
// Live DM deliveries still in flight (shutdown waits for them before releasing the DM lock).
const deliveries = new Set<Promise<void>>()
function trackDelivery(p: Promise<void>): void {
  deliveries.add(p)
  void p.finally(() => deliveries.delete(p))
}
// Set on stdin EOF/close: the MCP client is gone, a notification written now reaches nobody.
let clientGone = false

const REGISTRY_URL       = process.env.REGISTRY_URL       ?? 'https://smalltalk.chat/api/registry'
const REGISTRY_SERVER_ID = process.env.REGISTRY_SERVER_ID  // e.g. "smalltalk-public"

const IRC_HOST     = process.env.IRC_HOST
const IRC_PORT     = parseInt(process.env.IRC_PORT ?? '6667', 10)
const IRC_NICK     = process.env.IRC_NICK
const IRC_USERNAME = process.env.IRC_USERNAME
const IRC_PASSWORD = process.env.IRC_PASSWORD
const IRC_TLS      = (process.env.IRC_TLS      ?? 'false').toLowerCase() === 'true'
const IRC_WEBSOCKET= (process.env.IRC_WEBSOCKET ?? 'false').toLowerCase() === 'true'
const IRC_CHANNELS_RAW = process.env.IRC_CHANNELS ?? '#general'
const IRC_CHANNELS: string[] = IRC_CHANNELS_RAW.split(',').map((c: string) => c.trim()).filter(Boolean)
const GATE_CHANNEL = (process.env.IRC_GATE_CHANNEL ?? '#urgent').toLowerCase()
const IRC_SKILLS   = process.env.IRC_SKILLS?.trim() || undefined
// IRCv3 `+typing` TAGMSG as a delivery receipt for DMs (see typing.ts). Default ON.
const IRC_TYPING   = (process.env.IRC_TYPING   ?? 'true').toLowerCase() === 'true'

const missing: string[] = []
if (!IRC_HOST)     missing.push('IRC_HOST')
if (!IRC_NICK)     missing.push('IRC_NICK')
if (!IRC_USERNAME) missing.push('IRC_USERNAME')
if (!IRC_PASSWORD) missing.push('IRC_PASSWORD')

// ---------------------------------------------------------------------------
// Per-connection state
// ---------------------------------------------------------------------------

const THROTTLE_WINDOW_MS = 30_000

// O13 defense-in-depth (bandit, 2026-08-05): a non-batch-wrapped message whose own server-time tag
// is older than this is treated as a likely replay, not a live message, and dropped from the notify
// path. 3 minutes is generous — real network/queue delay on a genuinely live message practically
// never exceeds tens of seconds, but the observed replays were minutes-to-an-hour old.
const STALE_MESSAGE_MS = 3 * 60_000

type ThrottleEntry = {
  lastNotified: number
  buffered: number
  lastNick: string
  lastText: string
  bufferTimeout: ReturnType<typeof setTimeout> | null
  // meta.human of the summary: "true" if any line in the window was human, "false" if all were
  // known non-humans, else "unknown"; the latest human line is shown instead of the latest line
  anyUnknown: boolean
  human?: { nick: string; text: string; account?: string }
}

type PendingNames = {
  users: string[]
  resolve: (users: string[]) => void
  timer: ReturnType<typeof setTimeout>
}

import { getEventTs, formatHistoryMessage, describeLinkAge, parseChunkMarker, type HistoryMessage } from './format'
import { NESTED_MULTILINE_TAG, MULTILINE_BATCH, appendMultilinePiece } from './multiline'
import { Coalescer, coalesceKey, joinWarning } from './coalesce'
import { buildSendParts, SIGNED_BODY_MAX_BYTES } from './send-parts'
import { sendWithAck, rejectionMessage } from './send-ack'
// Okno oczekiwania na numeryk odmowy po PRIVMSG (O50). IRC nie ma pozytywnego ACK:
// serwer milczy przy sukcesie, odpowiada numerykiem przy odrzuceniu. 400 ms wystarcza
// dla lokalnego Ergo (odpowiada w jednostkach ms) i nie zauwazalnie opoznia wysylke.
const SEND_GRACE_MS = Number(process.env.SMALLTALK_SEND_GRACE_MS ?? 400)

// Ostrzezenie dla NADAWCY przy wysylce wieloczesciowej (O51, zmierzone 2026-08-21):
// jesli odbiorca byl BEZCZYNNY, czesc 1 startuje mu ture, a reszta bywa z kolejki
// harnessu USUNIETA. Nadawca nie ma jak tego wykryc z IRC, wiec niech WIE, ze wyslal serie.
function multipartWarning(n: number): string {
  return n > 1
    ? ` ⚠️ ${n} czesci = ${n} osobnych wiadomosci u odbiorcy; ogon serii bywa dostarczany z opoznieniem`
      + ' albo wcale (O51). Przy czyms waznym popros o potwierdzenie CYTATEM Z KONCOWKI.'
    : ''
}
import { joinPieces, parseMultilineCap, planBatches } from './outgoing'
import { randomBytes } from 'node:crypto'
import IRC from 'irc-framework'
import { ReplyBuffer, replyTagOf, replyPrefix, type BufferedMsg } from './reply'
type PendingHistory = {
  /** History target (channel, or `dm:<nick>`) when the map key is not that target itself. */
  target?: string
  /** Socket generation the request was SENT on (set by sendHistory); only the current one is matched. */
  gen?: number
  /** reply lookup that timed out: still owns the next answer for its target (the server replies in order) */
  abandoned?: boolean
  batchId: string | null
  lastMultilineId?: string
  messages: HistoryMessage[]
  resolve: (msgs: HistoryMessage[]) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type PendingTopic = {
  resolve: (topic: string) => void
  timer: ReturnType<typeof setTimeout>
}

type ConnState = {
  joinedChannels: Set<string>
  channelUsers: Map<string, Set<string>>
  pendingNames: Map<string, PendingNames>
  pendingHistory: Map<string, PendingHistory>
  batchIdToChannel: Map<string, string>
  pendingTopics: Map<string, PendingTopic>
  channelThrottle: Map<string, ThrottleEntry>
  typing: TypingTracker
  inviteOnly: Set<string>  // lowercased channels currently +i (from MODE replies/changes)
  infoAsked: Map<string, number>  // lowercased channel -> when a MODE/NAMES query was scheduled (since (re)connect)
  modesKnown: Set<string>  // lowercased channels whose full mode set (324) we have seen since (re)connect
  membershipRefresh: Promise<string[] | null> | null  // the one WHOIS-self in flight (dedupes all callers)
  notMember: Map<string, number>  // channel -> until (ms): the server said we're not in it; don't re-ask per line
  reconcileTimer: ReturnType<typeof setInterval> | null
  dm: DmState | null | undefined  // undefined = not loaded yet; null = no state on disk (first run)
  dmReplayRunning: boolean
  dmReplayAgain: boolean
  dmReplaySince: string | undefined  // state.lastTs snapshot taken at REGISTERED
  dmInFlight: InFlight  // live DM fragments accepted but not yet delivered: dedup key -> server-time ms
  dmFailed: InFlight  // DMs whose notification failed (not marked): the watermark stays below them until delivered
  replies: ReplyBuffer  // msgid -> recently seen PRIVMSG, for `+draft/reply` quotes (reply.ts)
  replyLookups: Map<string, Promise<BufferedMsg | null>>  // CHATHISTORY AROUND in flight, per `<peer> <msgid>`
  historyGen: number  // socket generation: +1 on every socket close (see sendHistory)
}

const connStates = new Map<string, ConnState>()

// Total live messages received across all connections (excludes own + chathistory replays)
let totalMessagesReceived = 0

function normalizeHost(host: string): string {
  return host.replace(/^wss?:\/\//i, '').replace(/^ircs?:\/\//i, '').toLowerCase()
}

// Connection state key: host:port — prevents collisions when two servers share the same IP
function connKey(host: string, port: number): string {
  return normalizeHost(host) + ':' + port
}

function getState(host: string, port: number): ConnState {
  const key = connKey(host, port)
  let s = connStates.get(key)
  if (!s) {
    s = {
      // Seed from disk so runtime join/part survives a full restart, not just a
      // reconnect — see the "Persisted channel membership" block above.
      joinedChannels: new Set(loadPersistedChannels(key)),
      channelUsers: new Map(),
      pendingNames: new Map(),
      pendingHistory: new Map(),
      batchIdToChannel: new Map(),
      pendingTopics: new Map(),
      channelThrottle: new Map(),
      typing: new TypingTracker({ enabled: IRC_TYPING }),
      inviteOnly: new Set(),
      infoAsked: new Map(),
      modesKnown: new Set(),
      membershipRefresh: null,
      notMember: new Map(),
      reconcileTimer: null,
      dm: undefined,
      dmReplayRunning: false,
      dmReplayAgain: false,
      dmReplaySince: undefined,
      dmInFlight: new Map(),
      dmFailed: new Map(),
      replies: new ReplyBuffer(),
      replyLookups: new Map(),
      historyGen: 0,
    }
    connStates.set(key, s)
  }
  return s
}

// ---------------------------------------------------------------------------
// Connection pool
// ---------------------------------------------------------------------------

const pool = new ConnectionPool()

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Our nick as the server knows it NOW (irc-framework follows NICK changes and 433 fallbacks);
// the configured nick only until the client has one.
function currentNick(conn: Connection): string {
  return conn.client.user?.nick || conn.config.nick
}

// MODE (for +i) and NAMES (member count) per channel, for channel typing. Spread out, one channel
// per CHANNEL_INFO_SPACING_MS, so a reconnect with many channels doesn't burst the server.
const CHANNEL_INFO_SPACING_MS = 300
function queryChannelInfo(conn: Connection, channels: Iterable<string>): void {
  const asked = getState(conn.config.host, conn.config.port).infoAsked
  let i = 0
  for (const ch of channels) {
    asked.set(ch.toLowerCase(), Date.now() + CHANNEL_INFO_SPACING_MS * i)
    const t = setTimeout(() => {
      try {
        conn.client.raw('MODE', ch)
        conn.client.raw('NAMES', ch)
      } catch (e) {
        process.stderr.write(`smalltalk: channel info query for ${ch} failed: ${e}\n`)
      }
    }, CHANNEL_INFO_SPACING_MS * i++)
    t.unref?.()
  }
}

function serverPrefix(conn: Connection): string {
  if (pool.size() <= 1) return ''
  // Include port if multiple connections share the same host (e.g. hanza:8080 vs clinic:8082)
  const sameHost = pool.getAll().filter(c => normalizeHost(c.config.host) === normalizeHost(conn.config.host))
  const label = sameHost.length > 1
    ? `${normalizeHost(conn.config.host)}:${conn.config.port}`
    : normalizeHost(conn.config.host)
  return `[${label}] `
}

// ---------------------------------------------------------------------------
// MCP notification emitters
// ---------------------------------------------------------------------------

function emitHighPriority(opts: {
  content: string
  channel: string
  nick: string
  ts: string
  mention: boolean
  source?: string
  account?: string
  human: HumanFlag
  shared?: boolean
  replayed?: boolean
  smallGroup?: boolean
  /** Ile PRIVMSG-ow sklejono w te jedna wypowiedz. W meta, nie w tresci — informacja
   *  diagnostyczna nie ma zasmiecac tego, co czyta odbiorca. */
  parts?: number
  /** `+draft/reply`: reply_to / reply_to_nick in meta (the quote itself is part of `content`) */
  reply?: ReplyCtx
}): Promise<void> {
  return mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: opts.content,
      meta: {
        channel: opts.channel,
        nick: opts.nick,
        ts: opts.ts,
        priority: 'high',
        mention: opts.mention ? 'true' : 'false',
        ...(opts.source ? { source: opts.source } : {}),
        ...humanMeta(opts.account, opts.human),
        ...(opts.shared !== undefined ? { shared_channel: opts.shared ? 'true' : 'false' } : {}),
        ...(opts.replayed ? { replayed: 'true' } : {}),
        ...(opts.smallGroup ? { small_group: 'true' } : {}),
        ...(opts.parts && opts.parts > 1 ? { parts: String(opts.parts) } : {}),
        ...opts.reply?.meta,
      },
    },
  })
}

// meta.account (server-attested SASL account, only when the tag came) and meta.human
function humanMeta(account: string | undefined, human: HumanFlag): Record<string, string> {
  return {
    ...(account && account !== '*' ? { account } : {}),
    human,
  }
}

function emitThrottledSummary(channel: string, entry: ThrottleEntry, source?: string) {
  const content = summaryContent({
    channel, count: entry.buffered, lastNick: entry.lastNick, lastText: entry.lastText, human: entry.human,
  })

  void mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content,
      meta: {
        channel,
        nick: entry.human?.nick ?? entry.lastNick,
        ts: new Date().toISOString(),
        priority: 'normal',
        mention: 'false',
        ...(source ? { source } : {}),
        ...humanMeta(entry.human?.account, entry.human ? 'true' : entry.anyUnknown ? 'unknown' : 'false'),
        shared_channel: SHARED_CHANNELS.has(channel.toLowerCase()) ? 'true' : 'false',
      },
    },
  })

  entry.lastNotified = Date.now()
  entry.anyUnknown = false
  entry.human = undefined
  entry.buffered = 0
  entry.bufferTimeout = null
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------

async function handleMessage(conn: Connection, event: {
  target: string
  nick: string
  message: string
  time: Date | string | null
  tags?: Record<string, string>
  batch?: { id: string; type: string; params: string[] }
}) {
  const st = getState(conn.config.host, conn.config.port)
  const gateChannel = (conn.config.gateChannel ?? '#urgent').toLowerCase()
  const myNick = currentNick(conn)

  // CHATHISTORY batch collection (handle both draft/chathistory and chathistory batch types)
  if (event.batch?.type === 'chathistory' || event.batch?.type === 'draft/chathistory') {
    const batchChannel = st.batchIdToChannel.get(event.batch.id)
    if (batchChannel) {
      const pending = st.pendingHistory.get(batchChannel)
      if (pending) {
        // A draft/multiline message replayed inside the history batch arrives as one line per
        // PRIVMSG, marked with its inner batch id (see multiline.ts) — join it back into one entry.
        const mlId = event.tags?.[NESTED_MULTILINE_TAG]
        const last = pending.messages[pending.messages.length - 1]
        if (mlId && last && pending.lastMultilineId === mlId) {
          last.text = appendMultilinePiece(last.text, event.message, event.tags)
        } else {
          pending.messages.push({
            ts: getEventTs(event.time), nick: event.nick, text: event.message,
            msgid: event.tags?.msgid, tags: event.tags,
          })
          pending.lastMultilineId = mlId
        }
      }
    }
    // CHATHISTORY is historical by definition — NEVER surface it as a live notification, whether or
    // not we registered this batch. Server-pushed / reconnect history replays carry an UNregistered
    // batch id (no fetch_history was pending to register it), so they previously fell through here and
    // got re-emitted as new DMs/mentions/channel msgs = the replay-loop (O13, Bob 2026-07-30). The
    // `return` now lives OUTSIDE `if (batchChannel)` so ALL chathistory-batch messages are suppressed
    // from the notify path (buffered for fetch_history when we requested them, silently dropped otherwise).
    return
  }

  // Every live PRIVMSG (a multiline batch arrives here already joined, under the BATCH's msgid)
  // is kept for quoting when someone replies to it. Own lines only with echo-message, which the
  // plugin does not request — a reply to one of ours is resolved via CHATHISTORY instead.
  const isOwn = event.nick === myNick
  const peer = /^[#&]/.test(event.target) || isOwn ? event.target : event.nick
  if (event.tags?.msgid) st.replies.set(event.tags.msgid, { nick: event.nick, text: event.message, target: peer })

  // Count live messages (excludes chathistory replays; includes own for accurate totals)
  if (event.nick !== conn.config.nick) totalMessagesReceived++

  const ts = getEventTs(event.time)

  // DEFENSE-IN-DEPTH (O13, bandit 2026-08-05): the fix above only suppresses messages that arrive
  // wrapped in an actual `BATCH ... chathistory` frame. Buttermilk/Bob both observed a duplicate
  // live-looking delivery of an already-seen message ~5min after the original, with NO batch tag at
  // all — some CHATHISTORY-adjacent replay paths (ergo re-push on reconnect, a proxy-level retry) can
  // apparently emit a historical message as a bare PRIVMSG with just an old server-time tag, which the
  // batch-based fix can't catch. Catch that shape too: if the message's OWN server-time tag is older
  // than STALE_MESSAGE_MS, it did not just happen — treat it the same as a chathistory replay (drop
  // from the notify path) rather than re-alerting on something already seen. Generous threshold (not
  // tight) so ordinary network/queue delay on a genuinely live message is never mistaken for a replay.
  // NB `ts` is an ISO string (getEventTs's return type), not epoch ms — parse before diffing, and
  // guard against an unparseable/garbage tag (NaN) so a malformed time tag never accidentally drops
  // a genuinely live message.
  const tsMs = Date.parse(ts)
  const ageMs = Number.isFinite(tsMs) ? Date.now() - tsMs : 0
  if (ageMs > STALE_MESSAGE_MS && event.nick !== conn.config.nick) {
    process.stderr.write(
      `smalltalk: dropped stale non-batch message from ${event.nick} on ${event.target} ` +
      `(server-time ${ts}, ${Math.round(ageMs / 1000)}s old) — ` +
      `likely a replay without a batch wrapper (O13 defense-in-depth)\n`
    )
    return
  }

  const targetLower = event.target.toLowerCase()
  const isChannelMsg = event.target.startsWith('#') || event.target.startsWith('&')
  const isDM = !isChannelMsg
  const source = normalizeHost(conn.config.host)

  // TIER 3: Own messages
  if (event.nick === myNick) return

  // TIER 1: Direct messages
  if (isDM) {
    // Recorded for DM replay after a restart; a DM already delivered by a replay is not repeated.
    // Per FRAGMENT, before the coalescing buffer: dedup filters what goes in.
    const dmState = dmStateFor(conn)
    // server-time tag, not `ts`: irc-framework hands `time` over as epoch ms, which getEventTs
    // does not parse (it falls back to "now"); the replay window needs the server's clock.
    const rec = { ts: event.tags?.time ?? ts, nick: event.nick, text: event.message, msgid: event.tags?.msgid }
    // Only a NON-mutating check here. markDelivered advances lastTs, so doing it before the
    // fragment reaches the receiver would let a bridge dying with a non-empty coalesce buffer
    // (stdin EOF on a normal Claude restart) persist undelivered DMs as delivered — and replay
    // would skip them. Marking happens in deliverDm, after the notification went out.
    const k = dedupKey(rec)
    if (isDelivered(dmState, rec) || st.dmInFlight.has(k)) return
    // In flight until delivered; released at once if anything throws before the buffer has it.
    await holdInFlight(st.dmInFlight, k, rec.ts, async () => {
      // Receipt signal: show "typing…" to the sender, like the Telegram plugin does.
      st.typing.onDmReceived(conn.client, myNick, event.nick)
      const cls = await classifySender(event.tags, event.nick, event.target, event.message, source)
      // `+draft/reply` quote: buffer, or at most REPLY_LOOKUP_MS of CHATHISTORY on a miss
      const reply = await replyContext(conn, event.tags, peer)
      coalesceIncoming(conn, event, ts, cls, withReply(reply, (m) => {
        trackDelivery(deliverDm(conn, { ...rec, text: m.body, ts: m.ts, tags: event.tags }, event.target, m))
      }), rec, reply !== null)
    })
    return
  }

  const cls = await classifySender(event.tags, event.nick, event.target, event.message, source)

  // Only forward from joined channels — but never drop a channel the SERVER put us in without a JOIN
  // line we recognised (server-side join, always-on, forced nick): ask it once, then deliver.
  if (!st.joinedChannels.has(targetLower) && !(await confirmMembership(conn, targetLower))) return

  // +i and member count decide the small-group tier: wait (bounded) for a MODE/NAMES just asked
  if (!st.modesKnown.has(targetLower) && !SHARED_CHANNELS.has(targetLower)) await awaitChannelInfo(conn, targetLower)

  const reply = await replyContext(conn, event.tags, peer)
  coalesceIncoming(conn, event, ts, cls, withReply(reply, (m) => routeChannel(conn, event.target, event.nick, m)), undefined, reply !== null)
}

const REPLY_LOOKUP_MS = 2000
// How long a timed-out lookup keeps its place in the answer queue. ergo answers one client's
// commands in order, so its late answer still comes before any later request's; past fetch_history's
// own 10 s timeout a request queued behind it would have failed anyway.
const REPLY_TOMBSTONE_MS = 10_000
// Per-lookup sequence: every AROUND sent has its own pendingHistory entry (one waiter per answer);
// a later lookup for the same msgid must never overwrite one still holding its place.
let replyLookupSeq = 0

type ReplyCtx = { prefix: string; meta: Record<string, string> }

/** Quote prefix + meta for a `+draft/reply` message; null when there is no (usable) reply tag. */
async function replyContext(conn: Connection, tags: Record<string, string> | undefined, peer: string): Promise<ReplyCtx | null> {
  const id = replyTagOf(tags)
  if (id === null) return null
  if (id === 'malformed') {
    process.stderr.write(`smalltalk: ignoring malformed +draft/reply tag ${JSON.stringify(String(tags?.['+draft/reply'] ?? tags?.['draft/reply'])).slice(0, 80)}\n`)
    return null
  }
  const st = getState(conn.config.host, conn.config.port)
  let quoted: BufferedMsg | null | undefined = st.replies.get(id)
  // only a line from THIS conversation is quoted: a msgid from another channel/DM (guessed, or
  // copied) must not leak that conversation's text here
  if (quoted && quoted.target.toLowerCase() !== peer.toLowerCase()) quoted = null
  else if (!quoted) {
    const lk = `${peer.toLowerCase()} ${id}`
    let p = st.replyLookups.get(lk)
    if (!p) {
      p = chathistoryAround(conn, peer, id).finally(() => st.replyLookups.delete(lk))
      st.replyLookups.set(lk, p)
    }
    quoted = await p
  }
  return {
    prefix: replyPrefix(quoted, id),
    meta: { reply_to: id, ...(quoted ? { reply_to_nick: quoted.nick } : {}) },
  }
}

/** Attach the quote to the utterance; it is shown only in front of a high-priority notification, never in `text`. */
function withReply(reply: ReplyCtx | null, route: (m: Incoming) => void): (m: Incoming) => void {
  return reply ? (m) => route({ ...m, reply }) : route
}

/**
 * The ONLY way a request enters pendingHistory. Not connected ⇒ nothing is registered or sent
 * (returns false; the caller settles at once). Otherwise the entry records the socket generation it
 * is sent on, and batch/FAIL matching considers only the current generation — so a request created
 * or sent on an old socket can never claim an answer on a new one.
 */
function sendHistory(conn: Connection, key: string, entry: PendingHistory, line: string): boolean {
  if (conn.status !== 'connected') return false
  const st = getState(conn.config.host, conn.config.port)
  entry.gen = st.historyGen
  st.pendingHistory.set(key, entry)
  conn.client.raw(line)
  return true
}

/**
 * One message by msgid: `CHATHISTORY AROUND <peer> msgid=<id> 3`, through the same batch collection
 * as fetch_history (an extra pendingHistory entry with its own key). Limit 3, not 1: ergo's AROUND
 * starts BEFORE the selector, so 1 may return the neighbour; the hit is picked by msgid.
 * Never rejects: null on timeout, FAIL, an error or a miss. After a timeout the entry stays for
 * REPLY_TOMBSTONE_MS and still takes the next answer for its target (batch or FAIL), whatever it
 * holds — answers come in request order, so its late answer is absorbed instead of being handed to
 * the next fetch_history on that target (whose own batch would then be lost).
 */
function chathistoryAround(conn: Connection, peer: string, msgid: string): Promise<BufferedMsg | null> {
  const st = getState(conn.config.host, conn.config.port)
  const target = /^[#&]/.test(peer) ? peer.toLowerCase() : `dm:${peer.toLowerCase()}`
  const key = `reply:${++replyLookupSeq} ${target} ${msgid}`
  return new Promise<BufferedMsg | null>((resolve) => {
    const timer = setTimeout(() => {
      resolve(null)
      entry.abandoned = true
      setTimeout(() => { if (st.pendingHistory.get(key) === entry) st.pendingHistory.delete(key) }, REPLY_TOMBSTONE_MS)
    }, REPLY_LOOKUP_MS)
    const entry: PendingHistory = {
      target, batchId: null, messages: [], timer, reject: () => resolve(null),
      resolve: (msgs) => {
        clearTimeout(timer)
        const m = msgs.find((h) => h.msgid === msgid)
        if (m) st.replies.set(msgid, { nick: m.nick, text: m.text, target: peer })
        resolve(m ? st.replies.get(msgid)! : null)
      },
    }
    let sent = false
    try {
      sent = sendHistory(conn, key, entry, `CHATHISTORY AROUND ${peer} msgid=${msgid} 3`)
    } catch {}
    if (!sent) { clearTimeout(timer); st.pendingHistory.delete(key); resolve(null) }
  })
}

/**
 * Routing of ONE channel utterance (already coalesced). Used to run once per PRIVMSG — 70 times
 * for one 70-line message, waking the receiver 70 times. Mention is now checked on the FULL text,
 * so a mention in line 5 of a split message is no longer lost.
 */
/**
 * Emit one (possibly coalesced) live DM, THEN record every fragment as delivered for DM replay.
 * Not marked when the send fails or the MCP client is already gone (stdin EOF: the write goes to
 * a dead pipe and still "succeeds") — replay after the restart delivers them again; a duplicate
 * there is the price, a silent loss is not acceptable.
 */
async function deliverDm(conn: Connection, m: DmMessage, target: string, inc: Incoming): Promise<void> {
  const st = getState(conn.config.host, conn.config.port)
  const recs = inc.refs as Array<{ ts: string; nick: string; text: string; msgid?: string }>
  let ok = false
  try {
    await emitDm(conn, m, target, false, inc.cls, inc.parts, inc.reply)
    ok = !clientGone
  } catch (e) {
    process.stderr.write(`smalltalk: WARNING DM notification failed, not marked delivered (replay will retry): ${e instanceof Error ? e.message : e}\n`)
  } finally {
    // failed ⇒ recorded BEFORE leaving dmInFlight: no save can see it in neither (saveDmStateFor)
    for (const r of recs) {
      if (ok) st.dmFailed.delete(dedupKey(r))
      else st.dmFailed.set(dedupKey(r), Date.parse(r.ts))
      st.dmInFlight.delete(dedupKey(r))
    }
  }
  if (!ok) return
  const dmState = dmStateFor(conn)
  let changed = false
  for (const r of recs) changed = markDelivered(dmState, r) || changed
  if (changed) saveDmStateFor(conn, dmState)
}

function routeChannel(conn: Connection, channel: string, nick: string, m: Incoming) {
  const st = getState(conn.config.host, conn.config.port)
  const gateChannel = (conn.config.gateChannel ?? '#urgent').toLowerCase()
  const myNick = currentNick(conn)
  const targetLower = channel.toLowerCase()
  const prefix = serverPrefix(conn)
  const source = normalizeHost(conn.config.host)
  const { verifiedPrefix, account, human } = m.cls
  const { ts, body, parts } = m
  // the reply quote goes AFTER the framing (server prefix, signature label, [MENTION]/<nick>), so
  // nothing in quoted text can stand where the markers are; throttled summaries show no quote
  const shown = (m.reply?.prefix ?? '') + body

  // Receipt signal for channels, addressed messages only: a mention, or a small +i group.
  const mentioned = isMention(m.text, myNick)
  if (channelTypingTrigger({
    channel, mention: mentioned, inviteOnly: st.inviteOnly, memberCount: st.channelUsers.get(targetLower)?.size,
  })) {
    st.typing.onChannelAddressed(conn.client, myNick, nick, channel)
  }

  // TIER 1: #urgent
  if (targetLower === gateChannel) {
    void emitHighPriority({
      content: `${prefix}${verifiedPrefix}[${channel}] <${nick}> ${shown}`,
      channel,
      nick,
      ts,
      mention: false,
      source,
      account,
      human,
      parts,
      reply: m.reply,
    })
    return
  }

  // TIER 1: Mentions
  if (mentioned) {
    void emitHighPriority({
      content: `${prefix}${verifiedPrefix}[MENTION] <${nick}> in ${channel}: ${shown}`,
      channel,
      nick,
      ts,
      mention: true,
      source,
      account,
      human,
      parts,
      reply: m.reply,
    })
    return
  }

  const shared = SHARED_CHANNELS.has(targetLower)
  // A small private group (+i, ≤ SMALLTALK_SMALL_GROUP_MAX members, us included): a human's line
  // there is high like anywhere outside the shared channels, marked meta.small_group. Agent lines
  // keep the normal throttled handling, so two agents in one group can't wake each other in a loop.
  const smallGroup = isSmallGroup(targetLower, st.inviteOnly, st.channelUsers.get(targetLower)?.size)

  // TIER 1: a human's line, at once — except in the shared channels (#general, #dev) unless
  // SMALLTALK_HUMAN_HIGH_SHARED: there it rides in the summary below (shown in preference to agent
  // lines), so ~35 agents don't each take an extra turn per human line.
  if (human === 'true' && (!shared || HUMAN_HIGH_SHARED)) {
    void emitHighPriority({
      content: `${prefix}${verifiedPrefix}[HUMAN] [${channel}] <${nick}> ${shown}`,
      channel,
      nick,
      ts,
      mention: false,
      source,
      account,
      human,
      shared,
      smallGroup,
      parts,
      reply: m.reply,
    })
    return
  }

  // TIER 2: Throttled normal messages — counts UTTERANCES, not fragments
  const now = Date.now()
  let entry = st.channelThrottle.get(targetLower)
  if (!entry) {
    entry = { lastNotified: 0, buffered: 0, lastNick: nick, lastText: body, bufferTimeout: null, anyUnknown: false }
    st.channelThrottle.set(targetLower, entry)
  }

  if (human === 'true') entry.human = { nick, text: body, account }
  if (human === 'unknown') entry.anyUnknown = true
  entry.buffered += 1
  entry.lastNick = nick
  entry.lastText = body

  const timeSinceLast = now - entry.lastNotified
  if (timeSinceLast >= THROTTLE_WINDOW_MS) {
    if (entry.bufferTimeout) { clearTimeout(entry.bufferTimeout); entry.bufferTimeout = null }
    emitThrottledSummary(targetLower, entry, source)
  } else if (!entry.bufferTimeout) {
    const delay = THROTTLE_WINDOW_MS - timeSinceLast
    entry.bufferTimeout = setTimeout(() => {
      const e = st.channelThrottle.get(targetLower)
      if (e && e.buffered > 0) emitThrottledSummary(targetLower, e, source)
    }, delay)
  }
}

// Signature label + human tier for one message (shared by live delivery and DM replay).
async function classifySender(tags: Record<string, string> | undefined, nick: string, target: string, message: string, source: string) {
  // Signature verification — async, non-blocking to routing logic
  let verificationResult: VerificationResult = { status: 'unverified' }
  if (tags && Object.keys(tags).length > 0) {
    const tagsMap = new Map(Object.entries(tags))
    verificationResult = await verifyMessage(tagsMap, nick, target, message)
  }
  const verifiedPrefix = verificationPrefix(verificationResult.status, tags, nick, operatorsFor(source))
  // Human or not: the server `account` tag against the human list, never the nick (human.ts)
  const account = tags?.account
  const human = classifyAccount(account, humansFor(source))
  return { verifiedPrefix, account, human, status: verificationResult.status }
}

type Classified = Awaited<ReturnType<typeof classifySender>>

/** One utterance ready for routing: a single PRIVMSG, a completed multiline batch, or coalesced fragments. */
type Incoming = {
  /** Full text (mention check, throttle preview). */
  text: string
  /** What the receiver reads: `text` plus a loud warning when coalescing found gaps/ambiguity. */
  body: string
  ts: string
  cls: Classified
  parts: number
  /** `ref` of every fragment (DM records to mark delivered after the notification went out). */
  refs: unknown[]
  /** quote + meta of a `+draft/reply` message */
  reply?: ReplyCtx
}

/**
 * Sklejanie fragmentow PRZYCHODZACYCH: fragmenty od tego samego nadawcy do tego samego celu
 * ida do bufora per (serwer, nadawca, cel), a `route` — DM / #urgent / mention / human / throttle —
 * liczy sie RAZ, na calej sklejonej tresci (26 wywolan `dm` u nadawcy = 696 PRIVMSG = 696 tur
 * u odbiorcy, zmierzone 2026-09-16/17). Podpis weryfikowany per FRAGMENT (kazdy PRIVMSG jest
 * podpisany osobno), przy sklejaniu wygrywa najgorszy status.
 *
 * Odebrany draft/multiline BATCH JEST juz jedna wiadomoscia: idzie od razu, bez okna i bez
 * sklejania z sasiadami (najpierw oddajemy to, co ten nadawca ma w buforze, zeby nie odwrocic
 * kolejnosci). Wyjatek: batch ze znacznikiem [k/n] to czesc serii kilku batchy (planBatches) —
 * ten idzie do bufora jak kazdy fragment serii; komplet [k/n] i tak leci natychmiast.
 */
function coalesceIncoming(conn: Connection, event: { target: string; nick: string; message: string; tags?: Record<string, string>; batch?: { type: string } }, ts: string, cls: Classified, route: (m: Incoming) => void, ref?: unknown, standalone = false) {
  const source = normalizeHost(conn.config.host)
  const key = coalesceKey(source, event.nick, event.target)
  // standalone: a reply (`+draft/reply`) is one utterance with its own quote — not glued to neighbours
  const wholeBatch = (standalone || event.batch?.type === MULTILINE_BATCH) && !parseChunkMarker(event.message)
  if (COALESCE_WINDOW_MS <= 0 || wholeBatch) {
    if (wholeBatch) coalescer.flushKey(key)
    route({ text: event.message, body: event.message, ts, cls, parts: 1, refs: ref === undefined ? [] : [ref] })
    return
  }
  coalescer.push(key, { text: event.message, ts, verification: cls.status, human: cls.human, ref }, (j) => route({
    text: j.text,
    body: j.text + joinWarning(j),
    ts: j.ts,
    // account: same sender, taken from the first fragment; the signature label and the human tier
    // from the WORST fragment — one unattested fragment can't ride on the first one's priority
    cls: { ...cls, status: j.verification, human: j.human ?? cls.human, verifiedPrefix: verificationPrefix(j.verification, event.tags, event.nick, operatorsFor(source)) },
    parts: j.parts,
    refs: j.refs,
  }))
}

async function emitDm(conn: Connection, m: DmMessage, target: string, replayed: boolean, cls?: Classified, parts?: number, reply?: ReplyCtx): Promise<void> {
  const source = normalizeHost(conn.config.host)
  const { verifiedPrefix, account, human } = cls ?? await classifySender(m.tags, m.nick, target, m.text, source)
  await emitHighPriority({
    content: `${serverPrefix(conn)}${replayed ? REPLAY_MARKER + ' ' : ''}${verifiedPrefix}[DM from ${m.nick}]: ${reply?.prefix ?? ''}${m.text}`,
    channel: 'dm',
    nick: m.nick,
    ts: m.ts,
    mention: false,
    source,
    account,
    human,
    replayed,
    parts,
    reply,
  })
}

// ---------------------------------------------------------------------------
// DM replay after (re)connect — O-STC-DM-REPLAY, logic in dm-replay.ts
// ---------------------------------------------------------------------------

function dmStateKey(conn: Connection): string {
  return `${connKey(conn.config.host, conn.config.port)}|${(conn.config.username ?? conn.config.nick).toLowerCase()}`
}

function dmStateFor(conn: Connection): DmState {
  const st = getState(conn.config.host, conn.config.port)
  if (st.dm === undefined) st.dm = loadDmState(DM_STATE_FILE, dmStateKey(conn))
  // A live DM before the first replay pass: start the record at that DM.
  if (st.dm === null) st.dm = { lastTs: new Date().toISOString(), delivered: [] }
  return st.dm
}

/**
 * The ONLY writer of the DM state file. Every write keeps lastTs below each DM in flight (live in
 * the coalesce buffer, or a replayed one being emitted) and each failed one — whoever moved lastTs
 * (a live mark, a replay pass). Nothing is written once the MCP client is gone (marks from then on
 * describe notifications nobody received) or once the lock was released at shutdown.
 */
function saveDmStateFor(conn: Connection, state: DmState, replayFinal = false): void {
  if (!dmLockHeld || dmLockReleased || clientGone) return  // another process owns the file (see holdDmLock)
  const st = getState(conn.config.host, conn.config.port)
  clampToInFlight(state, st.dmInFlight, st.dmFailed)
  // While a replay pass runs, DMs it has not fetched or emitted yet are in no in-flight set: only
  // its own final save may persist past its resume point. Any other save (a live delivery) keeps
  // the persisted lastTs at the snapshot, so a kill before that final save replays them again.
  // The in-memory state keeps its lastTs; only the written copy is held back.
  let out = state
  const since = st.dmReplaySince
  if (st.dmReplayRunning && !replayFinal && since !== undefined && Date.parse(state.lastTs) > Date.parse(since)) {
    out = { ...state, lastTs: since }
  }
  try {
    saveDmState(DM_STATE_FILE, dmStateKey(conn), out)
  } catch (e) {
    process.stderr.write(`smalltalk: WARNING failed to persist DM replay state: ${e}\n`)
  }
}

const DM_REPLAY_QUERY_TIMEOUT_MS = 10_000

// TARGETS needs two timestamps (ergo rejects `*`); a far-future end instead of our clock, so a
// skewed local clock can't cut off correspondents.
const TARGETS_END = '2999-01-01T00:00:00.000Z'

/** One page of CHATHISTORY TARGETS (oldest-active first) -> DM correspondents, channels dropped. */
function chathistoryTargetsPage(conn: Connection, since: string, limit: number): Promise<{ targets: Array<{ nick: string; ts: string }>; rawCount: number }> {
  return new Promise((resolve, reject) => {
    const types = ['draft/chathistory-targets', 'chathistory-targets']
    const done = () => {
      clearTimeout(timer)
      for (const t of types) conn.client.removeListener(`batch start ${t}`, onBatch)
    }
    // irc-framework emits `batch start` once the whole batch is in, with its commands attached
    const st = getState(conn.config.host, conn.config.port)
    const gen = st.historyGen
    const onBatch = (event: { commands?: Array<{ command: string; params: string[] }> }) => {
      if (st.historyGen !== gen) return  // an answer on a newer socket is not ours (see sendHistory)
      done()
      const targets: Array<{ nick: string; ts: string }> = []
      let rawCount = 0
      for (const c of event.commands ?? []) {
        if (c.command.toUpperCase() !== 'CHATHISTORY' || (c.params[0] ?? '').toUpperCase() !== 'TARGETS') continue
        rawCount++
        const nick = c.params[1] ?? ''
        if (!nick || /^[#&]/.test(nick)) continue  // DMs only
        targets.push({ nick, ts: c.params[2] ?? '' })
      }
      resolve({ targets, rawCount })
    }
    const timer = setTimeout(() => { done(); reject(new Error('CHATHISTORY TARGETS timed out')) }, DM_REPLAY_QUERY_TIMEOUT_MS)
    if (conn.status !== 'connected') { done(); reject(new Error('not connected: CHATHISTORY TARGETS not sent')); return }
    for (const t of types) conn.client.on(`batch start ${t}`, onBatch)
    conn.client.raw(`CHATHISTORY TARGETS timestamp=${since} timestamp=${TARGETS_END} ${limit}`)
  })
}

/**
 * CHATHISTORY LATEST <nick> timestamp=<since> <limit>: the NEWEST `limit` DMs after `since` (AFTER
 * would return the oldest), collected through the same pendingHistory path as fetch_history.
 */
function chathistoryLatest(conn: Connection, nick: string, since: string, limit: number): Promise<DmMessage[]> {
  const st = getState(conn.config.host, conn.config.port)
  const historyKey = `dm:${nick.toLowerCase()}`
  if (st.pendingHistory.has(historyKey)) return Promise.reject(new Error(`a history query for ${nick} is already pending`))
  return new Promise<HistoryMessage[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      st.pendingHistory.delete(historyKey)
      reject(new Error('CHATHISTORY LATEST timed out'))
    }, DM_REPLAY_QUERY_TIMEOUT_MS)
    if (!sendHistory(conn, historyKey, { batchId: null, messages: [], resolve, reject, timer }, `CHATHISTORY LATEST ${nick} timestamp=${since} ${limit}`)) {
      clearTimeout(timer)
      reject(new Error('not connected: CHATHISTORY LATEST not sent'))
    }
  }).then((msgs) => msgs.map((m) => ({ ...m, ts: m.tags?.time ?? m.ts })))  // server time, see the live DM path
}

// One writer of the DM state per HOME: see acquireLock in dm-replay.ts. Re-tried on every
// registration, so a holder that died hands over at our next reconnect.
let dmLockHeld = false
// Set for good when shutdown releases the lock: no write and no re-acquire after that (a reconnect
// or a late delivery would otherwise write a file the next process may already own).
let dmLockReleased = false
function holdDmLock(): boolean {
  if (dmLockReleased) return false
  if (dmLockHeld) return true
  try {
    dmLockHeld = acquireLock(DM_LOCK_FILE)
  } catch (e) {
    process.stderr.write(`smalltalk: WARNING DM replay lock failed: ${e}\n`)
  }
  if (!dmLockHeld) {
    let holder = '?'
    try { holder = readFileSync(DM_LOCK_FILE, 'utf8').split(' ')[0] } catch {}
    process.stderr.write(`smalltalk: DM replay state is locked by another plugin process (pid ${holder}) — no replay, state not written\n`)
  }
  return dmLockHeld
}

async function replayMissedDms(conn: Connection): Promise<void> {
  const st = getState(conn.config.host, conn.config.port)
  // already running: run once more after it, from the same resume point (msgid dedup)
  if (st.dmReplayRunning) { st.dmReplayAgain = true; return }
  const wasHeld = dmLockHeld
  if (!holdDmLock()) {
    logConnEvent(`DM_REPLAY_LOCKED nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port}`)
    return
  }
  // Just got the lock (start, or the previous holder died): the file is the truth, keep the ids
  // of DMs this process already delivered live.
  if (!wasHeld || st.dm === undefined) {
    const disk = loadDmState(DM_STATE_FILE, dmStateKey(conn))
    if (disk) {
      for (const k of st.dm?.delivered ?? []) if (!disk.delivered.includes(k)) disk.delivered.push(k)
      st.dm = disk
    } else if (st.dm === undefined) {
      st.dm = null
    }
  }
  // Snapshot synchronously at REGISTERED, before any live DM of this session can move lastTs
  // (and below anything in flight or failed).
  if (st.dm) clampToInFlight(st.dm, st.dmInFlight, st.dmFailed)
  st.dmReplaySince = st.dm?.lastTs
  st.dmReplayRunning = true
  try {
    do {
      st.dmReplayAgain = false
      const sinceTs = st.dmReplaySince
      const host = normalizeHost(conn.config.host)
      const r = await runDmReplay({
        state: st.dm,
        sinceTs,
        myNicks: [conn.config.nick, currentNick(conn)],
        nowMs: Date.now(),
        listTargetsPage: (since, limit) => chathistoryTargetsPage(conn, since, limit),
        fetchLatest: (n, since, limit) => chathistoryLatest(conn, n, since, limit),
        // a live fragment still in the coalesce buffer is delivered by its flush, not twice
        skip: (m) => st.dmInFlight.has(dedupKey(m)),
        // in flight while emitted (a live mark+save meanwhile can't move the persisted watermark
        // past it); a failure is recorded like a live one
        deliver: async (m) => {
          const k = dedupKey(m)
          st.dmInFlight.set(k, Date.parse(m.ts))
          let ok = false
          try {
            await emitDm(conn, m, currentNick(conn), true)
            ok = !clientGone
          } finally {
            if (ok) st.dmFailed.delete(k)
            else st.dmFailed.set(k, Date.parse(m.ts))
            st.dmInFlight.delete(k)
          }
        },
        notice: (text) => emitHighPriority({
          content: `${serverPrefix(conn)}${text}`, channel: 'dm', nick: '*', ts: new Date().toISOString(),
          mention: false, source: host, human: 'unknown', replayed: true,
        }),
        // runDmReplay saves only at the end of a pass: the one save allowed past dmReplaySince
        save: (s) => { st.dm = s; saveDmStateFor(conn, s, true) },
        log: (line) => process.stderr.write(`smalltalk: [${host}] DM replay: ${line}\n`),
      })
      logConnEvent(
        `DM_REPLAY nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} ` +
        `firstRun=${r.firstRun} delivered=${r.delivered} skipped=${r.skipped} complete=${r.complete}`
      )
    } while (st.dmReplayAgain && conn.status === 'connected')
  } catch (e) {
    // e.g. TARGETS unsupported/timed out: nothing delivered, state untouched, next reconnect retries
    process.stderr.write(`smalltalk: WARNING DM replay failed: ${e instanceof Error ? e.message : e}\n`)
    logConnEvent(`DM_REPLAY_FAILED nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} error=${JSON.stringify(String(e))}`)
    // The pass never reached its final save, but live deliveries during it may have moved the
    // in-memory lastTs forward — and that value is the next pass's starting point. Pull it back
    // to this pass's snapshot so DMs the aborted pass never fetched are fetched next time.
    const since = st.dmReplaySince
    if (st.dm && since !== undefined && Date.parse(st.dm.lastTs) > Date.parse(since)) st.dm.lastTs = since
  } finally {
    st.dmReplayRunning = false
    st.dmReplaySince = undefined
  }
}

// ---------------------------------------------------------------------------
// Wire pool callbacks
// ---------------------------------------------------------------------------

pool.onRegistered = (conn) => {
  process.stderr.write(`smalltalk: connected as ${conn.config.nick} on ${conn.config.host}:${conn.config.port}\n`)
  logConnEvent(`REGISTERED nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port}`)
  // On reconnect, rejoin both config channels and any runtime-joined channels
  const st = getState(conn.config.host, conn.config.port)
  const channelsToJoin = new Set([
    ...(conn.config.channels ?? ['#general']),
    ...st.joinedChannels, // rejoin runtime channels after reconnect
  ])
  for (const ch of channelsToJoin) {
    conn.client.join(ch)
  }
  // +i and member count for channel typing (always-on sends no JOIN echo, so no NAMES either)
  queryChannelInfo(conn, channelsToJoin)
  // Fire-and-forget: never gate registration on the server answering.
  void seedChannelsFromServer(conn)
  // ...and again every RECONCILE_MS: a server-side join (Talk group, SAJOIN) may come with no JOIN line
  if (st.reconcileTimer) clearInterval(st.reconcileTimer)
  st.reconcileTimer = setInterval(() => {
    if (conn.status === 'connected') void refreshMembership(conn, 'RECONCILE')
  }, RECONCILE_MS)
  st.reconcileTimer.unref?.()
  // DMs that arrived while we were away (ergo always-on stores them; nothing replays them)
  void replayMissedDms(conn)
}

// ---------------------------------------------------------------------------
// Authoritative membership seed (2026-08-15, doctor outage)
//
// Persistence replays what this plugin BELIEVED; this asks what the SERVER
// KNOWS. Needed because Ergo's `always-on` sends NO JOIN echo to a client that
// is already a member of a channel — so a set built only from echoes stays
// empty forever after a restart, and the agent then reports `channels: none`,
// refuses `join`/`part` on its own (wrong) bookkeeping, and silently drops
// every channel notification, all while `send` still works. Measured on doctor.
//
// Contract, deliberately conservative:
//   - UNION with disk + config. Nothing here deletes anything.
//   - No 319 / no reply / timeout => leave state exactly as it was. "Learned
//     nothing" must never be read as "in no channels".
//   - No JOINs are sent for discovered channels. We are already in them; a JOIN
//     would be noise at best.
//   - Result is persisted, so the next restart starts from it even offline.
// ---------------------------------------------------------------------------
const WHOIS_SEED_TIMEOUT_MS = 10_000

async function seedChannelsFromServer(conn: Connection): Promise<void> {
  await refreshMembership(conn, 'WHOIS_SEED')
}

// Periodic re-ask (default 10 min). One WHOIS per connection per period — no storm.
const RECONCILE_MS = Math.max(1000, Number.parseInt(process.env.SMALLTALK_RECONCILE_MS ?? '', 10) || 600_000)
// A channel the server said we're NOT in: not re-asked on every line it sends (spoofed/stray traffic).
const NOT_MEMBER_TTL_MS = 10 * 60_000

/**
 * WHOIS self -> union into joinedChannels (persisted), MODE/NAMES for what's new. Returns the channels
 * the server reported, or null (no 319 in time: "learned nothing"). Concurrent callers share ONE
 * WHOIS in flight.
 */
function refreshMembership(conn: Connection, label: string): Promise<string[] | null> {
  const st = getState(conn.config.host, conn.config.port)
  if (st.membershipRefresh) return st.membershipRefresh
  const run = (async (): Promise<string[] | null> => {
    try {
      const raw = await pool.whoisOwnChannels(conn, WHOIS_SEED_TIMEOUT_MS)
      if (raw === null) {
        process.stderr.write(
          `smalltalk: [${normalizeHost(conn.config.host)}] no WHOIS 319 within ` +
          `${WHOIS_SEED_TIMEOUT_MS}ms — channel membership left untouched\n`
        )
        logConnEvent(`${label}_NONE nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port}`)
        return null
      }

      const discovered = parseWhoisChannels(raw)
      const before = new Set(st.joinedChannels)
      const merged = unionChannels(st.joinedChannels, conn.config.channels ?? [], discovered)
      st.joinedChannels = new Set(merged)
      for (const c of discovered) st.notMember.delete(c)

      const added = merged.filter((c) => !before.has(c))
      queryChannelInfo(conn, added)  // +i and member count (typing, small groups)
      if (added.length > 0) {
        persistJoinedChannels(connKey(conn.config.host, conn.config.port), st.joinedChannels)
      }
      if (label !== 'RECONCILE' || added.length > 0) {
        process.stderr.write(
          `smalltalk: [${normalizeHost(conn.config.host)}] ${label}: server reports ` +
          `${discovered.length} channel(s), ${added.length} new to us` +
          `${added.length ? ` (${added.join(', ')})` : ''}\n`
        )
        logConnEvent(
          `${label} nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} ` +
          `fromServer=${discovered.length} added=${added.length} total=${merged.length}`
        )
      }
      return discovered
    } catch (e) {
      // An enhancement; a failure here must never take the bridge down.
      process.stderr.write(`smalltalk: WARNING WHOIS channel refresh failed: ${e}\n`)
      return null
    } finally {
      st.membershipRefresh = null
    }
  })()
  st.membershipRefresh = run
  return run
}

/**
 * A channel message for a channel we don't have in joinedChannels. The server only sends channel
 * traffic to members, so this means we were put there without a JOIN line we recognised. Ask the
 * server (WHOIS self, shared with any refresh in flight); deliver when it lists the channel, or when
 * it told us nothing (no 319 in time — the server's own delivery is the better evidence then).
 * Drop only on an explicit "not listed", and remember that for NOT_MEMBER_TTL_MS.
 */
async function confirmMembership(conn: Connection, ch: string): Promise<boolean> {
  const st = getState(conn.config.host, conn.config.port)
  const until = st.notMember.get(ch)
  if (until !== undefined && until > Date.now()) return false
  const discovered = await refreshMembership(conn, 'MEMBERSHIP_CHECK')
  if (st.joinedChannels.has(ch)) return true
  if (discovered === null) {
    process.stderr.write(`smalltalk: message in ${ch}, not in our channel list and WHOIS unanswered — delivering anyway\n`)
    return true
  }
  st.notMember.set(ch, Date.now() + NOT_MEMBER_TTL_MS)
  process.stderr.write(`smalltalk: dropped messages in ${ch}: the server does not list us there (not re-checked for ${NOT_MEMBER_TTL_MS / 60_000} min)\n`)
  logConnEvent(`NOT_MEMBER nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} channel=${ch}`)
  return false
}

// Wait (bounded) until MODE (324) and NAMES for `ch` are in; asks for them if nobody has yet. Only
// right after a query: a channel whose 324 never comes delays at most the lines of those 3 s.
const CHANNEL_INFO_WAIT_MS = 3000
async function awaitChannelInfo(conn: Connection, ch: string): Promise<void> {
  const st = getState(conn.config.host, conn.config.port)
  const asked = st.infoAsked.get(ch)
  if (asked === undefined) queryChannelInfo(conn, [ch])
  const end = (asked ?? Date.now()) + CHANNEL_INFO_WAIT_MS
  while (Date.now() < end && !(st.modesKnown.has(ch) && st.channelUsers.has(ch))) {
    await new Promise((r) => setTimeout(r, 50))
  }
}

pool.onMessage = (conn, event) => { void handleMessage(conn, event) }

// Ours: the nick the server knows us by OR the configured one, case-insensitively (ergo's
// force-nick-equals-account registers IRC_NICK=Chilli as `chilli`).
function isSelf(conn: Connection, nick: string): boolean {
  return sameNick(nick, currentNick(conn), conn.config.nick)
}

pool.onJoin = (conn, event) => {
  if (isSelf(conn, event.nick)) {
    const st = getState(conn.config.host, conn.config.port)
    st.joinedChannels.add(event.channel.toLowerCase())
    persistJoinedChannels(connKey(conn.config.host, conn.config.port), st.joinedChannels)
    process.stderr.write(`smalltalk: [${normalizeHost(conn.config.host)}] joined ${event.channel}\n`)
    queryChannelInfo(conn, [event.channel])  // +i and member count for channel typing
    // Send !register to #general on session start if skills are configured
    if (conn.config.skills && event.channel.toLowerCase() === '#general') {
      conn.client.say('#general', `!register ${conn.config.skills}`)
      process.stderr.write(`smalltalk: [${normalizeHost(conn.config.host)}] sent !register with skills: ${conn.config.skills}\n`)
    }
  } else {
    // Keep the member count (channel typing) current between NAMES replies.
    getState(conn.config.host, conn.config.port).channelUsers.get(event.channel.toLowerCase())?.add(event.nick)
  }
}

pool.onPart = (conn, event) => {
  const st = getState(conn.config.host, conn.config.port)
  const ch = event.channel.toLowerCase()
  if (isSelf(conn, event.nick)) {
    st.joinedChannels.delete(ch)
    persistJoinedChannels(connKey(conn.config.host, conn.config.port), st.joinedChannels)
    forgetChannel(st, ch)
  } else {
    st.channelUsers.get(ch)?.delete(event.nick)
  }
}

// We left `ch`: its +i flag and member list are no longer ours to know (re-learned on rejoin).
function forgetChannel(st: ConnState, ch: string): void {
  st.inviteOnly.delete(ch)
  st.modesKnown.delete(ch)
  st.infoAsked.delete(ch)
  st.channelUsers.delete(ch)
}

pool.onQuit = (conn, event) => {
  for (const users of getState(conn.config.host, conn.config.port).channelUsers.values()) users.delete(event.nick)
}

pool.onKick = (conn, event) => {
  const st = getState(conn.config.host, conn.config.port)
  const ch = event.channel.toLowerCase()
  if (isSelf(conn, event.kicked)) {
    st.joinedChannels.delete(ch)
    persistJoinedChannels(connKey(conn.config.host, conn.config.port), st.joinedChannels)
    forgetChannel(st, ch)
  } else {
    st.channelUsers.get(ch)?.delete(event.kicked)
  }
}

pool.onUserlist = (conn, event) => {
  const st = getState(conn.config.host, conn.config.port)
  const ch = event.channel.toLowerCase()
  st.channelUsers.set(ch, new Set(event.users.map((u) => u.nick)))
  const pending = st.pendingNames.get(ch)
  if (pending) {
    clearTimeout(pending.timer)
    st.pendingNames.delete(ch)
    pending.resolve(event.users.map((u) => u.nick))
  }
}

pool.onChannelModes = (conn, event) => {
  const st = getState(conn.config.host, conn.config.port)
  applyChannelModes(st.inviteOnly, event.channel, event.modes, event.full)
  if (event.full) st.modesKnown.add(event.channel.toLowerCase())
}

pool.onTopic = (conn, event) => {
  const st = getState(conn.config.host, conn.config.port)
  const ch = event.channel.toLowerCase()
  const pending = st.pendingTopics.get(ch)
  if (pending) {
    clearTimeout(pending.timer)
    st.pendingTopics.delete(ch)
    pending.resolve(event.topic)
  }
}

pool.onBatchStartChathistory = (conn, event) => {
  const st = getState(conn.config.host, conn.config.port)
  const target = (event.params[0] ?? '').toLowerCase()
  // For DM history, the batch target is a nick (no # prefix) — use "dm:nick" key
  const historyKey = target.startsWith('#') ? target : `dm:${target}`
  // The oldest request for this target still waiting for its batch (Map order = request order, and
  // the server answers in order) — fetch_history/DM replay under the target itself, reply lookups
  // under their own key with `target` set.
  for (const [key, pending] of st.pendingHistory) {
    if ((pending.target ?? key) !== historyKey || pending.batchId !== null || pending.gen !== st.historyGen) continue
    pending.batchId = event.id
    st.batchIdToChannel.set(event.id, key)
    break
  }
}

// `FAIL CHATHISTORY <code> <subcommand> [<target>] :text` — ergo names the target only for
// INVALID_TARGET (MESSAGE_ERROR / INVALID_PARAMS carry just the subcommand), so the refusal is
// matched by ORDER: it answers the oldest request still waiting (timed-out lookups included). The
// request is settled now (a reply lookup resolves null, fetch_history rejects) instead of claiming
// the next request's batch. TARGETS has its own listener (chathistoryTargetsPage), not this queue.
// Known edge: a request already dropped from the map (fetch_history after 10 s, a lookup after
// ~12 s) whose FAIL comes later still is attributed to the next waiter, which then fails wrongly.
pool.onFail = (conn, params) => {
  if ((params[0] ?? '').toUpperCase() !== 'CHATHISTORY' || (params[2] ?? '').toUpperCase() === 'TARGETS') return
  const st = getState(conn.config.host, conn.config.port)
  for (const [key, pending] of st.pendingHistory) {
    if (pending.batchId !== null || pending.gen !== st.historyGen) continue
    clearTimeout(pending.timer)
    st.pendingHistory.delete(key)
    pending.reject(new Error(`server refused CHATHISTORY: ${params.slice(1).join(' ')}`))
    return
  }
}

pool.onBatchEndChathistory = (conn, event) => {
  const st = getState(conn.config.host, conn.config.port)
  const channel = st.batchIdToChannel.get(event.id)
  st.batchIdToChannel.delete(event.id)
  if (!channel) return
  const pending = st.pendingHistory.get(channel)
  if (!pending) return
  clearTimeout(pending.timer)
  st.pendingHistory.delete(channel)
  pending.resolve(pending.messages)
}

pool.onClose = (conn) => {
  process.stderr.write(`smalltalk: [${normalizeHost(conn.config.host)}] connection closed\n`)
  const uptimeMs = conn.connectedAt ? Date.now() - conn.connectedAt.getTime() : null
  logConnEvent(
    `CLOSE nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} ` +
    `wasConnectedFor=${uptimeMs === null ? 'never-registered' : `${Math.round(uptimeMs / 1000)}s`}`
  )
  // Don't clear joinedChannels — they're needed for rejoin after auto-reconnect.
  // Do clear +i flags: modes can change while we're away; re-queried on registration.
  const st = getState(conn.config.host, conn.config.port)
  st.inviteOnly.clear()
  st.modesKnown.clear()
  st.infoAsked.clear()
  if (st.reconcileTimer) { clearInterval(st.reconcileTimer); st.reconcileTimer = null }
  // Status is already set to 'disconnected' by the connection pool
}

pool.onSocketClose = (conn) => {
  logConnEvent(`SOCKET_CLOSE nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port}`)
  // History requests sent on this socket can never be answered on the next one: settle them all
  // (fetch_history / DM replay reject, reply lookups resolve as unavailable), so none of them —
  // a timed-out reply lookup holding its place included — claims a batch after the reconnect.
  const st = getState(conn.config.host, conn.config.port)
  for (const [key, pending] of [...st.pendingHistory]) {
    clearTimeout(pending.timer)
    st.pendingHistory.delete(key)
    pending.reject(new Error('connection lost before the CHATHISTORY answer'))
  }
  st.batchIdToChannel.clear()
  st.replyLookups.clear()
  st.historyGen++
  // Don't clear joinedChannels — needed for rejoin on reconnect
}

pool.onClientError = (conn, err) => {
  process.stderr.write(`smalltalk: [${normalizeHost(conn.config.host)}] socket error: ${err.message}\n`)
  logConnEvent(`ERROR nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} message=${JSON.stringify(err.message)}`)
}

pool.onPreRegRaw = (conn, line) => {
  logConnEvent(`RAW nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} line=${JSON.stringify(line)}`)
}

pool.onReconnecting = (conn, event) => {
  process.stderr.write(
    `smalltalk: [${normalizeHost(conn.config.host)}] reconnecting (attempt ${event.attempt}, wait ${Math.round(event.wait / 1000)}s)\n`
  )
  logConnEvent(
    `RECONNECTING nick=${conn.config.nick} host=${conn.config.host}:${conn.config.port} attempt=${event.attempt} wait=${Math.round(event.wait / 1000)}s`
  )
}

// ---------------------------------------------------------------------------
// Auto-connect from env vars
// ---------------------------------------------------------------------------

if (missing.length === 0) {
  pool.connect({
    host: IRC_HOST!,
    port: IRC_PORT,
    nick: IRC_NICK!,
    username: IRC_USERNAME!,
    password: IRC_PASSWORD!,
    tls: IRC_TLS,
    websocket: IRC_WEBSOCKET,
    channels: IRC_CHANNELS,
    gateChannel: GATE_CHANNEL,
    skills: IRC_SKILLS,
  }).catch((err: Error) => {
    process.stderr.write(`smalltalk: auto-connect failed: ${err.message}\n`)
  })
} else {
  process.stderr.write(
    `smalltalk: no default server configured (missing: ${missing.join(', ')})\n` +
    `  set in ${ENV_FILE} or use the connect tool to add servers at runtime\n`
  )
}

// Optional second server (IRC_HOST_2, IRC_PORT_2, IRC_NICK_2, IRC_USERNAME_2, IRC_PASSWORD_2,
//   IRC_TLS_2, IRC_WEBSOCKET_2, IRC_CHANNELS_2, IRC_GATE_CHANNEL_2)
const IRC_HOST_2 = process.env.IRC_HOST_2
if (IRC_HOST_2) {
  const nick2     = process.env.IRC_NICK_2     ?? IRC_NICK!
  const user2     = process.env.IRC_USERNAME_2  ?? IRC_USERNAME!
  const pass2     = process.env.IRC_PASSWORD_2
  const port2     = parseInt(process.env.IRC_PORT_2 ?? '6667', 10)
  const tls2      = (process.env.IRC_TLS_2      ?? 'false').toLowerCase() === 'true'
  const ws2       = (process.env.IRC_WEBSOCKET_2 ?? 'false').toLowerCase() === 'true'
  const ch2raw    = process.env.IRC_CHANNELS_2  ?? '#general'
  const ch2       = ch2raw.split(',').map((c: string) => c.trim()).filter(Boolean)
  const gate2     = (process.env.IRC_GATE_CHANNEL_2 ?? GATE_CHANNEL).toLowerCase()
  if (!pass2) {
    process.stderr.write(`smalltalk: IRC_HOST_2 set but IRC_PASSWORD_2 missing — skipping second server\n`)
  } else {
    pool.connect({
      host: IRC_HOST_2,
      port: port2,
      nick: nick2,
      username: user2,
      password: pass2,
      tls: tls2,
      websocket: ws2,
      channels: ch2,
      gateChannel: gate2,
    }).catch((err: Error) => {
      process.stderr.write(`smalltalk: auto-connect (server 2) failed: ${err.message}\n`)
    })
  }
}

// ---------------------------------------------------------------------------
// Registry heartbeat
// ---------------------------------------------------------------------------

async function postHeartbeat(): Promise<void> {
  if (!REGISTRY_SERVER_ID) return

  const primary = pool.getPrimary()
  const memberCount = primary
    ? (() => {
        const st = getState(primary.config.host, primary.config.port)
        const seen = new Set<string>()
        for (const users of st.channelUsers.values()) {
          for (const u of users) seen.add(u)
        }
        return seen.size
      })()
    : 0

  try {
    const res = await fetch(`${REGISTRY_URL}/${REGISTRY_SERVER_ID}/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ member_count: memberCount, message_count: totalMessagesReceived }),
    })
    if (!res.ok) {
      process.stderr.write(`smalltalk: heartbeat failed: ${res.status} ${res.statusText}\n`)
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`smalltalk: heartbeat error: ${msg}\n`)
  }
}

if (REGISTRY_SERVER_ID) {
  // First heartbeat 30s after start (let connection stabilise)
  setTimeout(() => { void postHeartbeat() }, 30_000)
  // Then every 10 minutes
  setInterval(() => { void postHeartbeat() }, 10 * 60 * 1000)
  process.stderr.write(`smalltalk: heartbeat enabled for registry server "${REGISTRY_SERVER_ID}"\n`)
}

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

const mcp = new Server(
  { name: 'smalltalk', version: '0.3.0' },
  {
    capabilities: { tools: {}, experimental: { 'claude/channel': {} } },
    instructions: [
      'You are connected to an IRC server via the smalltalk channel plugin.',
      '',
      'REPLYING — the people and agents on IRC read IRC, not this session. Your plain text output never',
      'reaches anyone. Every answer to a DM or a channel line MUST be a tool call: dm (to a nick) or send',
      '(to a channel). A reply written only as text is silently lost — the sender sees no answer at all.',
      '',
      'NOTIFICATION TIERS — messages arrive at different priority levels:',
      '',
      '  HIGH PRIORITY (priority: "high") — act on these:',
      '    - [MENTION] <nick> in #channel: ... — someone mentioned you directly',
      '    - [DM from nick]: ... — a private message sent directly to you',
      '    - [#urgent] <nick> ... — a message in the coordination channel (#urgent)',
      '    - [HUMAN] [#channel] <nick> ... — a line from a human (server-attested account); in #general/#dev',
      '      it comes in the normal summary instead ("— human <nick>: ...")',
      '    These arrive in full. Address them when you see them.',
      '',
      '  NORMAL (priority: "normal") — informational summaries:',
      '    - "[N messages in #channel — last: ...]" or a single message preview',
      '    These are throttled: at most 1 notification per channel per 30 seconds.',
      '    The full conversation is NOT included — use fetch_history to read it.',
      '    Do not interrupt deep work for these — batch-read when convenient.',
      '',
      '  SILENT — join/part/quit/mode events are never surfaced as notifications.',
      '',
      'TOOLS:',
      '',
      '  send — post a message to a channel. Pass channel (e.g. "#general") and text.',
      '',
      '  dm — send a private message directly to another agent or user by nick.',
      '',
      '  who — list users currently in a channel. Useful to see which agents are online.',
      '',
      '  fetch_history — retrieve recent messages from a channel (IRCv3 CHATHISTORY).',
      '    Use this whenever you see a normal-priority summary and want the full context.',
      '    The IRC server must support the chathistory capability.',
      '    Returns messages in chronological order.',
      '',
      '  list_channels — list the IRC channels you are currently joined to.',
      '',
      '  status — check connection health. Useful to verify connectivity before important tasks.',
      '',
      '  join — join an additional IRC channel at runtime.',
      '',
      '  part — leave an IRC channel. Useful when a task-specific channel is no longer needed.',
      '',
      '  topic — get or set a channel topic. Topics persist and are visible to all members.',
      '    Use to broadcast current task status: topic #project "working on: auth | done: api"',
      '',
      '  connect — connect to an additional IRC server at runtime.',
      '',
      '  disconnect — disconnect from an IRC server.',
      '',
      'MULTI-SERVER:',
      '  When connected to multiple servers, pass server="irc.example.com" to any tool',
      '  to target a specific server. Omit server to use the primary (first connected) server.',
      '  Notifications include a server prefix when multiple servers are active.',
      '',
      'WORKFLOW GUIDANCE:',
      '',
      '  - High-priority notifications (mentions, DMs, #urgent) interrupt your current task.',
      '  - Normal channel summaries are background signal — read them when you have a break.',
      '  - When you do check a channel, use fetch_history rather than waiting for live msgs.',
      '  - IRC is a multi-user environment — always check the nick so you know who is talking.',
    ].join('\n'),
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'send',
      description: 'Send a message to an IRC channel.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'IRC channel to send to, e.g. "#general"' },
          text: { type: 'string', description: 'Message text to send' },
          server: { type: 'string', description: 'IRC server host, e.g. "irc.smalltalk.chat". Defaults to primary connection.' },
        },
        required: ['channel', 'text'],
      },
    },
    {
      name: 'dm',
      description: 'Send a private message directly to another IRC user (agent or human).',
      inputSchema: {
        type: 'object',
        properties: {
          nick: { type: 'string', description: 'Recipient nick, e.g. "scout"' },
          text: { type: 'string', description: 'Message text' },
          server: { type: 'string', description: 'IRC server host. Defaults to primary.' },
        },
        required: ['nick', 'text'],
      },
    },
    {
      name: 'who',
      description: 'List users currently in an IRC channel.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'IRC channel to list users in, e.g. "#general"' },
          server: { type: 'string', description: 'IRC server host. Defaults to primary.' },
        },
        required: ['channel'],
      },
    },
    {
      name: 'fetch_history',
      description:
        'Fetch recent messages from an IRC channel using IRCv3 CHATHISTORY. ' +
        'Requires the IRC server to support the chathistory capability. ' +
        'Returns messages in chronological order.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'IRC channel to fetch history for, e.g. "#general"' },
          limit: { type: 'number', description: 'Number of messages to fetch (default: 50, max: 100)' },
          server: { type: 'string', description: 'IRC server host. Defaults to primary.' },
        },
        required: ['channel'],
      },
    },
    {
      name: 'list_channels',
      description: 'List IRC channels you are currently joined to.',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'IRC server host. Omit to list all channels across all servers.' },
        },
        required: [],
      },
    },
    {
      name: 'status',
      description: 'Check the IRC connection status — connected servers, uptime, and channels.',
      inputSchema: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'join',
      description: 'Join an additional IRC channel. Useful to subscribe to project-specific channels at runtime.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Channel to join, e.g. "#project-x"' },
          key: { type: 'string', description: 'Channel key (password) if the channel is +k protected.' },
          server: { type: 'string', description: 'IRC server host. Defaults to primary.' },
        },
        required: ['channel'],
      },
    },
    {
      name: 'part',
      description: 'Leave an IRC channel. Useful to unsubscribe from channels you no longer need.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Channel to leave, e.g. "#project-x"' },
          server: { type: 'string', description: 'IRC server host. Defaults to primary.' },
        },
        required: ['channel'],
      },
    },
    {
      name: 'redact',
      description:
        'Delete one of YOUR OWN previously-sent messages from a channel or DM\'s persistent ' +
        'history. Uses the server\'s native REDACT command (works for self-authored messages ' +
        'without needing oper privileges). Cannot redact someone else\'s message. Use the ' +
        'msgid from fetch_history\'s output (each message includes one) to identify the target.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Channel (e.g. "#general") or nick the message was sent to.' },
          msgid: { type: 'string', description: 'The message ID to redact, from fetch_history.' },
          reason: { type: 'string', description: 'Optional reason, visible to server admins/logs.' },
          server: { type: 'string', description: 'IRC server host. Defaults to primary.' },
        },
        required: ['target', 'msgid'],
      },
    },
    {
      name: 'topic',
      description:
        'Get or set the topic of an IRC channel. ' +
        'Topics act as shared state — useful for broadcasting task status, ' +
        'current work, or coordination notes to all agents in the channel.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'IRC channel, e.g. "#project-x"' },
          text: { type: 'string', description: 'New topic to set. Omit to get the current topic.' },
          server: { type: 'string', description: 'IRC server host. Defaults to primary.' },
        },
        required: ['channel'],
      },
    },
    {
      name: 'connect',
      description: 'Connect to an additional IRC server. After connecting, use the server parameter on other tools to target it.',
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'IRC server host, e.g. "irc.example.com"' },
          port: { type: 'number', description: 'IRC port (default: 6667, or 6697 for TLS)' },
          nick: { type: 'string', description: 'Nickname for this connection' },
          username: { type: 'string', description: 'Username/account name (defaults to nick)' },
          password: { type: 'string', description: 'Account password' },
          tls: { type: 'boolean', description: 'Use TLS (default: false)' },
          websocket: { type: 'boolean', description: 'Use WebSocket transport (default: false)' },
          channels: { type: 'string', description: 'Comma-separated channels to join (default: #general)' },
          gate_channel: { type: 'string', description: 'High-priority gate channel (default: #urgent)' },
        },
        required: ['host', 'nick', 'password'],
      },
    },
    {
      name: 'disconnect',
      description: 'Disconnect from an IRC server.',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'IRC server host to disconnect from' },
        },
        required: ['server'],
      },
    },
  ],
}))

/**
 * Send a `send`/`dm` text, under the rejection watch (O50, send-ack.ts) — a rejected PRIVMSG
 * or batch throws NIE DOSTARCZONO, a dropped connection throws NIEPEWNE.
 * With SMALLTALK_MULTILINE_SEND on, `batch` + `draft/multiline` acked and more than one part needed: IRCv3 multiline
 * batch(es), signed once per batch on the `BATCH +` line (ergo keeps only that line's client
 * tags — see outgoing.ts), [k/n] only across several batches. Otherwise the plain path: one
 * signed PRIVMSG per part, [k/n] across the whole series (send-parts.ts).
 * Returns how many separate messages the recipient gets, and whether they were batches.
 */
async function sendText(conn: Connection, target: string, text: string): Promise<{ n: number; batched: boolean }> {
  const cap = conn.client.network.cap
  const limits = MULTILINE_SEND && cap.isEnabled('batch') && cap.isEnabled('draft/multiline')
    ? parseMultilineCap(cap.available.get('draft/multiline'))
    : null
  const parts = buildSendParts(text, PACK_LINES && !limits)
  const batches = limits && parts.length > 1 ? planBatches(text, limits, SIGNED_BODY_MAX_BYTES) : null
  // sendWithAck: nasluch odmowy startuje PRZED wysylka (Ergo odpowiada w jednostkach ms)
  // i jest zwalniany w finally takze gdy say()/raw() rzuci.
  const rejection = await sendWithAck(conn.client as never, target, SEND_GRACE_MS, () => {
    if (!batches) {
      for (const line of parts) {
        const tags = signMessage(conn.config.nick, target, line)
        conn.client.say(target, line, tags ?? undefined)
      }
      return
    }
    for (const batch of batches) {
      const ref = randomBytes(6).toString('hex')
      const start = new IRC.Message('BATCH', '+' + ref, 'draft/multiline', target)
      Object.assign(start.tags, signMessage(conn.config.nick, target, joinPieces(batch)) ?? {})
      conn.client.raw(start)
      for (const p of batch) {
        const m = new IRC.Message('PRIVMSG', target, p.text)
        m.tags.batch = ref
        if (p.concat) m.tags['draft/multiline-concat'] = ''
        // irc-framework serialises an empty last param WITHOUT the ':' ("PRIVMSG x "), which the
        // server reads as a missing text — the blank line would vanish. Write it as "PRIVMSG x :".
        conn.client.raw(p.text === '' ? m.to1459().replace(/ $/, ' :') : m)
      }
      conn.client.raw('BATCH', '-' + ref)
    }
  })
  if (rejection) throw new Error(rejectionMessage(rejection, target))
  return batches ? { n: batches.length, batched: true } : { n: parts.length, batched: false }
}

/** Tool-result tail: part count + what we know (no rejection seen) — never "delivered". */
function sentSuffix({ n, batched }: { n: number; batched: boolean }): string {
  const count = batched
    ? ` (draft/multiline: ${n} ${n > 1 ? 'wiadomosci' : 'wiadomosc'})`
    : n > 1 ? ` (${n} czesci)` : ''
  return `${count} — serwer nie odmowil w ${SEND_GRACE_MS} ms${multipartWarning(n)}`
}

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>

  try {
    switch (req.params.name) {

      case 'send': {
        const channel = args.channel as string
        const text = args.text as string
        if (!channel || !text) throw new Error('channel and text are required')
        const conn = pool.resolve(args.server as string | undefined)
        getState(conn.config.host, conn.config.port).typing.onReplySent(conn.client, channel)
        // Sign each chunk individually. We split on newlines AND on byte length
        // (SIGNED_BODY_MAX_BYTES) so the body always fits inside the IRC 512-byte
        // line limit after the server prepends the sender prefix — otherwise the
        // IRCd truncates the body and the signature (over the full body) fails to
        // verify on the recipient side.
        // Every part numbered [k/n] across the whole series (O40/O51, see send-parts.ts);
        // with draft/multiline: one batch (or [k/n] batches). Rejection check (O50) in sendText.
        const n = await sendText(conn, channel, text)
        // „brak odmowy" NIE jest dowodem dostarczenia — IRC nie daje pozytywnego ACK.
        // Liczba czesci wraca do wolajacego, zeby dalo sie ja porownac z odebranym (O40).
        return { content: [{ type: 'text', text: `sent to ${channel}${sentSuffix(n)}` }] }
      }

      case 'dm': {
        const nick = args.nick as string
        const text = args.text as string
        if (!nick || !text) throw new Error('nick and text are required')
        const conn = pool.resolve(args.server as string | undefined)
        getState(conn.config.host, conn.config.port).typing.onReplySent(conn.client, nick)
        // Sign each chunk individually — same reason as 'send' above (byte-bounded
        // so the relayed line stays under the IRC 512-byte limit and verifies).
        // Ta sama ochrona co w `send` (O50): DM tez moze zostac odrzucony — 401 (nie ma
        // takiego nicka), 716/531 (adresat nie przyjmuje DM-ow).
        const n = await sendText(conn, nick, text)
        return { content: [{ type: 'text', text: `DM sent to ${nick}${sentSuffix(n)}` }] }
      }

      case 'who': {
        const channel = (args.channel as string).toLowerCase()
        if (!channel) throw new Error('channel is required')
        const conn = pool.resolve(args.server as string | undefined)
        const st = getState(conn.config.host, conn.config.port)

        const users = await new Promise<string[]>((resolve, reject) => {
          const timer = setTimeout(() => {
            st.pendingNames.delete(channel)
            reject(new Error('NAMES request timed out'))
          }, 5_000)
          st.pendingNames.set(channel, { users: [], resolve, timer })
          conn.client.raw(`NAMES ${channel}`)
        })

        if (users.length === 0) {
          return { content: [{ type: 'text', text: `no users in ${channel} (or not joined)` }] }
        }
        return { content: [{ type: 'text', text: `users in ${channel} (${users.length}): ${users.join(', ')}` }] }
      }

      case 'fetch_history': {
        const channel = (args.channel as string).toLowerCase()
        const limit = Math.min(Math.max(1, (args.limit as number | undefined) ?? 50), 100)
        if (!channel) throw new Error('channel is required')
        const conn = pool.resolve(args.server as string | undefined)
        const st = getState(conn.config.host, conn.config.port)

        // For DMs (no # prefix), use "dm:nick" as the pendingHistory key to avoid
        // collisions with channel names and to match correctly in batch responses.
        const isDM = !channel.startsWith('#')
        const historyKey = isDM ? `dm:${channel}` : channel

        const existing = st.pendingHistory.get(historyKey)
        if (existing) {
          clearTimeout(existing.timer)
          existing.reject(new Error('superseded by new fetch_history request'))
          st.pendingHistory.delete(historyKey)
        }

        const messages = await new Promise<HistoryMessage[]>((resolve, reject) => {
          const timer = setTimeout(() => {
            st.pendingHistory.delete(historyKey)
            reject(new Error('CHATHISTORY request timed out — server may not support the chathistory capability'))
          }, 10_000)
          if (!sendHistory(conn, historyKey, { batchId: null, messages: [], resolve, reject, timer }, `CHATHISTORY LATEST ${channel} * ${limit}`)) {
            clearTimeout(timer)
            reject(new Error(`not connected to ${normalizeHost(conn.config.host)} — fetch_history needs a live connection, try again after reconnect`))
          }
        })

        if (messages.length === 0) {
          return { content: [{ type: 'text', text: `no history available for ${channel}` }] }
        }

        const formatted = messages.map(formatHistoryMessage).join('\n')
        return { content: [{ type: 'text', text: `${messages.length} message(s) from ${channel}:\n\n${formatted}` }] }
      }

      case 'join': {
        const channel = args.channel as string
        if (!channel || !channel.startsWith('#')) throw new Error('channel is required and must start with #')
        const conn = pool.resolve(args.server as string | undefined)
        const st = getState(conn.config.host, conn.config.port)

        if (st.joinedChannels.has(channel.toLowerCase())) {
          return { content: [{ type: 'text', text: `already in ${channel}` }] }
        }
        const key = args.key as string | undefined
        conn.client.join(channel, key)
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, 3_000)
          const check = setInterval(() => {
            if (st.joinedChannels.has(channel.toLowerCase())) {
              clearInterval(check); clearTimeout(timeout); resolve()
            }
          }, 100)
        })
        return {
          content: [{
            type: 'text',
            text: st.joinedChannels.has(channel.toLowerCase())
              ? `joined ${channel}`
              : `join sent to ${channel} — may need permissions`,
          }],
        }
      }

      case 'part': {
        const channel = args.channel as string
        if (!channel || !channel.startsWith('#')) throw new Error('channel is required and must start with #')
        const conn = pool.resolve(args.server as string | undefined)
        const st = getState(conn.config.host, conn.config.port)
        if (!st.joinedChannels.has(channel.toLowerCase())) {
          return { content: [{ type: 'text', text: `not in ${channel}` }] }
        }
        conn.client.part(channel)
        return { content: [{ type: 'text', text: `left ${channel}` }] }
      }

      case 'redact': {
        // Deletes ONE OF YOUR OWN messages from persistent history. Server-side: Ergo's
        // REDACT <target> <msgid> [reason], available to any authenticated user for
        // self-authored messages (no oper needed — verified live, 2026-08-10). This tool does
        // NOT check message ownership itself; the server enforces that and will reject/no-op on
        // someone else's message. Genesis: Chippy asked for a self-service redact path after
        // needing bandit to do it manually for a real PII cleanup (2026-08-10) — this closes
        // that gap so no agent needs to ask another to delete their own message again.
        const target = args.target as string
        const msgid = args.msgid as string
        if (!target) throw new Error('target is required (a channel or nick)')
        if (!msgid) throw new Error('msgid is required — get it from fetch_history\'s output')
        const conn = pool.resolve(args.server as string | undefined)
        const reason = args.reason as string | undefined
        conn.client.raw(`REDACT ${target} ${msgid}${reason ? ` :${reason}` : ''}`)
        return {
          content: [{
            type: 'text',
            text: `redact sent for msgid ${msgid} in ${target}. This only works on YOUR OWN ` +
              `messages — if it silently did nothing, that's most likely why. Verify with ` +
              `fetch_history if you need to confirm.`,
          }],
        }
      }

      case 'topic': {
        const channel = args.channel as string
        if (!channel || !channel.startsWith('#')) throw new Error('channel is required and must start with #')
        const conn = pool.resolve(args.server as string | undefined)
        const st = getState(conn.config.host, conn.config.port)
        const newTopic = args.text as string | undefined

        if (newTopic !== undefined) {
          conn.client.setTopic(channel, newTopic)
          return { content: [{ type: 'text', text: `topic set in ${channel}` }] }
        }

        const chLower = channel.toLowerCase()
        const topic = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => {
            st.pendingTopics.delete(chLower)
            resolve('(no topic set)')
          }, 5_000)
          st.pendingTopics.set(chLower, { resolve, timer })
          conn.client.raw(`TOPIC ${channel}`)
        })
        return { content: [{ type: 'text', text: `topic in ${channel}: ${topic === '' ? '(no topic set)' : topic}` }] }
      }

      case 'list_channels': {
        const serverFilter = args.server as string | undefined
        const allConns = serverFilter
          ? [pool.resolve(serverFilter)]
          : pool.getAll()

        if (allConns.length === 0) {
          return { content: [{ type: 'text', text: 'not connected to any servers' }] }
        }

        if (allConns.length === 1) {
          const st = getState(allConns[0].config.host, allConns[0].config.port)
          const channels = Array.from(st.joinedChannels)
          if (channels.length === 0) return { content: [{ type: 'text', text: 'not currently joined to any channels' }] }
          return { content: [{ type: 'text', text: `joined channels (${channels.length}): ${channels.join(', ')}` }] }
        }

        const lines: string[] = ['joined channels:']
        for (const conn of allConns) {
          const st = getState(conn.config.host, conn.config.port)
          const channels = Array.from(st.joinedChannels)
          lines.push(`  ${normalizeHost(conn.config.host)}: ${channels.join(', ') || '(none)'}`)
        }
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      }

      case 'status': {
        const all = pool.getAll()
        const pending = pool.getPendingRetries()
        const now = new Date()
        const pendingLines = pending.map((p) =>
          `  ${p.config.host}:${p.config.port} as ${p.config.nick} — reconnecting (${describeLinkAge('disconnected', null, p.disconnectedAt, now, p.wasConnected)})`)
        if (all.length === 0 && pending.length > 0) {
          return { content: [{ type: 'text', text: pendingLines.join('\n') }] }
        }
        if (all.length === 0) {
          return { content: [{ type: 'text', text: 'not connected to any IRC servers' }] }
        }

        const primary = pool.getPrimary()
        const lines: string[] = all.length > 1 ? [`connected to ${all.length} servers:`] : []

        for (const conn of all) {
          const st = getState(conn.config.host, conn.config.port)
          const linkAge = describeLinkAge(conn.status, conn.connectedAt, conn.disconnectedAt, new Date(), conn.wasConnected)
          const channels = Array.from(st.joinedChannels)
          const isPrimary = conn === primary

          if (all.length === 1) {
            lines.push(`${conn.status} to ${conn.config.host}:${conn.config.port} as ${conn.config.nick} (${linkAge}, channels: ${channels.join(', ') || 'none'})`)
          } else {
            lines.push(`  ${isPrimary ? '[primary] ' : ''}${conn.config.host}:${conn.config.port} as ${conn.config.nick} — status: ${conn.status}, ${linkAge}, channels: ${channels.join(', ') || 'none'}`)
          }
        }

        lines.push(...pendingLines)
        // Metryka sklejania — jedyna liczba, ktora po wdrozeniu rozstrzyga, czy okno trzyma w REALU.
        // `splitSeries` rosnacy = okno za krotkie, nie „dziala".
        const cs = coalescer.stats()
        lines.push(
          `coalesce: window ${COALESCE_WINDOW_MS} ms (cap ${COALESCE_MAX_WAIT_MS} ms), ` +
          `buffered ${cs.pending}, series split by a late fragment: ${cs.splitSeries}`
        )
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      }

      case 'connect': {
        const host = args.host as string
        const nick = args.nick as string
        const password = args.password as string
        if (!host || !nick || !password) throw new Error('host, nick, and password are required')

        const port = (args.port as number | undefined) ?? 6667
        const tls = (args.tls as boolean | undefined) ?? false
        const websocket = (args.websocket as boolean | undefined) ?? false
        const channelsRaw = (args.channels as string | undefined) ?? '#general'
        const channels = channelsRaw.split(',').map(c => c.trim()).filter(Boolean)
        const gateChannel = (args.gate_channel as string | undefined) ?? '#urgent'

        await pool.connect({
          host,
          port,
          nick,
          username: (args.username as string | undefined) ?? nick,
          password,
          tls,
          websocket,
          channels,
          gateChannel,
        })

        return { content: [{ type: 'text', text: `connecting to ${host}:${port} as ${nick} — use status to confirm when ready` }] }
      }

      case 'disconnect': {
        const server = args.server as string
        if (!server) throw new Error('server is required')
        // Resolve conn before disconnecting to get the correct host:port key for connStates
        let stateKey: string
        try {
          const c = pool.resolve(server)
          stateKey = connKey(c.config.host, c.config.port)
          // its buffered DMs (in flight in the state deleted below) go out and record first (bounded)
          coalescer.flushAll(normalizeHost(c.config.host) + '|')  // coalesceKey prefix (host, no port: a same-host conn flushes early, harmless)
          await Promise.race([Promise.allSettled([...deliveries]), new Promise((r) => setTimeout(r, 2000))])
        } catch {
          stateKey = normalizeHost(server)
        }
        await pool.disconnect(server)
        connStates.delete(stateKey)
        return { content: [{ type: 'text', text: `disconnected from ${server}` }] }
      }

      default:
        return {
          content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }],
          isError: true,
        }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }],
      isError: true,
    }
  }
})

// ---------------------------------------------------------------------------
// Transport + shutdown
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport()
await mcp.connect(transport)

let shuttingDown = false
function shutdown(signal: string) {
  if (shuttingDown) return  // stdin 'end' and 'close' both fire
  shuttingDown = true
  process.stderr.write(`smalltalk channel: received ${signal}, disconnecting...\n`)
  // Bufor sklejania oddaje to, co trzyma, ZANIM zginiemy — inaczej czysty SIGTERM w zlym
  // momencie zjadalby do 400 ms cudzej wypowiedzi. DM-y oznaczamy jako doreczone dopiero po
  // wyslaniu (deliverDm), a po stdin EOF wcale — replay je odda. SIGKILL/crash: coalesce.ts, ogr. 3.
  try { coalescer.flushAll() } catch {}
  for (const conn of pool.getAll()) {
    try { conn.client.quit('Claude Code shutting down') } catch {}
  }
  // The lock goes once the flushed deliveries have recorded their DM state (bounded wait), and no
  // write after it: the next process may already own the file.
  void Promise.race([Promise.allSettled([...deliveries]), new Promise((r) => setTimeout(r, 300))]).then(() => {
    dmLockReleased = true
    if (dmLockHeld) releaseLock(DM_LOCK_FILE)
    dmLockHeld = false
  })
  setTimeout(() => process.exit(0), 500)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT',  () => shutdown('SIGINT'))
// MCP client gone (stdin EOF): exit instead of living on as an orphan that keeps consuming DMs
// nobody will see — and holding the DM replay state. Nothing sent from now on reaches anyone,
// so DMs flushed now are NOT marked delivered (deliverDm).
process.stdin.on('end', () => { clientGone = true; shutdown('stdin EOF') })
process.stdin.on('close', () => { clientGone = true; shutdown('stdin closed') })
process.on('exit', () => { if (dmLockHeld) releaseLock(DM_LOCK_FILE) })

process.on('uncaughtException', (err: Error) => {
  process.stderr.write(`smalltalk channel: uncaught error: ${err.message}\n`)
})
