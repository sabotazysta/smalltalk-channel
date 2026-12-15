// Wykrywanie ODMOWY DOSTARCZENIA po PRIVMSG (O50) — jednostkowo, na send-ack.ts.
// Przeniesione z tests/send-ack.test.ts (wlasny runner ck()) do bun:test.
// Run: bun test src/tests/send-ack.test.ts
import { test, expect, describe } from 'bun:test'
import { parseRejection, rejectionMatches, watchForRejection, rejectionMessage, sendWithAck, DISCONNECTED } from '../send-ack'

const real = ':hanza.local 404 bandit #general :Cannot send to channel (+m)'

describe('prawdziwa linia z produkcji (Ergo, +m)', () => {
  const r1 = parseRejection(real)
  test('404 rozpoznane, cel i powod wyluskane', () => {
    expect(r1?.numeric).toBe('404')
    expect(r1?.target).toBe('#general')
    expect(r1?.reason).toContain('Cannot send')
  })
  test('dopasowanie celu bez wzgledu na wielkosc liter', () => {
    expect(rejectionMatches(r1!, '#GENERAL')).toBe(true)
  })
  test('komunikat mowi, ze NIE dotarla, i podpowiada +m', () => {
    expect(rejectionMessage(r1!, '#general')).toContain('NIE DOSTARCZONO')
    expect(rejectionMessage(r1!, '#general')).toContain('+m')
  })
})

describe('KONTROLA NEGATYWNA: zwykly ruch NIE jest odmowa', () => {
  for (const line of [
    ':bandit!b@h PRIVMSG #general :zwykla wiadomosc',
    ':hanza.local 353 bandit = #general :bandit doctor',
    ':hanza.local 366 bandit #general :End of NAMES list',
    ':hanza.local 324 bandit #general +imnt',
    '@time=2026-08-20T07:00:00Z :x!y@z PRIVMSG #dev :404 w tresci nie liczy sie',
    'PING :12345',
  ]) test(`nie-odmowa: ${line.slice(0, 42)}`, () => { expect(parseRejection(line)).toBeNull() })
})

describe('inne numeryki odmowy', () => {
  test('401 (brak takiego nicka)', () => { expect(parseRejection(':s 401 me ghostagent :No such nick')?.numeric).toBe('401') })
  test('477 (kanal dla zarejestrowanych)', () => { expect(parseRejection(':s 477 me #x :Need registered nick')?.numeric).toBe('477') })
  test('linia z tagami tez parsowana', () => { expect(parseRejection('@time=1 :s 404 me #x :Cannot send')?.numeric).toBe('404') })
})

type Cb = (e: any) => void
const mk = () => {
  const cbs: [string, Cb][] = []
  return {
    on: (ev: string, cb: Cb) => { cbs.push([ev, cb]) },
    removeListener: (ev: string, cb: Cb) => { const i = cbs.findIndex(([e, c]) => e === ev && c === cb); if (i >= 0) cbs.splice(i, 1) },
    emit: (line: string, from_server = true) => cbs.filter(([e]) => e === 'raw').forEach(([, cb]) => cb({ line, from_server })),
    emitEv: (ev: string) => cbs.filter(([e]) => e === ev).forEach(([, cb]) => cb(undefined)),
    count: () => cbs.length,
  }
}

describe('watchForRejection', () => {
  test('lapie odmowe wyslana PO starcie nasluchu i odczepia listener', async () => {
    const c = mk()
    const w = watchForRejection(c, '#general', 50)
    c.emit(real)
    expect((await w.settle())?.numeric).toBe('404')
    expect(c.count()).toBe(0)
  })
  test('serwer milczy => null (i to NIE jest dowod dostarczenia)', async () => {
    const c = mk()
    const w = watchForRejection(c, '#general', 30)
    c.emit(':bandit!b@h PRIVMSG #general :cisza serwera')
    expect(await w.settle()).toBeNull()
  })
  test('odmowa dla INNEGO celu sie nie liczy', async () => {
    const c = mk()
    const w = watchForRejection(c, '#dev', 30)
    c.emit(':hanza.local 404 bandit #general :Cannot send to channel (+m)')
    expect(await w.settle()).toBeNull()
  })
  test('tylko linie OD SERWERA (from_server=false ignorowane)', async () => {
    const c = mk()
    const w = watchForRejection(c, '#general', 30)
    c.emit(real, false)
    expect(await w.settle()).toBeNull()
  })
})

