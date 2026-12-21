// A tiny scripted IRC server for driving the real plugin (server.ts over MCP stdio) in bun test.
// Speaks just enough for irc-framework: CAP LS/REQ, SASL PLAIN, 001/005/376, JOIN echo + NAMES,
// MODE (324), NAMES (353/366), WHOIS (311/319/318), PING. Like ergo with force-nick-equals-account,
// it registers the client under `forcedNick` whatever NICK it sent (Talk/ergo: "Chilli" -> "chilli").
import * as net from 'net'
import { spawn, type ChildProcess } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Chan = { modes: string; members: string[] }

export class FakeIrcd {
  server: net.Server
  port = 0
  sock: net.Socket | null = null
  lines: string[] = []           // every line received from the client
  chans = new Map<string, Chan>() // lowercased name -> state; the client is a member iff its nick is in members
  echoJoin = true                 // false: the client's JOIN is applied but never echoed (no JOIN line at all)
  capLs = 'sasl server-time message-tags batch account-tag'  // advertised in CAP LS
  /** DMs to the client kept as server history: answered to CHATHISTORY TARGETS / LATEST. */
  history: Array<{ nick: string; ts: string; msgid: string; text: string; tags?: string }> = []
  /** Channel/DM lines answered to CHATHISTORY AROUND <target> msgid=<id> <limit> (`from` sent it to `to`). */
  aroundHistory: Array<{ from: string; to: string; ts: string; msgid: string; text: string }> = []
  /** true: AROUND is refused like ergo does on a storage error: `FAIL CHATHISTORY MESSAGE_ERROR AROUND :…` (no target) */
  aroundFail = false
  /** Awaited before a CHATHISTORY query is answered (gets the query line minus the command). */
  beforeHistory: ((query: string) => void | Promise<void>) | null = null
  private buf = ''
  private batchSeq = 0
  private historyQueues = new WeakMap<net.Socket, Promise<void>>()

  constructor(public forcedNick: string) {
    this.server = net.createServer((s) => this.accept(s))
  }

