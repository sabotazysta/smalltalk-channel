#!/usr/bin/env bun
/**
 * DM replay after a restart, against a live ergo (config/ergo/ircd.ci.yaml, oper admin / ci-oper-2024!).
 *
 *   docker run -d --rm --name stc-ergo -p 127.0.0.1:6667:6667 \
 *     --mount type=bind,src=$PWD/config/ergo/ircd.ci.yaml,dst=/ircd/ircd.yaml,readonly ghcr.io/ergochat/ergo:stable
 *   bun run tests/dm-replay.integration.ts        # ERGO_HOST / ERGO_PORT to point elsewhere
 *
 * The plugin's account (ragent) is always-on, like the fleet's: a DM sent while the plugin is down
 * gets `301 User is currently disconnected` and is stored in history (AutoreplayMissed off).
 * Through the real plugin over MCP stdio, with ONE HOME kept across restarts (state file):
 *   1. first run: a DM stored BEFORE the plugin ever ran is NOT replayed (no flood); state file 0600
 *   2. a live DM is delivered once, not marked replayed
 *   3. DMs sent while the plugin is down are delivered after the restart, once, in order, with
 *      meta.replayed=true and the [missed while offline] prefix; the live DM is not repeated
 *   4. two more restarts with no new DMs deliver nothing (no duplicates)
 *   5. single writer: a second plugin process on the same HOME finds the state locked and does not
 *      replay; when the MCP client closes the first one's stdin it exits (no orphan) and frees the lock
 */

import { spawn } from 'child_process'
import { mkdtempSync, readFileSync, statSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as net from 'net'

const HOST = process.env.ERGO_HOST ?? '127.0.0.1'
const PORT = parseInt(process.env.ERGO_PORT ?? '6667', 10)
const SERVER_PATH = join(import.meta.dir, '../src/server.ts')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// fresh accounts per run: ergo keeps registrations (and the agent's DM history) across runs
const RUN = Math.random().toString(36).slice(2, 7)
const AGENT = `ragent${RUN}`, SENDER = `rsend${RUN}`
const pass = (n: string) => `${n}-dm-replay-1!`

/** Minimal raw IRC client; SASL PLAIN when sasl is set. */
class Raw {
  sock: net.Socket
  lines: string[] = []
  private buf = ''
  constructor(private nick: string, private sasl: boolean) {
    this.sock = net.connect(PORT, HOST)
    this.sock.on('data', (d) => {
      this.buf += d.toString()
      const parts = this.buf.split('\r\n'); this.buf = parts.pop() ?? ''
      for (const l of parts) {
        this.lines.push(l)
        if (l.startsWith('PING')) this.send(l.replace('PING', 'PONG'))
        if (this.sasl && / CAP \S+ ACK :?sasl/.test(l)) this.send('AUTHENTICATE PLAIN')
        if (this.sasl && /(^| )AUTHENTICATE \+$/.test(l)) this.send('AUTHENTICATE ' + Buffer.from(`${nick}\0${nick}\0${pass(nick)}`).toString('base64'))
        if (this.sasl && / 90[34] /.test(l)) this.send('CAP END')
      }
    })
  }
  send(l: string) { this.sock.write(l + '\r\n') }
  async register(): Promise<void> {
    if (this.sasl) this.send('CAP REQ :sasl')
    this.send(`NICK ${this.nick}`); this.send(`USER ${this.nick} 0 * :${this.nick}`)
    await this.waitFor(/ 001 /)
  }
  async waitFor(re: RegExp, ms = 8000): Promise<string> {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const hit = this.lines.find((l) => re.test(l))
      if (hit) return hit
      await sleep(50)
    }
    throw new Error(`${this.nick}: timed out waiting for ${re}; last: ${this.lines.slice(-5).join(' | ')}`)
  }
  close() { this.send('QUIT'); this.sock.end() }
}