describe('dodatkowe odmowy: FAIL (IRCv3), 489, 407', () => {
  test('FAIL PRIVMSG to odmowa', () => {
    expect(parseRejection(':s FAIL PRIVMSG INVALID_TARGET #x :No such target')?.numeric).toBe('FAIL PRIVMSG INVALID_TARGET')
  })
  test('FAIL NOTICE to odmowa', () => { expect(parseRejection(':s FAIL NOTICE CANNOT_SEND :nope')).not.toBeNull() })
  test('FAIL BATCH (odrzucony draft/multiline) to odmowa', () => {
    expect(parseRejection(':s FAIL BATCH MULTILINE_INVALID :bad batch')?.numeric).toBe('FAIL BATCH MULTILINE_INVALID')
  })
  test('FAIL dla INNEJ komendy (np. CHATHISTORY) nie jest odmowa wysylki', () => {
    expect(parseRejection(':s FAIL CHATHISTORY INVALID_PARAMS :bad')).toBeNull()
  })
  test('489 (kanal tylko TLS)', () => { expect(parseRejection(':s 489 me #tls :Cannot join channel; SSL/TLS required')?.target).toBe('#tls') })
  test('407 (za duzo celow)', () => { expect(parseRejection(':s 407 me a,b :Too many targets')?.numeric).toBe('407') })
  test('FAIL z naszym celem w kontekstach pasuje mimo innych wysylek w locie', () => {
    const r = parseRejection(':s FAIL PRIVMSG INVALID_TARGET #x :No such target')!
    expect(rejectionMatches(r, '#X', 3)).toBe(true)
    expect(rejectionMatches(r, '#y', 3)).toBe(false)
  })
})

describe('odmowa BEZ celu: tylko przy dokladnie jednej wysylce w locie', () => {
  const noTarget = ':s 716 me :user does not accept DMs'
  test('jedna wysylka -> przypisana', async () => {
    const c = mk()
    const w = watchForRejection(c, 'peer', 30)
    c.emit(noTarget)
    expect((await w.settle())?.numeric).toBe('716')
  })
  test('dwie rownolegle wysylki -> zignorowana w obu', async () => {
    const c = mk()
    const a = watchForRejection(c, 'peer', 30)
    const b = watchForRejection(c, '#general', 30)
    c.emit(noTarget)
    expect(await a.settle()).toBeNull()
    expect(await b.settle()).toBeNull()
  })
  test('licznik wraca do zera: po zakonczeniu jednej, kolejna pojedyncza znow przypisuje', async () => {
    const c = mk()
    const a = watchForRejection(c, 'x', 5); await a.settle()
    const b = watchForRejection(c, 'y', 5); b.cancel()
    const w = watchForRejection(c, 'peer', 30)
    c.emit(noTarget)
    expect((await w.settle())?.numeric).toBe('716')
  })
})

describe('zerwane polaczenie w oknie != sukces', () => {
  for (const ev of ['socket close', 'close']) {
    test(`'${ev}' w oknie -> DISCONNECTED, nie null`, async () => {
      const c = mk()
      const w = watchForRejection(c, '#general', 30)
      c.emitEv(ev)
      const r = await w.settle()
      expect(r?.numeric).toBe(DISCONNECTED)
      expect(rejectionMessage(r!, '#general')).toContain('NIEPEWNE')
      expect(c.count()).toBe(0)
    })
  }
  test('klient juz rozlaczony (connection.connected=false) -> DISCONNECTED', async () => {
    const c = { ...mk(), connection: { connected: false } }
    const w = watchForRejection(c, '#general', 10)
    expect((await w.settle())?.numeric).toBe(DISCONNECTED)
  })
})

describe('sendWithAck', () => {
  test('say() rzuca -> blad leci dalej, listenery odczepione', async () => {
    const c = mk()
    await expect(sendWithAck(c, '#general', 30, () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(c.count()).toBe(0)
  })
  test('po rzucie licznik wysylek zwolniony (odmowa bez celu dalej przypisywana)', async () => {
    const c = mk()
    await sendWithAck(c, 'x', 30, () => { throw new Error('boom') }).catch(() => {})
    const w = watchForRejection(c, 'peer', 30)
    c.emit(':s 716 me :user does not accept DMs')
    expect((await w.settle())?.numeric).toBe('716')
  })
})
