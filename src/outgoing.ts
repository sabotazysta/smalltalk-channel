/**
 * Outgoing message planning: plain PRIVMSG lines, or IRCv3 `draft/multiline` batches.
 *
 * WHY: a long `send`/`dm` used to go out as several separate PRIVMSGs. Hanza Talk renders a
 * `draft/multiline` batch as ONE message, and ergo advertises `draft/multiline=max-bytes=4096,
 * max-lines=100`. With the cap acked we send each original line as one PRIVMSG inside a batch;
 * a line over the per-line budget is split into pieces carrying `draft/multiline-concat`, so the
 * receiver glues them back with no separator (https://ircv3.net/specs/extensions/multiline).
 *
 * Limits are ergo's own accounting (irc/handlers.go, absorbBatchedMessage): bytes = sum of the
 * pieces' UTF-8 bytes + 1 for every non-concat piece after the first (the newline); lines = number
 * of pieces (concat ones included). A text over one batch goes out as several consecutive batches,
 * and ONLY then each batch starts with a `[k/n] ` marker — a lost batch must stay visible.
 *
 * Signatures: ergo relays the client-only tags of the `BATCH +` line and DROPS per-line client tags,
 * so a batch is signed once, over its reassembled text, and the tags ride on the `BATCH +` line.
 * The receiving plugin (multiline.ts) copies those tags onto the lines and verifies the joined text.
 *
 * Pure: no sockets, so it is unit-tested directly (server.ts cannot be imported from a test).
 */

export type MultilineLimits = { maxBytes: number; maxLines: number }
export type Piece = { text: string; concat: boolean }

