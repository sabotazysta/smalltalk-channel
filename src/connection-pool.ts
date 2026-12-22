/**
 * ConnectionPool — manages multiple simultaneous IRC server connections.
 *
 * Key behaviors:
 * - First connected server becomes primary automatically.
 * - resolve(undefined) returns primary, throws if none.
 * - resolve("irc.smalltalk.chat") looks up by host (flexible: strips wss:// or ws:// prefix).
 * - disconnect cleans up; if primary was removed, promotes next available.
 */

import IRC from 'irc-framework'
import wsTransport from 'irc-framework/src/transports/websocket.js'
import { attachMultiline } from './multiline'
import { sameNick } from './channels'

export interface ConnectionConfig {
  host: string
  port: number
  nick: string
  username?: string
  password: string
  tls?: boolean
  websocket?: boolean
  channels?: string[]
  gateChannel?: string
  skills?: string
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected'

export interface Connection {
  config: ConnectionConfig
  client: InstanceType<typeof IRC.Client>
  channels: Set<string>
  status: ConnectionStatus
  connectedAt: Date | null
  // When the link last went down. Separate from connectedAt on purpose (card
  // #g5kcdy): `status` used to derive "uptime" from connectedAt even while
  // disconnected, so a dead link reported a growing uptime. Two states, two stamps.
  disconnectedAt: Date | null
  // True once this link (this host:port, across reconnect retries) has ever
  // registered. Lets `status` tell "never connected" from "was up, now down".
  wasConnected: boolean
}

// Strip protocol prefixes to get a bare host for use as map key.
function normalizeHost(host: string): string {
  return host.replace(/^wss?:\/\//i, '').replace(/^ircs?:\/\//i, '').toLowerCase()
}

// Canonical key for a connection: host:port (no protocol prefix, lowercase).
function normalizeKey(host: string, port: number): string {
  return normalizeHost(host) + ':' + port
}

// Resolve a user-supplied server string to a connection Map key.
// Accepts "host:port" (preferred when two servers share the same host),
// or bare "host" (resolves to the first connection on that host).
function resolveKey(connections: Map<string, Connection>, server: string): string | null {
  const bare = normalizeHost(server)
  // Exact match — works for both "host:port" and legacy "host" keys
  if (connections.has(bare)) return bare
  // Prefix search: bare host matches "host:NNNN"
  const prefix = bare + ':'
  for (const k of connections.keys()) {
    if (k.startsWith(prefix)) return k
  }
  return null
}

export const RECONNECT_BASE_MS = 3000
export const RECONNECT_MAX_MS = 5 * 60 * 1000

/** Capped exponential backoff: 3s, 6s, 12s ... max 5 min. `attempt` is 0-based. */
export function reconnectDelayMs(attempt: number, baseMs = RECONNECT_BASE_MS): number {
  return Math.min(baseMs * 2 ** Math.min(attempt, 30), RECONNECT_MAX_MS)
}

export class ConnectionPool {
  private connections = new Map<string, Connection>()
  // Consecutive self-heal retries per server key; reset on successful registration.
  private retryAttempts = new Map<string, number>()
  public retryBaseMs = RECONNECT_BASE_MS
  // Pending backoff timers per key (cleared by disconnect()).
  // Per-key link history, kept in the pool because every retry builds a FRESH
  // Connection (close handler deletes the old one) and would otherwise lose it.
  private lastDownAt = new Map<string, Date>()
  private everConnected = new Set<string>()
  // Configs of links waiting on a retry timer (not in `connections` meanwhile).
  private retryConfigs = new Map<string, ConnectionConfig>()
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // Counter resets only after a connection stayed registered this long (a ban that
  // kills us seconds after registering must keep backing off).
  private stableTimers = new Map<string, ReturnType<typeof setTimeout>>()
  public stableMs = 60_000
  // Watchdog for a library reconnect that goes silent: irc-framework can emit
  // `reconnecting` and then never emit `registered` or `close` again (observed:
  // 64 min dead link, fido d5d52a3/313c330). Armed per key on `reconnecting`,
  // re-armed by each new attempt. null = derive from the event: 3 x wait + 15s
  // for the socket/registration to complete.
  public reconnectWatchdogMs: number | null = null
  private reconnectWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  private primaryHost: string | null = null

  // Callbacks that consumers can hook into to react to IRC events per-connection.
  // server.ts sets these up after constructing the pool.
  public onMessage?: (conn: Connection, event: {
    target: string
    nick: string
    message: string
    time: Date | string | null
    tags?: Record<string, string>
    batch?: { id: string; type: string; params: string[] }
  }) => void

  public onRegistered?: (conn: Connection) => void
  public onJoin?: (conn: Connection, event: { channel: string; nick: string }) => void
  public onPart?: (conn: Connection, event: { channel: string; nick: string }) => void
  public onQuit?: (conn: Connection, event: { nick: string; message: string }) => void
  public onKick?: (conn: Connection, event: { channel: string; kicked: string }) => void
  public onReconnecting?: (conn: Connection, event: { attempt: number; max_retries: number; wait: number }) => void
  public onClose?: (conn: Connection) => void
  public onSocketClose?: (conn: Connection) => void
  public onClientError?: (conn: Connection, err: Error) => void
  public onPreRegRaw?: (conn: Connection, line: string) => void
  public onUserlist?: (conn: Connection, event: { channel: string; users: Array<{ nick: string; modes: string[] }> }) => void
  public onTopic?: (conn: Connection, event: { channel: string; topic: string; nick?: string }) => void
  // Channel modes: `full` = RPL_CHANNELMODEIS (the whole set), otherwise a MODE change.
  public onChannelModes?: (conn: Connection, event: { channel: string; modes: Array<{ mode: string }>; full: boolean }) => void
  // irc-framework emits `batch start` once the whole batch is in, with its lines in `commands`
  public onBatchStartChathistory?: (conn: Connection, event: { id: string; type: string; params: string[]; commands?: Array<{ tags?: Record<string, string> }> }) => void
  /** Standard replies `FAIL <command> <code> [context…] :text` (params without the FAIL itself). */
  public onFail?: (conn: Connection, params: string[]) => void
  public onBatchEndChathistory?: (conn: Connection, event: { id: string; type: string; params: string[] }) => void

  async connect(config: ConnectionConfig): Promise<void> {
    const key = normalizeKey(config.host, config.port)

    if (this.connections.has(key)) {
      throw new Error(`already connected to ${config.host}:${config.port}`)
    }

    const client = new IRC.Client()

    // Request IRCv3 capabilities needed for CHATHISTORY and batched responses
    // Request both draft/ and non-draft variants for compatibility across IRC servers
    // draft/multiline: without it ergo splits a multiline batch into separate PRIVMSGs (one long
    // paragraph = 2+ notifications cut mid-word). See multiline.ts.
    // account-tag: ergo attaches the sender's SASL account to every message (server tag, clients
    // cannot set it) — used for [verified-operator] on unsigned human messages (verify.ts).
    client.requestCap(['batch', 'draft/batch', 'draft/chathistory', 'server-time', 'draft/server-time', 'message-tags', 'draft/multiline', 'account-tag'])

    const conn: Connection = {
      config,
      client,
      channels: new Set<string>(),
      status: 'connecting',
      connectedAt: null,
      disconnectedAt: this.lastDownAt.get(key) ?? null,
      wasConnected: this.everConnected.has(key),
    }

    this.connections.set(key, conn)

    // Diagnostic (2026-08-13, live incident): while never-registered, surface
    // every raw line from the server -- this is the only way to see a SASL
    // failure numeric / ERROR line / rate-limit reply that closes the socket
    // server-side without ever raising a client-side error. Stops listening
    // once registered so normal operation isn't spammed.
    client.on('raw', (event: { line: string; from_server: boolean }) => {
      if (event.from_server && conn.status !== 'connected') {
        this.onPreRegRaw?.(conn, event.line)
      }
    })

    // Joins draft/multiline batches into one onMessage call (must be attached before connecting:
    // it installs a raw middleware).
    const multiline = attachMultiline(client, (event) => this.onMessage?.(conn, event))

    // Wire up event forwarding before connecting
    client.on('registered', () => {
      if (this.reconnectWatchdogs.has(key)) {
        this.clearReconnectWatchdog(key)
        process.stderr.write(`smalltalk: reconnect watchdog stood down for ${key} (registered)\n`)
      }
      conn.status = 'connected'
      conn.connectedAt = new Date()
      clearTimeout(this.stableTimers.get(key))
      this.stableTimers.set(key, setTimeout(() => {
        this.stableTimers.delete(key)
        if (this.connections.get(key) === conn) this.retryAttempts.delete(key)
      }, this.stableMs))
      conn.disconnectedAt = null
      conn.wasConnected = true
      this.lastDownAt.delete(key)
      this.everConnected.add(key)
      // Bug #3: set primaryHost only after successful registration, not before connect()
      if (this.primaryHost === null) {
        this.primaryHost = key  // key is now host:port
      }
      this.onRegistered?.(conn)
    })

    client.on('join', (event: { channel: string; nick: string }) => {
      if (sameNick(event.nick, client.user?.nick, config.nick)) {
        conn.channels.add(event.channel.toLowerCase())
      }
      this.onJoin?.(conn, event)
    })

    client.on('invite', (event: { channel: string; nick: string }) => {
      // Auto-join when invited — handles invite-only (+i) channels
      client.join(event.channel)
    })

    client.on('part', (event: { channel: string; nick: string }) => {
      if (sameNick(event.nick, client.user?.nick, config.nick)) {
        conn.channels.delete(event.channel.toLowerCase())
      }
      this.onPart?.(conn, event)
    })

    client.on('quit', (event: { nick: string; message: string }) => {
      this.onQuit?.(conn, event)
    })

    client.on('kick', (event: { channel: string; kicked: string }) => {
      if (sameNick(event.kicked, client.user?.nick, config.nick)) {
        conn.channels.delete(event.channel.toLowerCase())
      }
      this.onKick?.(conn, event)
    })

    client.on('userlist', (event: { channel: string; users: Array<{ nick: string; modes: string[] }> }) => {
      this.onUserlist?.(conn, event)
    })

    client.on('topic', (event: { channel: string; topic: string; nick?: string }) => {
      this.onTopic?.(conn, event)
    })

    client.on('channel info', (event: { channel: string; modes?: Array<{ mode: string }> }) => {
      // 'channel info' also carries creation time / URL — only the RPL_CHANNELMODEIS shape has modes.
      if (event.modes) this.onChannelModes?.(conn, { channel: event.channel, modes: event.modes, full: true })
    })

    client.on('mode', (event: { target: string; modes: Array<{ mode: string }> }) => {
      if (/^[#&]/.test(event.target)) this.onChannelModes?.(conn, { channel: event.target, modes: event.modes, full: false })
    })

    client.on('privmsg', (event: {
      target: string
      nick: string
      message: string
      time: Date | string | null
      tags?: Record<string, string>
      batch?: { id: string; type: string; params: string[] }
    }) => {
      if (!multiline.offer(event)) this.onMessage?.(conn, event)
    })

    client.on('unknown command', (c: { command: string; params: string[] }) => {
      if (c.command === 'FAIL') this.onFail?.(conn, c.params)
    })

    client.on('batch start chathistory', (event: { id: string; type: string; params: string[] }) => {
      this.onBatchStartChathistory?.(conn, event)
    })
    // Also handle draft/chathistory batch type (used by some IRC servers including ergo)
    client.on('batch start draft/chathistory', (event: { id: string; type: string; params: string[] }) => {
      this.onBatchStartChathistory?.(conn, event)
    })

    client.on('batch end chathistory', (event: { id: string; type: string; params: string[] }) => {
      this.onBatchEndChathistory?.(conn, event)
    })
    client.on('batch end draft/chathistory', (event: { id: string; type: string; params: string[] }) => {
      this.onBatchEndChathistory?.(conn, event)
    })

    client.on('reconnecting', (event: { attempt: number; max_retries: number; wait: number }) => {
      this.onReconnecting?.(conn, event)
      this.armReconnectWatchdog(conn, config, key, event.wait)
    })

    client.on('close', (maybeErr?: Error | false) => {
      if (this.reconnectWatchdogs.has(key)) {
        this.clearReconnectWatchdog(key)
        process.stderr.write(`smalltalk: reconnect watchdog stood down for ${key} (close; normal retry path)\n`)
      }
      conn.status = 'disconnected'
      this.markDown(key, conn)
      conn.channels.clear()
      clearTimeout(this.stableTimers.get(key))
      this.stableTimers.delete(key)
      // websocket transport passes the last socket error (or `false`) as the
      // close event's argument -- previously discarded entirely, which is why
      // a stuck-registration loop showed as a bare "CLOSE ... never-registered"
      // with zero indication of WHY (2026-08-13 incident).
      if (maybeErr) {
        this.onClientError?.(conn, maybeErr)
      }
      this.onClose?.(conn)
      // Self-heal workaround for an irc-framework gap (2026-08-12/13, root-caused via
      // floppy's recurring connect/disconnect flap): irc-framework's own auto_reconnect
      // only fires if reconnect_attempts > 0 OR (was_connected && safely_registered) --
      // a connection whose VERY FIRST attempt fails/closes before ever registering
      // satisfies neither condition, so the library's own retry logic never kicks in and
      // the connection is abandoned forever regardless of our auto_reconnect config. Force
      // our own retry in exactly that case so a cold-boot registration hang can't strand a
      // bridge permanently. Tested against the real irc-framework shape, 3/3 passing
      // (see connection-pool-fix.patch / test-scratch in bandit's research notes).
      //
      // Gap #2 (2026-08-30 buttermilk, 2026-12-01 bingo): a connection that registered
      // earlier but whose LATER reconnect attempt closes before re-registering is abandoned
      // too (reconnect_attempts resets on socket-open, safely_registered is false), and
      // connectedAt is never reset -- so gate on "we did not ask for this close" instead:
      // pool.disconnect() sets auto_reconnect=false first. Capped exponential backoff so a
      // permanent failure (bad password) cannot hot-loop.
      if (conn.client.options.auto_reconnect !== false && this.connections.get(key) === conn) {
        this.scheduleRetry(key, config)
      }
    })

    client.on('socket close', () => {
      multiline.reset()
      conn.status = 'disconnected'
      // The offline stamp is set on the first drop only (this conn's stamp is
      // seeded from the pool, so a flap's second event or a failed retry never
      // restarts it); it is cleared only by `registered`.
      this.markDown(key, conn)
      conn.channels.clear()
      this.onSocketClose?.(conn)
    })

    // Initiate the connection
    client.connect({
      host: config.host,
      port: config.port,
      nick: config.nick,
      username: config.username ?? config.nick,
      gecos: 'Claude Code smalltalk bridge',
      tls: config.tls ?? false,
      auto_reconnect: true,
      auto_reconnect_wait: 3000,
      auto_reconnect_max_retries: 999,
      message_max_length: 4096,
      ...(config.websocket ? { transport: wsTransport } : {}),
      ...(config.username && config.password
        ? { account: { account: config.username, password: config.password } }
        : {}),
    })

  }

  /**
   * Ask the server which channels WE are actually in, via `WHOIS <own nick>` ->
   * numeric 319 (RPL_WHOISCHANNELS). Resolves with the raw, space-separated,
   * still-prefixed channel string (e.g. `"#public @#dexter #general"`), or
   * `null` if the server told us nothing in time.
   *
   * WHY: JOIN echoes are not a reliable source of truth. Ergo with `always-on`
   * sends no JOIN echo to a client that is already a member, so a client that
   * rebuilds membership purely from echoes believes it is in zero channels
   * forever after a restart (doctor, 2026-08-15). The server always knows.
   *
   * irc-framework already parses 319 into the `channels` field of the `whois`
   * event and emits it on 318 (RPL_ENDOFWHOIS), so no raw-numeric handler is
   * needed here — but `client.whois()`'s own callback never fires (and leaks its
   * listener) if 318 never arrives, hence this bounded version.
   *
   * Never rejects and never blocks anything: a timeout resolves `null`, which
   * callers must treat as "learned nothing", NOT as "in no channels".
   */
  whoisOwnChannels(conn: Connection, timeoutMs = 10_000): Promise<string | null> {
    return new Promise((resolve) => {
      // the nick the server knows us by (ergo may have forced another one than configured)
      const nick = conn.client.user?.nick || conn.config.nick
      let settled = false

      const finish = (value: string | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        conn.client.removeListener('whois', onWhois)
        resolve(value)
      }

      const onWhois = (event: { nick?: string; channels?: string }) => {
        if (sameNick(event?.nick, nick)) finish(event.channels ?? null)
      }

      const timer = setTimeout(() => finish(null), timeoutMs)
      conn.client.on('whois', onWhois)
      try {
        conn.client.raw(`WHOIS ${nick}`)
      } catch {
        finish(null)
      }
    })
  }

  // Drop the dead conn from the pool and retry with capped backoff. Shared by the
  // `close` handler and the reconnect watchdog.
  private scheduleRetry(key: string, config: ConnectionConfig): void {
    this.connections.delete(key)
    const attempt = this.retryAttempts.get(key) ?? 0
    this.retryAttempts.set(key, attempt + 1)
    this.retryConfigs.set(key, config)
    this.retryTimers.set(key, setTimeout(() => {
      this.retryTimers.delete(key)
      this.retryConfigs.delete(key)
      this.connect(config).catch(() => {})
    }, reconnectDelayMs(attempt, this.retryBaseMs)))
  }

  private clearReconnectWatchdog(key: string): void {
    clearTimeout(this.reconnectWatchdogs.get(key))
    this.reconnectWatchdogs.delete(key)
  }

  private armReconnectWatchdog(conn: Connection, config: ConnectionConfig, key: string, waitMs: number): void {
    this.clearReconnectWatchdog(key)
    const ms = this.reconnectWatchdogMs ?? 3 * (waitMs || 3000) + 15_000
    this.reconnectWatchdogs.set(key, setTimeout(() => {
      this.reconnectWatchdogs.delete(key)
      if (this.connections.get(key) !== conn || conn.status === 'connected') return
      process.stderr.write(`smalltalk: reconnect watchdog fired for ${key} (no registered/close ${ms}ms after reconnecting); forcing retry\n`)
      conn.status = 'disconnected'
      this.markDown(key, conn)
      conn.channels.clear()
      // Detach BEFORE quit/end so they cannot re-enter the close handler (double retry).
      try { conn.client.removeAllListeners() } catch { /* best-effort */ }
      try { conn.client.quit() } catch { /* socket may be gone */ }
      try { (conn.client as any).end?.() } catch { /* ditto */ }
      this.scheduleRetry(key, config)
    }, ms))
  }

  private markDown(key: string, conn: Connection): void {
    if (conn.disconnectedAt === null) conn.disconnectedAt = new Date()
    if (!this.lastDownAt.has(key)) this.lastDownAt.set(key, conn.disconnectedAt)
  }

  // Intentional disconnect: the link is gone on purpose, drop its history.
  private forgetHistory(key: string): void {
    this.lastDownAt.delete(key)
    this.everConnected.delete(key)
    this.retryConfigs.delete(key)
  }

  /** Links currently waiting on a backoff retry timer (absent from getAll()). */
  getPendingRetries(): { config: ConnectionConfig; disconnectedAt: Date | null; wasConnected: boolean }[] {
    return Array.from(this.retryConfigs, ([key, config]) => ({
      config,
      disconnectedAt: this.lastDownAt.get(key) ?? null,
      wasConnected: this.everConnected.has(key),
    }))
  }

  async disconnect(host: string): Promise<void> {
    const key = resolveKey(this.connections, host)
    if (!key) {
      // Only a pending backoff retry exists: cancel it instead of throwing.
      const pending = resolveKey(this.retryTimers, host)
      if (pending) {
        clearTimeout(this.retryTimers.get(pending))
        this.clearReconnectWatchdog(pending)
        this.retryTimers.delete(pending)
        this.retryAttempts.delete(pending)
        this.forgetHistory(pending)
        return
      }
      throw new Error(`no connection to ${host}`)
    }
    clearTimeout(this.retryTimers.get(key))
    this.retryTimers.delete(key)
    this.clearReconnectWatchdog(key)
    clearTimeout(this.stableTimers.get(key))
    this.stableTimers.delete(key)
    this.retryAttempts.delete(key)
    this.forgetHistory(key)
    const conn = this.connections.get(key)!
    if (!conn) {
      throw new Error(`no connection to ${host}`)
    }

    // Bug #1: disable auto_reconnect before quitting to prevent zombie reconnects
    try {
      conn.client.options.auto_reconnect = false
    } catch {}

    try {
      conn.client.quit('disconnect requested')
    } catch {}

    // Give the client a moment to send QUIT before destroying the socket
    await new Promise(r => setTimeout(r, 500))

    conn.client.removeAllListeners()
    // A close/socket close emitted during the QUIT wait above re-stamps the
    // offline history via markDown(); nothing would clear it, since no retry
    // or `registered` follows an intentional disconnect. Forget it again.
    this.forgetHistory(key)
    try {
      ;(conn.client as any).end?.()
    } catch {}

    conn.status = 'disconnected'
    this.connections.delete(key)

    // If this was primary, promote next available
    if (this.primaryHost === key) {
      const next = this.connections.keys().next()
      this.primaryHost = next.done ? null : next.value
    }
  }

  resolve(server?: string): Connection {
    if (server === undefined || server === null || server === '') {
      // Return primary
      if (this.primaryHost === null) {
        throw new Error('no IRC server connected — call connect first or set IRC_HOST/IRC_NICK/IRC_PASSWORD env vars')
      }
      const conn = this.connections.get(this.primaryHost)
      if (!conn) {
        throw new Error('primary server connection lost')
      }
      // Bug #2: don't return dead connections silently
      if (conn.status !== 'connected') {
        throw new Error(`primary connection is not ready (status: ${conn.status})`)
      }
      return conn
    }

    const key = resolveKey(this.connections, server)
    if (!key) {
      const available = Array.from(this.connections.keys()).join(', ') || 'none'
      throw new Error(`no connection to server "${server}" (available: ${available})`)
    }
    const conn = this.connections.get(key)!
    // Bug #2: don't return dead connections silently
    if (conn.status !== 'connected') {
      throw new Error(`connection to ${server} is not ready (status: ${conn.status})`)
    }
    return conn
  }

  setPrimary(host: string): void {
    const key = resolveKey(this.connections, host)
    if (!key) {
      throw new Error(`no connection to ${host}`)
    }
    this.primaryHost = key
  }

  getPrimary(): Connection | null {
    if (this.primaryHost === null) return null
    return this.connections.get(this.primaryHost) ?? null
  }

  getAll(): Connection[] {
    return Array.from(this.connections.values())
  }

  getStatus(): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [key, conn] of this.connections) {
      result[key] = conn.status
    }
    return result
  }

  size(): number {
    return this.connections.size
  }
}
