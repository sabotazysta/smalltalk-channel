#!/usr/bin/env bun
/**
 * Human tier against a live ergo (config/ergo/ircd.ci.yaml, oper admin / ci-oper-2024!).
 *
 *   docker run -d --rm --name stc-ergo -p 127.0.0.1:6667:6667 \
 *     --mount type=bind,src=$PWD/config/ergo/ircd.ci.yaml,dst=/ircd/ircd.yaml,readonly ghcr.io/ergochat/ergo:stable
 *   bun run tests/human-tier.integration.ts
 *
 * Accounts: hagent (the plugin), hhuman (a human: on HANZA_OPERATOR_ACCOUNTS), hbot (another agent).
 * hhuman is HUMAN (SMALLTALK_HUMAN_ACCOUNTS) but not an operator (HANZA_OPERATOR_ACCOUNTS="").
 * Checks, through the real plugin over MCP stdio:
 *   1. #general: hhuman's line inside a 30 s window rides in the summary, which shows it in
 *      preference to hbot's later line (meta.human true) — no extra notification; with
 *      SMALLTALK_HUMAN_HIGH_SHARED=1 it is HIGH. A human line in a non-shared channel is HIGH.
 *   2. #hgrp: +is, registered with ChanServ by hhuman -> hhuman's line HIGH; hbot's line normal
 *      (agents don't wake each other) with meta.human_group true; hbot's mention of hagent HIGH.
 *   3. #bgrp: +is, registered by hbot -> hbot's line normal, meta.human_group false.
 *   4. A DM from hhuman carries meta.human true, unchanged [DM from ...] content, no [verified-operator].
 * The plugin runs with HOME set to a temp dir: it must never read or write the real
 * ~/.claude/channels/smalltalk (.env, joined-channels.json).
 */

import { spawn } from 'child_process'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as net from 'net'

const HOST = process.env.ERGO_HOST ?? '127.0.0.1'
const PORT = parseInt(process.env.ERGO_PORT ?? '6667', 10)
const SERVER_PATH = join(import.meta.dir, '../src/server.ts')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const pass = (n: string) => `${n}-human-tier-1!`
// fresh group names per run: ergo keeps channel registrations across runs
const RUN = Math.random().toString(36).slice(2, 7)
const HGRP = `#hgrp${RUN}`, BGRP = `#bgrp${RUN}`

/** Minimal raw IRC client; SASL PLAIN when an account is given. */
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

async function makeAccounts(names: string[]) {
  const op = new Raw('hsetup', false)
  await op.register()
  op.send('OPER admin ci-oper-2024!'); await op.waitFor(/ 381 /)
  for (const n of names) { op.send(`PRIVMSG NickServ :SAREGISTER ${n} ${pass(n)}`); await sleep(300) }
  op.close()
}

