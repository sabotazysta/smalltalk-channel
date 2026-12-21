// Unit tests for ../outgoing (draft/multiline send planning). Run: bun test src/tests/outgoing.test.ts
import { test, expect, describe } from 'bun:test'
import { type MultilineLimits, parseMultilineCap, splitConcat, planBatches, joinPieces, batchBytes, type Piece } from '../outgoing'
import { chunkLine } from '../send-parts'

const ERGO = { maxBytes: 4096, maxLines: 100 }
const B = (s: string) => Buffer.byteLength(s, 'utf8')

// What a multiline receiver gets for a sequence of batches (each batch = one message).
const received = (batches: Piece[][]) => batches.map(joinPieces)
const stripMarker = (s: string) => s.replace(/^\[\d+\/\d+\] /, '')

function assertFits(batches: Piece[][], limits: { maxBytes: number; maxLines: number }, lineBytes: number) {
  for (const b of batches) {
    expect(batchBytes(b)).toBeLessThanOrEqual(limits.maxBytes)
    expect(b.length).toBeLessThanOrEqual(limits.maxLines)
    expect(b[0].concat).toBe(false)
    for (const p of b) {
      // an empty piece is a blank line of the text: allowed, but never a concat continuation
      if (p.text.length === 0) expect(p.concat).toBe(false)
      expect(B(p.text)).toBeLessThanOrEqual(lineBytes)
    }
  }
}

describe('parseMultilineCap', () => {
  test('ergo value', () => expect(parseMultilineCap('max-bytes=4096,max-lines=100')).toEqual(ERGO))
  test('max-lines optional', () => expect(parseMultilineCap('max-bytes=4096')).toEqual({ maxBytes: 4096, maxLines: Infinity }))
  test('no value / no max-bytes / garbage -> null (fallback)', () => {
    expect(parseMultilineCap(undefined)).toBeNull()
    expect(parseMultilineCap('')).toBeNull()
    expect(parseMultilineCap('max-lines=5')).toBeNull()
    expect(parseMultilineCap('max-bytes=abc')).toBeNull()
    expect(parseMultilineCap('max-bytes=4096,max-lines=0')).toBeNull()
  })
})

describe('splitConcat', () => {
  test('pieces concatenate to EXACTLY the line, break after a space', () => {
    const line = 'Plików samej gry nie bierzmy pod uwagę '.repeat(30)
    const p = splitConcat(line, 100)
    expect(p.join('')).toBe(line)
    for (const x of p) expect(B(x)).toBeLessThanOrEqual(100)
    expect(p[0].endsWith(' ')).toBe(true)
  })
  test('Polish UTF-8: budget is bytes, never splits a code point', () => {
    const line = 'ąęśćżźółń'.repeat(50)   // 2 bytes per char, no spaces -> hard splits
    const p = splitConcat(line, 101)
    expect(p.join('')).toBe(line)
    for (const x of p) {
      expect(B(x)).toBeLessThanOrEqual(101)
      expect(x).not.toContain('�')
      expect(Buffer.from(x, 'utf8').toString('utf8')).toBe(x)
    }
    expect(B(p[0])).toBe(100)   // 50 chars = 100 bytes; char 51 would be 102
  })
  test('emoji (surrogate pairs) stay whole', () => {
    const line = '😀'.repeat(40)   // 4 bytes each
    const p = splitConcat(line, 10)
    expect(p.join('')).toBe(line)
    for (const x of p) expect(x).toBe('😀😀')
  })
  test('short line untouched', () => expect(splitConcat('hej', 400)).toEqual(['hej']))
})

