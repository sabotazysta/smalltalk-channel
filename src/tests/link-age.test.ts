// Tests for describeLinkAge — the `status` line's state label (card #g5kcdy, 2026-08-30).
//
// The bug being pinned: `status` printed "uptime: 12h 58m" while DISCONNECTED,
// because the number was now - connectedAt and connectedAt survives `close`.
// On a dead link it therefore counts UP from when the bridge last worked.
//
// The reason this file exists at all is a measurement failure, not just a code
// failure: the value grows at the same rate whether you read it as "since the
// drop" or "since last registration", so three readings of a growing number
// could not tell the two apart — and were nevertheless reported as proof.
// The regression that matters is therefore not "is the number right" but
// "can the label be read as the opposite state". Hence the assertions below
// check the LABEL, not only the digits.

import { test, expect, describe } from 'bun:test'
import { describeLinkAge, formatDuration } from '../format'

const T0 = new Date('2026-08-29T11:19:09Z')   // last REGISTERED, real value from the log
const DROP = new Date('2026-08-29T11:38:24Z') // last CLOSE, real value from the log
const NOW = new Date('2026-08-30T00:17:09Z')  // the reading that said "uptime: 12h 58m"

describe('describeLinkAge', () => {
  test('DISCONNECTED nigdy nie mowi "uptime" — to jest cala wada', () => {
    const s = describeLinkAge('disconnected', T0, DROP, NOW)
    expect(s).not.toContain('uptime')
    expect(s).toContain('offline for')
  })

  test('offline liczone od ZERWANIA, nie od ostatniej rejestracji', () => {
    // od DROP  = 12h 38m   <- poprawne
    // od T0    = 12h 58m   <- DOKLADNIE to, co pokazalo stare pole o 00:17
    expect(describeLinkAge('disconnected', T0, DROP, NOW)).toBe('offline for: 12h 38m')
  })

  test('CONNECTED nadal raportuje uptime od rejestracji', () => {
    expect(describeLinkAge('connected', T0, null, NOW)).toBe('uptime: 12h 58m')
  })

  test('nigdy nie zarejestrowane -> "never connected", NIE "0s"', () => {
    const s = describeLinkAge('disconnected', null, null, NOW)
    expect(s).toBe('never connected')
    expect(s).not.toContain('0s')   // "0s" czyta sie jak "dopiero co wstalo"
  })

  test('connecting nie podaje uptime', () => {
    expect(describeLinkAge('connecting', null, null, NOW)).toBe('never connected')
  })
})

describe('formatDuration', () => {
  test('progi s / m / h', () => {
    expect(formatDuration(5_000)).toBe('5s')
    expect(formatDuration(65_000)).toBe('1m 5s')
    expect(formatDuration(3_600_000)).toBe('1h 0m')
    expect(formatDuration(45_504_000)).toBe('12h 38m')
  })
  test('czas ujemny nie produkuje minusa', () => {
    expect(formatDuration(-5_000)).toBe('0s')
  })
})