let passed = 0, failed = 0
function ok(name: string, cond: boolean, detail = '') {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${!cond && detail ? ': ' + detail : ''}`)
  cond ? passed++ : failed++
}

const HOME = mkdtempSync(join(tmpdir(), 'stc-dmreplay-'))
const CONN_LOG = join(HOME, 'workspace', '.irc-connection-events.log')
const STATE = join(HOME, '.claude', 'channels', 'smalltalk', 'dm-replay.json')
const lockedRuns = () => existsSync(CONN_LOG) ? readFileSync(CONN_LOG, 'utf8').split('\n').filter((l) => l.includes(' DM_REPLAY_LOCKED ')) : []
const replayRuns = () => existsSync(CONN_LOG) ? readFileSync(CONN_LOG, 'utf8').split('\n').filter((l) => l.includes(' DM_REPLAY ')) : []

async function main() {
  const op = new Raw(`rsetup${RUN}`, false)
  await op.register()
  op.send('OPER admin ci-oper-2024!'); await op.waitFor(/ 381 /)
  for (const n of [AGENT, SENDER]) { op.send(`PRIVMSG NickServ :SAREGISTER ${n} ${pass(n)}`); await sleep(300) }
  op.close()

  // the agent's account is always-on (fleet setting)
  const a = new Raw(AGENT, true); await a.register()
  a.send('PRIVMSG NickServ :SET always-on true')
  await a.waitFor(/your client is always-on/i)
  a.close(); await sleep(1000)

  const sender = new Raw(SENDER, true); await sender.register()
  const dmOffline = async (text: string) => {
    const before = sender.lines.length
    sender.send(`PRIVMSG ${AGENT} :${text}`)
    const end = Date.now() + 5000
    while (Date.now() < end && !sender.lines.slice(before).some((l) => / 301 /.test(l))) await sleep(50)
    return sender.lines.slice(before).some((l) => / 301 /.test(l))
  }

  // ---- 1. first run: old history is not replayed ------------------------------------------------
  ok('a DM before the first run hits the always-on path (301)', await dmOffline('stored before the first run'))
  await sleep(1500)
  let p = await startPlugin(1)
  ok('first run: nothing replayed', !p.notes.some((n) => String(n.content).includes('stored before the first run')), JSON.stringify(p.notes))
  ok('state file written, mode 0600', existsSync(STATE) && (statSync(STATE).mode & 0o777) === 0o600)
  ok('connection log: firstRun=true', /firstRun=true/.test(replayRuns().at(-1) ?? ''), replayRuns().at(-1))

  // ---- 2. live DM --------------------------------------------------------------------------------
  sender.send(`PRIVMSG ${AGENT} :live while online`)
  await sleep(1500)
  let live = p.notes.filter((n) => String(n.content).includes('live while online'))
  ok('live DM delivered once, not replayed', live.length === 1 && live[0].meta?.replayed === undefined && live[0].content === `[DM from ${SENDER}]: live while online`, JSON.stringify(live))
  await p.stop(); await sleep(1500)

  // ---- 3. DMs while down -------------------------------------------------------------------------
  ok('DM 1 while down: 301', await dmOffline('missed one'))
  ok('DM 2 while down: 301', await dmOffline('missed two'))
  p = await startPlugin(2)
  const dms = p.notes.filter((n) => n.meta?.channel === 'dm')
  ok('both missed DMs delivered, in order, nothing else',
    dms.length === 2 && String(dms[0].content).includes('missed one') && String(dms[1].content).includes('missed two'), JSON.stringify(dms))
  ok('replayed: prefix, meta.replayed=true, high, sender meta',
    dms.every((n) => n.content.startsWith(`[missed while offline] [DM from ${SENDER}]: `) && n.meta?.replayed === 'true' && n.meta?.priority === 'high' && n.meta?.nick === SENDER && n.meta?.account === SENDER),
    JSON.stringify(dms))
  ok('the live DM was not repeated', !p.notes.some((n) => String(n.content).includes('live while online')))
  ok('the pre-first-run DM is still not replayed', !p.notes.some((n) => String(n.content).includes('stored before the first run')))
  await p.stop(); await sleep(1500)

  // ---- 4. restart twice: no duplicates -----------------------------------------------------------
  for (const i of [3, 4]) {
    p = await startPlugin(i)
    const again = p.notes.filter((n) => n.meta?.channel === 'dm')
    ok(`restart ${i - 2} with no new DMs: nothing delivered`, again.length === 0, JSON.stringify(again))
    await p.stop(); await sleep(1500)
  }

  // ---- 5. single writer + exit on stdin EOF ------------------------------------------------------
  const p1 = await startPlugin(5)
  const lockFile = STATE + '.lock'
  ok('the running plugin holds the lock', existsSync(lockFile) && readFileSync(lockFile, 'utf8').startsWith(`${p1.pid} `), existsSync(lockFile) ? readFileSync(lockFile, 'utf8') : 'no lock file')
  const lockedBefore = lockedRuns().length
  const p2 = await startPlugin(5, false)
  const end = Date.now() + 15_000
  while (lockedRuns().length === lockedBefore && Date.now() < end) await sleep(100)
  ok('a second process on the same HOME finds the state locked and does not replay',
    lockedRuns().length === lockedBefore + 1 && replayRuns().length === 5 && /locked by another plugin process \(pid \d+\)/.test(p2.err()), p2.err().slice(-300))
  const t0 = Date.now()
  p1.closeStdin()
  const exited = await Promise.race([p1.exited.then(() => true), sleep(8000).then(() => false)])
  ok(`stdin EOF: the plugin exits (${Date.now() - t0} ms) and frees the lock`, exited && !existsSync(lockFile), `exited=${exited} lock=${existsSync(lockFile)}`)
  await p2.stop()

  sender.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) { console.log('--- plugin stderr ---\n' + lastErr.split('\n').slice(-30).join('\n')); process.exit(1) }
  process.exit(0)
}

let lastErr = ''
/** The real plugin over MCP stdio (shared HOME); resolves once its DM replay pass `n` has run. */
async function startPlugin(n: number, waitForReplay = true) {
  const proc = spawn('bun', ['run', SERVER_PATH], {
    env: {
      PATH: process.env.PATH ?? '', HOME,
      IRC_NICK: AGENT, IRC_USERNAME: AGENT, IRC_PASSWORD: pass(AGENT),
      IRC_HOST: HOST, IRC_PORT: String(PORT), IRC_TLS: 'false',
      IRC_CHANNELS: '#general', SMALLTALK_HUMAN_ACCOUNTS: '', HANZA_OPERATOR_ACCOUNTS: '',
      HANZA_KEYRING_URL: 'http://127.0.0.1:9',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const notes: any[] = []
  let buf = ''
  proc.stdout.on('data', (d: Buffer) => {
    buf += d.toString(); const ls = buf.split('\n'); buf = ls.pop() ?? ''
    for (const l of ls) { try { const j = JSON.parse(l); if (j.method === 'notifications/claude/channel') notes.push(j.params) } catch {} }
  })
  lastErr = ''
  let err = ''
  proc.stderr.on('data', (d: Buffer) => { lastErr += d.toString(); err += d.toString() })
  const exited = new Promise<void>((r) => proc.on('exit', () => r()))
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n')
  const stop = () => new Promise<void>((r) => { proc.on('close', () => r()); proc.kill('SIGTERM'); setTimeout(r, 3000) })
  const handle = { notes, stop, pid: proc.pid, exited, err: () => err, closeStdin: () => proc.stdin.end() }
  if (!waitForReplay) return handle
  const end = Date.now() + 20_000
  while (replayRuns().length < n && Date.now() < end) await sleep(100)
  if (replayRuns().length < n) throw new Error(`replay pass ${n} never ran; stderr:\n${lastErr}`)
  await sleep(1000)  // let the (async) deliveries flush to stdout
  return handle
}

main().catch((e) => { console.error(e); process.exit(1) })