describe('planBatches', () => {
  test('multi-line text fits one batch: one PRIVMSG per line (blank line kept), no marker', () => {
    const b = planBatches('pierwsza linia\n\ndruga linia\r\ntrzecia', ERGO, 400)
    expect(b.length).toBe(1)
    expect(b[0]).toEqual([
      { text: 'pierwsza linia', concat: false },
      { text: '', concat: false },
      { text: 'druga linia', concat: false },
      { text: 'trzecia', concat: false },
    ])
    expect(received(b)).toEqual(['pierwsza linia\n\ndruga linia\ntrzecia'])
  })
  test('CRLF blank line is kept', () => {
    expect(received(planBatches('a\r\n\r\nb', ERGO, 400))).toEqual(['a\n\nb'])
  })
  test('blank line right after a concat-split long line', () => {
    const long = 'x'.repeat(500)
    const b = planBatches(`${long}\n\ny`, ERGO, 400)
    expect(b.length).toBe(1)
    expect(b[0].map((p) => [p.text.length, p.concat])).toEqual([[400, false], [100, true], [0, false], [1, false]])
    expect(received(b)).toEqual([`${long}\n\ny`])
  })
  test('maxLines filled by blank lines -> several batches, none starts or ends blank, content kept', () => {
    const limits = { maxBytes: 4096, maxLines: 3 }
    const b = planBatches('a\n\n\n\nb\n\nc', limits, 400)
    expect(b.length).toBeGreaterThan(1)
    assertFits(b, limits, 400)
    for (const batch of b) {
      expect(stripMarker(batch[0].text).length).toBeGreaterThan(0)
      expect(batch[batch.length - 1].text.length).toBeGreaterThan(0)
    }
    expect(received(b).map(stripMarker).join('').replace(/\s/g, '')).toBe('abc')
  })
  test('batch split landing on a blank line drops it at the edge (each batch is its own message)', () => {
    const limits = { maxBytes: 20, maxLines: 100 }
    const b = planBatches('aaaa\n\nbbbb\n\ncccc\n\ndddd', limits, 400)
    expect(b.length).toBeGreaterThan(1)
    assertFits(b, limits, 400)
    for (const batch of b) expect(batch[batch.length - 1].text.length).toBeGreaterThan(0)
    // the blank line at the boundary is dropped, the inner ones are kept
    expect(received(b)).toEqual(['[1/2] aaaa\n\nbbbb', '[2/2] cccc\n\ndddd'])
  })
  test('leading/trailing blank lines are trimmed, inner ones kept', () => {
    const b = planBatches('\n\na\n\n\nb\n\n', ERGO, 400)
    expect(received(b)).toEqual(['a\n\n\nb'])
  })

  test('a line over the per-line budget -> concat continuation pieces, reassembled exactly', () => {
    const long = 'słowo '.repeat(150).trim()   // ~1050 bytes
    const b = planBatches(`intro\n${long}`, ERGO, 400)
    expect(b.length).toBe(1)
    expect(b[0][0]).toEqual({ text: 'intro', concat: false })
    expect(b[0][1].concat).toBe(false)
    expect(b[0].slice(2).every((p) => p.concat)).toBe(true)
    expect(b[0].length).toBe(4)
    expect(received(b)).toEqual([`intro\n${long}`])
    assertFits(b, ERGO, 400)
  })

  test('byte accounting is UTF-8 bytes (+1 per newline), not chars: Polish text', () => {
    const line = 'ż'.repeat(1000)   // 1000 chars, 2000 bytes
    const text = [line, line, line].join('\n')   // 3002 chars, 6002 bytes
    const b = planBatches(text, ERGO, 400)
    expect(b.length).toBe(2)   // by chars it would have fit in one batch
    assertFits(b, ERGO, 400)
    expect(received(b).map(stripMarker).join('\n')).toBe(text)
  })

  test('exactly max-bytes fits one batch; one byte more needs two', () => {
    const limits = { maxBytes: 50, maxLines: 100 }
    const t = 'a'.repeat(24) + '\n' + 'b'.repeat(25)   // 24 + 1 + 25 = 50
    expect(planBatches(t, limits, 400).length).toBe(1)
    expect(planBatches(t + 'b', limits, 400).length).toBe(2)
  })

  test('over max-bytes -> several batches, each starting with [k/n], all fit incl. marker', () => {
    const para = 'To jest dość długi akapit po polsku, z ogonkami: zażółć gęślą jaźń. '.repeat(20)
    const text = Array.from({ length: 8 }, (_, i) => `${i}: ${para}`).join('\n')
    const b = planBatches(text, ERGO, 400)
    expect(b.length).toBeGreaterThan(1)
    assertFits(b, ERGO, 400)
    const msgs = received(b)
    msgs.forEach((m, i) => expect(m.startsWith(`[${i + 1}/${b.length}] `)).toBe(true))
    // nothing lost (a batch boundary may fall inside a line, so compare without whitespace)
    expect(msgs.map(stripMarker).join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
  })

  test('over max-lines -> several batches with markers', () => {
    const text = Array.from({ length: 250 }, (_, i) => `linia ${i}`).join('\n')
    const b = planBatches(text, ERGO, 400)
    expect(b.length).toBe(3)
    assertFits(b, ERGO, 400)
    expect(received(b)[0].startsWith('[1/3] linia 0\n')).toBe(true)
    expect(received(b)[2].startsWith('[3/3] ')).toBe(true)
    expect(received(b).map(stripMarker).join('\n')).toBe(text)
  })

  test('marker pushes a full first line over the per-line budget -> it is re-split with concat', () => {
    const limits = { maxBytes: 120, maxLines: 100 }
    const line = 'x'.repeat(40)
    const text = Array.from({ length: 6 }, () => line).join('\n')
    const b = planBatches(text, limits, 40)
    expect(b.length).toBeGreaterThan(1)
    assertFits(b, limits, 40)
    expect(b[0][0].text).toBe('[1/' + b.length + '] ' + 'x'.repeat(34))
    expect(b[0][1]).toEqual({ text: 'xxxxxx', concat: true })
  })

  test('random texts always fit the limits and lose nothing', () => {
    const words = ['a', 'zażółć', 'gęślą', 'jaźń', '😀', 'x'.repeat(500), 'słowo', '']
    let seed = 42
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n }
    for (let k = 0; k < 200; k++) {
      const lines = Array.from({ length: 1 + rnd(60) }, () =>
        Array.from({ length: rnd(120) }, () => words[rnd(words.length)]).join(' '))
      const text = lines.join('\n')
      const limits = { maxBytes: 200 + rnd(4000), maxLines: 2 + rnd(100) }
      const b = planBatches(text, limits, 400)
      assertFits(b, limits, 400)
      // a batch never starts or ends with a blank line (it would be an empty edge of a message)
      for (const batch of b) {
        expect(stripMarker(batch[0].text).length + (batch.length > 1 ? 1 : 0)).toBeGreaterThan(0)
        expect(batch[batch.length - 1].text.length).toBeGreaterThan(0)
      }
      if (b.length > 1) received(b).forEach((m, i) => expect(m.startsWith(`[${i + 1}/${b.length}] `)).toBe(true))
      else expect(received(b)[0] ?? '').toBe(text.replace(/^\n+/, '').replace(/\n+$/, ''))
      const got = received(b).map(stripMarker).join('').replace(/\s/g, '')
      expect(got).toBe(text.replace(/\s/g, ''))
    }
  })
})