  async listen(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()))
    this.port = (this.server.address() as net.AddressInfo).port
  }

  close() { this.sock?.destroy(); this.server.close() }

  send(l: string) { this.sock?.write(l + '\r\n') }

  /** A channel the client is in server-side (no JOIN line sent: like always-on / a server-side join). */
  addMember(ch: string, modes: string, others: string[]) {
    this.chans.set(ch.toLowerCase(), { modes, members: [this.forcedNick, ...others] })
  }

  count(re: RegExp): number { return this.lines.filter((l) => re.test(l)).length }

  async waitFor(re: RegExp, ms = 8000): Promise<string> {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const hit = this.lines.find((l) => re.test(l))
      if (hit) return hit
      await sleep(25)
    }
    throw new Error(`fake ircd: timed out waiting for ${re}; last: ${this.lines.slice(-6).join(' | ')}`)
  }

  private accept(s: net.Socket) {
    this.sock = s
    s.on('data', (d) => {
      this.buf += d.toString()
      const parts = this.buf.split(/\r?\n/); this.buf = parts.pop() ?? ''
      for (const l of parts) if (l) { this.lines.push(l); this.handle(l) }
    })
    s.on('error', () => {})
  }

  private names(ch: string) {
    const c = this.chans.get(ch.toLowerCase())
    if (c) this.send(`:fake 353 ${this.forcedNick} = ${ch} :${c.members.join(' ')}`)
    this.send(`:fake 366 ${this.forcedNick} ${ch} :End of /NAMES list`)
  }

  private handle(l: string) {
    const me = this.forcedNick
    const [cmd, ...rest] = l.split(' ')
    const arg = (rest[0] ?? '').replace(/^:/, '')
    switch (cmd.toUpperCase()) {
      case 'CAP':
        if (rest[0] === 'LS') this.send(`:fake CAP * LS :${this.capLs}`)
        else if (rest[0] === 'REQ') this.send(`:fake CAP * ACK ${rest.slice(1).join(' ')}`)
        else if (rest[0] === 'END') {
          this.send(`:fake 001 ${me} :Welcome ${me}`)
          this.send(`:fake 005 ${me} CHANTYPES=# CASEMAPPING=ascii :are supported`)
          this.send(`:fake 376 ${me} :End of MOTD`)
        }
        break
      case 'AUTHENTICATE':
        if (arg === 'PLAIN') this.send('AUTHENTICATE +')
        else { this.send(`:fake 900 ${me} ${me}!u@h ${me} :You are now logged in`); this.send(`:fake 903 ${me} :SASL ok`) }
        break
      case 'PING': this.send(`:fake PONG fake :${arg}`); break
      case 'JOIN': {
        for (const ch of arg.split(',')) {
          const c = this.chans.get(ch.toLowerCase()) ?? { modes: '+nt', members: [] }
          if (!c.members.includes(me)) c.members.push(me)
          this.chans.set(ch.toLowerCase(), c)
          if (this.echoJoin) { this.send(`:${me}!u@fake JOIN ${ch}`); this.names(ch) }
        }
        break
      }
      case 'PART': {
        const c = this.chans.get(arg.toLowerCase())
        if (c) c.members = c.members.filter((m) => m !== me)
        this.send(`:${me}!u@fake PART ${arg}`)
        break
      }
      case 'MODE':
        if (arg.startsWith('#') && rest.length === 1) {
          const c = this.chans.get(arg.toLowerCase())
          if (c) this.send(`:fake 324 ${me} ${arg} ${c.modes}`)
          else this.send(`:fake 403 ${me} ${arg} :No such channel`)
        }
        break
      case 'NAMES': this.names(arg); break
      // answered strictly in request order per connection, like ergo (beforeHistory = per-query
      // delay), on the socket that asked: an answer to a dropped connection is lost, as in reality
      case 'CHATHISTORY': {
        const s = this.sock
        if (!s) break
        this.historyQueues.set(s, (this.historyQueues.get(s) ?? Promise.resolve()).then(() => this.chathistory(rest, s)))
        break
      }
      case 'WHOIS': {
        const mine = [...this.chans.entries()].filter(([, c]) => c.members.includes(me)).map(([n]) => n)
        this.send(`:fake 311 ${me} ${me} u fake * :real`)
        if (mine.length) this.send(`:fake 319 ${me} ${me} :${mine.join(' ')}`)
        this.send(`:fake 318 ${me} ${me} :End of /WHOIS list`)
        break
      }
    }
  }

  private async chathistory(rest: string[], sock: net.Socket) {
    const send = (l: string) => { if (!sock.destroyed) sock.write(l + '\r\n') }
    // Minimal ergo-like answers for DMs: TARGETS timestamp=<a> timestamp=<b> <limit> (correspondents
    // active after a, oldest-active first) and LATEST <nick> timestamp=<since> <limit> (newest after since).
    await this.beforeHistory?.(rest.join(' '))
    const at = (a = '') => (a === '*' ? -Infinity : Date.parse(a.replace(/^timestamp=/, '')))
    const byTs = (a: { ts: string }, b: { ts: string }) => Date.parse(a.ts) - Date.parse(b.ts)
    const id = `h${++this.batchSeq}`
    const sub = (rest[0] ?? '').toUpperCase()
    if (sub === 'TARGETS') {
      const latest = new Map<string, string>()
      for (const m of [...this.history].sort(byTs)) if (at(m.ts) > at(rest[1])) latest.set(m.nick, m.ts)
      const rows = [...latest].sort((a, b) => Date.parse(a[1]) - Date.parse(b[1])).slice(0, Number(rest[3]))
      send(`:fake BATCH +${id} draft/chathistory-targets`)
      for (const [n, t] of rows) send(`@batch=${id} :fake CHATHISTORY TARGETS ${n} ${t}`)
      send(`:fake BATCH -${id}`)
    } else if (sub === 'LATEST') {
      const nick = (rest[1] ?? '').toLowerCase()
      const rows = this.history.filter((m) => m.nick.toLowerCase() === nick && at(m.ts) > at(rest[2])).sort(byTs).slice(-Number(rest[3]))
      send(`:fake BATCH +${id} chathistory ${rest[1]}`)
      for (const m of rows) send(`@batch=${id};time=${m.ts};msgid=${m.msgid}${m.tags ? ';' + m.tags : ''} :${m.nick}!u@h PRIVMSG ${this.forcedNick} :${m.text}`)
      send(`:fake BATCH -${id}`)
    } else if (sub === 'AROUND') {
      if (this.aroundFail) { send(`:fake FAIL CHATHISTORY MESSAGE_ERROR AROUND :Messages could not be retrieved`); return }
      // ergo-like: starts one line BEFORE the selector, so the hit is not necessarily first
      const i = this.aroundHistory.findIndex((m) => `msgid=${m.msgid}` === rest[2])
      const rows = i < 0 ? [] : this.aroundHistory.slice(Math.max(0, i - 1), Math.max(0, i - 1) + Number(rest[3]))
      send(`:fake BATCH +${id} chathistory ${rest[1]}`)
      for (const m of rows) send(`@batch=${id};time=${m.ts};msgid=${m.msgid} :${m.from}!u@h PRIVMSG ${m.to} :${m.text}`)
      send(`:fake BATCH -${id}`)
    }
  }
}