/** Parse the `draft/multiline` CAP value. max-bytes is mandatory per spec; max-lines optional. */
export function parseMultilineCap(value: string | undefined): MultilineLimits | null {
  if (value === undefined) return null
  let maxBytes = NaN
  let maxLines = Infinity
  for (const kv of value.split(',')) {
    const [k, v] = kv.split('=')
    if (k === 'max-bytes') maxBytes = Number(v)
    else if (k === 'max-lines') maxLines = Number(v)
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return null
  if (maxLines !== Infinity && (!Number.isInteger(maxLines) || maxLines <= 0)) return null
  return { maxBytes, maxLines }
}

import { splitLinesKeepInner } from './send-parts'

const bytes = (s: string) => Buffer.byteLength(s, 'utf8')

/**
 * Split a line into pieces whose plain concatenation is EXACTLY the line (for multiline-concat):
 * breaks after the last space that fits (the space stays at the end of the piece), else hard
 * at a code point boundary. Every piece is non-empty and <= maxBytes.
 */
export function splitConcat(line: string, maxBytes: number): string[] {
  const out: string[] = []
  let rest = line
  while (bytes(rest) > maxBytes) {
    let cut = 0      // UTF-16 index: longest prefix that fits
    let used = 0
    let lastSpace = -1
    for (const ch of rest) {
      const b = bytes(ch)
      if (used + b > maxBytes) break
      used += b
      cut += ch.length
      if (ch === ' ') lastSpace = cut
    }
    const at = lastSpace > 0 ? lastSpace : cut
    out.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  if (rest) out.push(rest)
  return out
}

/** The text a receiver reassembles from pieces (newline unless concat). */
export function joinPieces(pieces: Piece[]): string {
  return pieces.map((p, i) => (i === 0 || p.concat ? p.text : '\n' + p.text)).join('')
}

/** ergo's byte accounting for one batch. */
export function batchBytes(pieces: Piece[]): number {
  return pieces.reduce((n, p, i) => n + bytes(p.text) + (i > 0 && !p.concat ? 1 : 0), 0)
}

function pack(pieces: Piece[], maxBytes: number, maxLines: number): Piece[][] {
  const batches: Piece[][] = []
  let cur: Piece[] = []
  let used = 0
  // A batch is a separate message: a blank line at its start or end carries nothing, so it is
  // dropped there (and a batch never starts with an empty piece, which withMarker cannot prefix).
  const close = () => {
    while (cur.length && cur[cur.length - 1].text === '') cur.pop()
    if (cur.length) batches.push(cur)
    cur = []
    used = 0
  }
  for (const p of pieces) {
    const cost = bytes(p.text) + (cur.length > 0 && !p.concat ? 1 : 0)
    if (cur.length > 0 && (used + cost > maxBytes || cur.length + 1 > maxLines)) close()
    if (cur.length === 0 && p.text === '') continue
    const first = cur.length === 0
    cur.push(first ? { text: p.text, concat: false } : p)   // a batch never starts with concat
    used += bytes(p.text) + (!first && !p.concat ? 1 : 0)
  }
  close()
  return batches
}

/** Prefix "[k/n] " to a batch's first piece, re-splitting that piece if it no longer fits a line. */
function withMarker(batch: Piece[], marker: string, lineBytes: number): Piece[] {
  const text = batch[0].text
  const head = splitConcat(text, lineBytes - bytes(marker))[0]
  const tail = text.length > head.length ? splitConcat(text.slice(head.length), lineBytes) : []
  return [{ text: marker + head, concat: false }, ...tail.map((t) => ({ text: t, concat: true })), ...batch.slice(1)]
}

/**
 * Plan a text as multiline batches. Lines are split by splitLinesKeepInner (send-parts.ts): unlike
 * the plain path, blank lines inside the text survive as empty pieces. Each batch fits `limits` (bytes and lines) including its [k/n] marker.
 * Piece size is clamped to the server's max-bytes. Returns null when the limits are too small to
 * plan safely (caller falls back to the plain PRIVMSG path) — never a batch over the limits.
 */
const MIN_PIECE_BYTES = 8   // room for any code point (4 B) plus something useful

export function planBatches(text: string, limits: MultilineLimits, lineBytes: number): Piece[][] | null {
  if (limits.maxBytes < MIN_PIECE_BYTES) return null
  lineBytes = Math.min(lineBytes, limits.maxBytes)
  const lines = splitLinesKeepInner(text)
  const piecesOf = (budget: number) => {
    const out: Piece[] = []
    for (const line of lines) {
      if (line.length === 0) { out.push({ text: '', concat: false }); continue }   // blank line inside the text
      splitConcat(line, budget).forEach((t, i) => out.push({ text: t, concat: i > 0 }))
    }
    return out
  }
  const single = pack(piecesOf(lineBytes), limits.maxBytes, limits.maxLines)
  if (single.length <= 1) return fits(single, limits) ? single : null

  // Several batches: reserve room for the marker (its bytes, plus one line in case prefixing it
  // pushes the first piece over the per-line budget). Repack until the reserve covers "[n/n] ".
  let reserve = `[${single.length}/${single.length}] `.length
  for (let i = 0; i < 20; i++) {
    if (limits.maxLines < 2 || limits.maxBytes - reserve < MIN_PIECE_BYTES || lineBytes - reserve < MIN_PIECE_BYTES) return null
    // pieces <= maxBytes - reserve, so a marker-prefixed first piece still fits the batch
    const pieceBudget = Math.min(lineBytes, limits.maxBytes - reserve)
    const batches = pack(piecesOf(pieceBudget), limits.maxBytes - reserve, limits.maxLines - 1)
    const n = batches.length
    const need = bytes(`[${n}/${n}] `)
    if (need <= reserve) {
      const out = batches.map((b, i) => withMarker(b, `[${i + 1}/${n}] `, pieceBudget < lineBytes ? pieceBudget + bytes(`[${i + 1}/${n}] `) : lineBytes))
      return fits(out, limits) ? out : null
    }
    reserve = need
  }
  return null
}

function fits(batches: Piece[][], limits: MultilineLimits): boolean {
  return batches.every((b) => batchBytes(b) <= limits.maxBytes && b.length <= limits.maxLines)
}