describe('chunkLine (send-parts.ts, shared plain-path splitter)', () => {
  test('short line', () => expect(chunkLine('hej', 400)).toEqual(['hej']))
  test('word boundaries, spaces dropped, byte-bounded', () => {
    const c = chunkLine('zażółć '.repeat(100).trim(), 400)
    for (const x of c) expect(B(x)).toBeLessThanOrEqual(400)
    expect(c.join(' ')).toBe('zażółć '.repeat(100).trim())
  })
})

describe('planBatches tiny server limits', () => {
  const text = ('slowo '.repeat(80) + '\n').repeat(6) + 'zażółć gęślą jaźń 😀'.repeat(10)
  const cases: MultilineLimits[] = [
    { maxBytes: 100, maxLines: 100 },
    { maxBytes: 12, maxLines: 100 },
    { maxBytes: 4096, maxLines: 1 },
    { maxBytes: 4096, maxLines: 2 },
    { maxBytes: 100, maxLines: 1 },
  ]
  for (const limits of cases) {
    test(`maxBytes=${limits.maxBytes} maxLines=${limits.maxLines}: batches fit or planner falls back`, () => {
      const b = planBatches(text, limits, 400)
      if (b === null) return
      for (const batch of b) {
        expect(batchBytes(batch)).toBeLessThanOrEqual(limits.maxBytes)
        expect(batch.length).toBeLessThanOrEqual(limits.maxLines)
      }
    })
  }
  test('maxBytes=12 and maxLines=1 fall back (null)', () => {
    expect(planBatches(text, { maxBytes: 12, maxLines: 100 }, 400)).toBeNull()
    expect(planBatches(text, { maxBytes: 4096, maxLines: 1 }, 400)).toBeNull()
  })
  test('maxBytes=100 still batches, within limits', () => {
    const b = planBatches(text, { maxBytes: 100, maxLines: 100 }, 400)
    expect(b).not.toBeNull()
  })
})
