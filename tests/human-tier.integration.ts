#!/usr/bin/env bun
/**
 * Human tier against a live ergo (config/ergo/ircd.ci.yaml, oper admin / ci-oper-2024!).
 *
 *   docker run -d --rm --name stc-ergo -p 127.0.0.1:6667:6667 \
 *     --mount type=bind,src=$PWD/config/ergo/ircd.ci.yaml,dst=/ircd/ircd.yaml,readonly ghcr.io/ergochat/ergo:stable
 *   bun run tests/human-tier.integration.ts
 *
 * Accounts: hagent (the plugin), hhuman (a human: on HANZA_OPERATOR_ACCOUNTS), hbot (another agent).
 * Checks, through the real plugin over MCP stdio:
 *   1. #general: hhuman then hbot within 30 s -> hhuman's line is HIGH at once ([HUMAN], meta.human
 *      true, meta.account), hbot's line is the normal throttled summary (meta.human false).
 *   2. #hgrp: +is, registered with ChanServ by hhuman -> hbot's line is HIGH ([HUMAN-GROUP]).
 *   3. #bgrp: +is, registered by hbot -> hbot's line stays normal.
 *   4. A DM from hhuman carries meta.human true, unchanged [DM from ...] content.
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

  const home = mkdtempSync(join(tmpdir(), 'stc-human-'))
  const proc = spawn('bun', ['run', SERVER_PATH], {
    env: {
      PATH: process.env.PATH ?? '', HOME: home,
      IRC_NICK: 'hagent', IRC_USERNAME: 'hagent', IRC_PASSWORD: pass('hagent'),
      IRC_HOST: HOST, IRC_PORT: String(PORT), IRC_TLS: 'false',
      IRC_CHANNELS: '#general', HANZA_OPERATOR_ACCOUNTS: 'hhuman',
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
  let err = ''
  proc.stderr.on('data', (d: Buffer) => { err += d.toString() })
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n')

  // invite the plugin once it is online (an INVITE to an absent nick fails); it auto-joins and
  // learns +i from its own MODE query
  await human.waitFor(/:hagent!\S+ JOIN :?#general/, 15000)
  human.send(`INVITE hagent ${HGRP}`); bot.send(`INVITE hagent ${BGRP}`)
  await human.waitFor(new RegExp(`:hagent!\\S+ JOIN :?${HGRP}`), 8000)
  await bot.waitFor(new RegExp(`:hagent!\\S+ JOIN :?${BGRP}`), 8000)
  await sleep(2000)

  
  human.send('PRIVMSG #general :human line in general')
  await sleep(300)
  bot.send('PRIVMSG #general :bot line in general')
  bot.send(`PRIVMSG ${HGRP} :bot line in a human group`)
  bot.send(`PRIVMSG ${BGRP} :bot line in a bot group`)
  human.send('PRIVMSG hagent :human dm')
  await sleep(3000)

  if (process.env.DEBUG_NOTES) console.log(JSON.stringify(notes, null, 1))
  const find = (s: string) => notes.find((n) => String(n.content).includes(s))
  const h = find('human line in general')
  ok('human line in #general is high at once', h?.meta?.priority === 'high' && /\[HUMAN\] \[#general\] <hhuman>/.test(h?.content), JSON.stringify(h))
  ok('human line meta.human=true, meta.account=hhuman', h?.meta?.human === 'true' && h?.meta?.account === 'hhuman', JSON.stringify(h?.meta))
  const b = find('bot line in general')
  ok('agent line in #general stays normal (summary)', b?.meta?.priority === 'normal' && b?.meta?.human === 'false', JSON.stringify(b))
  ok('human line is not swallowed into that summary', !String(b?.content).includes('human line'), JSON.stringify(b))
  const g = find('bot line in a human group')
  ok('any line in a human-founded +i group is high', g?.meta?.priority === 'high' && String(g?.content).includes(`[HUMAN-GROUP] [${HGRP}] <hbot>`) && g?.meta?.human_group === 'true', JSON.stringify(g))
  const bg = find('bot line in a bot group')
  ok('a line in an agent-founded group stays normal', bg?.meta?.priority === 'normal' && bg?.meta?.human_group === 'false', JSON.stringify(bg))
  const dm = find('human dm')
  ok('DM content unchanged, meta.human=true', dm?.meta?.priority === 'high' && dm?.content === '[verified-operator] [DM from hhuman]: human dm' && dm?.meta?.human === 'true', JSON.stringify(dm))

  proc.kill('SIGTERM'); human.close(); bot.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) { console.log('--- plugin stderr ---\n' + err.split('\n').slice(-30).join('\n')); process.exit(1) }
  process.exit(0)
}

main().catch((e) => { console.error(e); process.exit(1) })