export type Plugin = {
  proc: ChildProcess
  /** The plugin's HOME (temp dir) — state files live under it. */
  home: string
  notes: any[]
  err: () => string
  call: (name: string, args?: Record<string, unknown>) => Promise<any>
  stop: () => Promise<void>
  init: Promise<any>  // the MCP initialize reply (serverInfo, instructions)
}

// Temp HOMEs made here outlive a plugin's stop() on purpose (a restart reuses the same HOME via
// extra.HOME), so they are removed once, after all tests — by tests/cleanup-preload.ts
// (bun test fires neither 'exit' nor 'beforeExit', measured 2026-12-19).
const tempHomes: string[] = []
export function removeTempHomes() {
  for (const d of tempHomes.splice(0)) rmSync(d, { recursive: true, force: true })
}

/** The real plugin (server.ts) over MCP stdio, HOME in a temp dir, collecting channel notifications. */
export function startPlugin(port: number, nick: string, extra: Record<string, string> = {}): Plugin {
  let home = extra.HOME  // extra.HOME: reuse (a restart)
  if (!home) { home = mkdtempSync(join(tmpdir(), 'stc-joins-')); tempHomes.push(home) }
  const proc = spawn('bun', ['run', join(import.meta.dir, '..', 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: home,
      IRC_NICK: nick, IRC_USERNAME: nick.toLowerCase(), IRC_PASSWORD: 'x',
      IRC_HOST: '127.0.0.1', IRC_PORT: String(port), IRC_TLS: 'false',
      IRC_CHANNELS: '#general', IRC_TYPING: 'false',
      SMALLTALK_HUMAN_ACCOUNTS: 'jedrzej', HANZA_OPERATOR_ACCOUNTS: '',
      HANZA_KEYRING_URL: 'http://127.0.0.1:9',
      ...extra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const notes: any[] = []
  const replies = new Map<number, (v: any) => void>()
  let buf = '', errBuf = '', id = 1
  proc.stdout!.on('data', (d: Buffer) => {
    buf += d.toString(); const ls = buf.split('\n'); buf = ls.pop() ?? ''
    for (const l of ls) {
      let j: any
      try { j = JSON.parse(l) } catch { continue }
      if (j.method === 'notifications/claude/channel') notes.push(j.params)
      else if (j.id !== undefined && replies.has(j.id)) { replies.get(j.id)!(j); replies.delete(j.id) }
    }
  })
  proc.stderr!.on('data', (d: Buffer) => { errBuf += d.toString() })
  const rpc = (method: string, params: unknown) => new Promise<any>((r) => {
    const n = id++
    replies.set(n, r)
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
  })
  const init = rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  return {
    proc, home, notes, err: () => errBuf, init,
    call: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    stop: () => new Promise<void>((r) => { proc.on('close', () => r()); proc.kill('SIGTERM'); setTimeout(r, 2000) }),
  }
}