let passed = 0, failed = 0
function ok(name: string, cond: boolean, detail = '') {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${!cond && detail ? ': ' + detail : ''}`)
  cond ? passed++ : failed++
}

async function main() {
  await makeAccounts(['hagent', 'hhuman', 'hbot'])
  const human = new Raw('hhuman', true); await human.register()
  const bot = new Raw('hbot', true); await bot.register()

  // groups: +i, registered with ChanServ by their creator, the plugin's account invited
  for (const [c, who] of [[HGRP, human], [BGRP, bot]] as const) {
    who.send(`JOIN ${c}`); await who.waitFor(new RegExp(` JOIN :?${c}`))
    who.send(`MODE ${c} +is`)  // like Talk's "Nowa grupa"
    who.send(`PRIVMSG ChanServ :REGISTER ${c}`); await who.waitFor(new RegExp(`NOTICE \\S+ :Channel ${c} successfully registered`))
  }
  // the agent hbot is a member of the human's group too (it speaks there below)
  human.send(`INVITE hbot ${HGRP}`); await bot.waitFor(new RegExp(` INVITE hbot :?${HGRP}`))
  bot.send(`JOIN ${HGRP}`); await bot.waitFor(new RegExp(` JOIN :?${HGRP}`))
  human.send('JOIN #general'); bot.send('JOIN #general')

  // the human is a member of the agent's group too (a human line outside #general/#dev)
  bot.send(`INVITE hhuman ${BGRP}`); await human.waitFor(new RegExp(` INVITE hhuman :?${BGRP}`))
  human.send(`JOIN ${BGRP}`); await human.waitFor(new RegExp(` JOIN :?${BGRP}`))

  // ---- phase 1: defaults (SMALLTALK_HUMAN_HIGH_SHARED off) --------------------------------
  // hhuman is HUMAN (priority) but NOT an operator: HANZA_OPERATOR_ACCOUNTS="" -> no [verified-operator]
  let p = startPlugin({})
  // invite the plugin once it is online (an INVITE to an absent nick fails); it auto-joins and
  // learns +i from its own MODE query
  await human.waitFor(/:hagent!\S+ JOIN :?#general/, 15000)
  human.send(`INVITE hagent ${HGRP}`); bot.send(`INVITE hagent ${BGRP}`)
  await human.waitFor(new RegExp(`:hagent!\\S+ JOIN :?${HGRP}`), 8000)
  await bot.waitFor(new RegExp(`:hagent!\\S+ JOIN :?${BGRP}`), 8000)
  await sleep(2000)

  // #general: an agent line opens the 30 s window (sent at once), then human + agent lines are buffered
  bot.send('PRIVMSG #general :bot opens the window')
  await sleep(500)
  human.send('PRIVMSG #general :human line in general')
  await sleep(300)
  bot.send('PRIVMSG #general :bot line in general')
  // groups: agent lines throttled (first line in a channel goes out at once, normal), human lines high
  bot.send(`PRIVMSG ${HGRP} :bot line in a human group`)
  await sleep(300)
  bot.send(`PRIVMSG ${HGRP} :hagent: bot mentions the agent`)
  human.send(`PRIVMSG ${HGRP} :human line in a human group`)
  bot.send(`PRIVMSG ${BGRP} :bot line in a bot group`)
  await sleep(300)
  human.send(`PRIVMSG ${BGRP} :human line in a bot group`)
  human.send('PRIVMSG hagent :human dm')
  console.log('  (waiting for the 30 s #general summary)')
  await sleep(33_000)

  if (process.env.DEBUG_NOTES) console.log(JSON.stringify(p.notes, null, 1))
  let find = (s: string) => p.notes.find((n) => String(n.content).includes(s))
  const inGeneral = p.notes.filter((n) => n.meta?.channel?.toLowerCase() === '#general')
  ok('#general: one immediate line + one summary, no extra notification for the human line',
    inGeneral.length === 2, JSON.stringify(inGeneral.map((n) => n.content)))
  const sum = find('messages in #general')
  ok('shared channel, flag off: the summary shows the human line, normal priority',
    sum?.meta?.priority === 'normal' && String(sum?.content).startsWith('[2 messages in #general — human hhuman: "human line in general"]'), JSON.stringify(sum))
  ok('summary meta: human=true, account=hhuman, shared_channel=true',
    sum?.meta?.human === 'true' && sum?.meta?.account === 'hhuman' && sum?.meta?.shared_channel === 'true', JSON.stringify(sum?.meta))
  const hg = find('human line in a human group')
  ok('human line in a human-founded group is high', hg?.meta?.priority === 'high' && String(hg?.content).includes(`[HUMAN] [${HGRP}] <hhuman>`) && hg?.meta?.human_group === 'true', JSON.stringify(hg))
  const g = find('bot line in a human group')
  ok('agent line in a human-founded group is NOT high (throttled), human_group=true', g?.meta?.priority === 'normal' && g?.meta?.human_group === 'true', JSON.stringify(g))
  const gm = find('bot mentions the agent')
  ok('a mention in that group is still high', gm?.meta?.priority === 'high' && String(gm?.content).includes('[MENTION]'), JSON.stringify(gm))
  const hb = find('human line in a bot group')
  ok('human line outside the shared channels is high', hb?.meta?.priority === 'high' && String(hb?.content).includes(`[HUMAN] [${BGRP}] <hhuman>`), JSON.stringify(hb))
  const bg = find('bot line in a bot group')
  ok('a line in an agent-founded group stays normal', bg?.meta?.priority === 'normal' && bg?.meta?.human_group === 'false', JSON.stringify(bg))
  const dm = find('human dm')
  ok('DM high, content unchanged, meta.human=true', dm?.meta?.priority === 'high' && dm?.content === '[DM from hhuman]: human dm' && dm?.meta?.human === 'true', JSON.stringify(dm))
  ok('HUMAN is not OPERATOR: no [verified-operator] anywhere', !p.notes.some((n) => String(n.content).includes('[verified-operator]')), JSON.stringify(p.notes.map((n) => n.content)))
  await p.stop()

  // ---- phase 2: SMALLTALK_HUMAN_HIGH_SHARED=1 ------------------------------------------------
  human.lines = []
  p = startPlugin({ SMALLTALK_HUMAN_HIGH_SHARED: '1' })
  await human.waitFor(/:hagent!\S+ JOIN :?#general/, 15000)
  await sleep(1500)
  human.send('PRIVMSG #general :human line with the flag on')
  await sleep(2000)
  find = (s: string) => p.notes.find((n) => String(n.content).includes(s))
  const on = find('human line with the flag on')
  ok('shared channel, flag on: human line is high', on?.meta?.priority === 'high' && String(on?.content).includes('[HUMAN] [#general] <hhuman>') && on?.meta?.shared_channel === 'true', JSON.stringify(on))
  await p.stop()

  human.close(); bot.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) { console.log('--- plugin stderr ---\n' + lastErr.split('\n').slice(-30).join('\n')); process.exit(1) }
  process.exit(0)
}

let lastErr = ''
/** The real plugin over MCP stdio, HOME in a temp dir, collecting channel notifications. */
function startPlugin(extra: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), 'stc-human-'))
  const proc = spawn('bun', ['run', SERVER_PATH], {
    env: {
      PATH: process.env.PATH ?? '', HOME: home,
      IRC_NICK: 'hagent', IRC_USERNAME: 'hagent', IRC_PASSWORD: pass('hagent'),
      IRC_HOST: HOST, IRC_PORT: String(PORT), IRC_TLS: 'false',
      IRC_CHANNELS: '#general', SMALLTALK_HUMAN_ACCOUNTS: 'hhuman', HANZA_OPERATOR_ACCOUNTS: '',
      HANZA_KEYRING_URL: 'http://127.0.0.1:9',
      ...extra,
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
  proc.stderr.on('data', (d: Buffer) => { lastErr += d.toString() })
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n')
  const stop = () => new Promise<void>((r) => { proc.on('close', () => r()); proc.kill('SIGTERM'); setTimeout(r, 3000) })
  return { notes, stop }
}

main().catch((e) => { console.error(e); process.exit(1) })
