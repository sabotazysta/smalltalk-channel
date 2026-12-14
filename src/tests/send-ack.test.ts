// Wykrywanie ODMOWY DOSTARCZENIA po PRIVMSG (O50) — jednostkowo, na send-ack.ts.
// Przeniesione z tests/send-ack.test.ts (wlasny runner ck()) do bun:test.
// Run: bun test src/tests/send-ack.test.ts
import { test, expect, describe } from 'bun:test'
import { parseRejection, rejectionMatches, watchForRejection, rejectionMessage } from '../send-ack'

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

type Cb = (e: { line: string; from_server: boolean }) => void
const mk = () => {
  const cbs: Cb[] = []
  return {
    on: (_ev: string, cb: Cb) => { cbs.push(cb) },
    removeListener: (_ev: string, cb: Cb) => { const i = cbs.indexOf(cb); if (i >= 0) cbs.splice(i, 1) },
    emit: (line: string, from_server = true) => cbs.forEach(cb => cb({ line, from_server })),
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
