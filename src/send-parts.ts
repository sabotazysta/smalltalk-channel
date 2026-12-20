// send-parts.ts — what actually goes on the wire for `send` / `dm`: byte-bounded chunks,
// numbered [k/n] across the whole series. Extracted from server.ts so the transport can be
// unit-tested — server.ts can't be imported from a test (top-level `await mcp.connect`).

import { withChunkMarkers, CHUNK_MARKER_BUDGET, WIRE_LINE_SEP } from './format'

// ---------------------------------------------------------------------------
// Message chunking for signed messages
// ---------------------------------------------------------------------------
// An IRC line is limited to 512 bytes for the message portion (prefix +
// "PRIVMSG <target> :" + body + CRLF). When we sign a message we add ~150 bytes
// of @+hanza.* tags, but the body itself still has to fit inside that 512-byte
// message portion once the server prepends the sender prefix on relay. If the
// body is too long, the IRCd truncates it mid-word — and since the signature
// covers the FULL body, the recipient (who only receives the truncated body)
// sees a signature mismatch → [⚠️unverified].
//
// To avoid this we split the body into byte-bounded chunks HERE, sign each
// chunk over its own body, and send each as its own PRIVMSG. Each transmitted
// line then stays well under the IRC limit and verifies correctly.
//
// Budget: 512 − worst-case relay prefix (":nick!user@host " ~60) − "PRIVMSG "
// (8) − target (up to ~32) − " :" (2) − CRLF (2) ≈ 400 bytes of body. We use a
// conservative 400-byte budget measured in UTF-8 bytes.
export const SIGNED_BODY_MAX_BYTES = 400

/**
 * Split a single logical line into UTF-8-byte-bounded chunks, breaking on word
 * boundaries where possible (falling back to hard breaks for long words).
 * Never splits inside a multi-byte UTF-8 sequence.
 */
export function chunkLine(line: string, maxBytes: number): string[] {
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return [line]

  const chunks: string[] = []
  const words = line.split(' ')
  let cur = ''

  const pushHardSplit = (word: string) => {
    // Word itself exceeds maxBytes — hard-split on byte boundaries (codepoint-safe).
    let buf = ''
    for (const ch of word) {
      if (Buffer.byteLength(buf + ch, 'utf8') > maxBytes) {
        if (buf) chunks.push(buf)
        buf = ch
      } else {
        buf += ch
      }
    }
    return buf
  }

  for (const word of words) {
    const candidate = cur ? cur + ' ' + word : word
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      cur = candidate
      continue
    }
    if (cur) { chunks.push(cur); cur = '' }
    if (Buffer.byteLength(word, 'utf8') > maxBytes) {
      cur = pushHardSplit(word)
    } else {
      cur = word
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}

/** Logical lines of a `send`/`dm` text: split on CR/LF, empty lines dropped (plain path: an empty PRIVMSG is not a message). */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\n|\r/).filter(l => l.length > 0)
}

/**
 * Lines for the multiline path: blank lines INSIDE the text are kept (a batch carries them as
 * `PRIVMSG <target> :` and the receiver rebuilds the empty line); leading/trailing ones are dropped.
 */
export function splitLinesKeepInner(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/)
  let a = 0
  let b = lines.length
  while (a < b && lines[a].length === 0) a++
  while (b > a && lines[b - 1].length === 0) b--
  return lines.slice(a, b)
}

/**
 * Pakuje KOLEJNE linie do wspolnego PRIVMSG-a az do limitu bajtow, zamiast wysylac
 * kazda linie osobno (2026-09-17, warstwa 2 naprawy mnoznika). Laczone separatorem
 * WIRE_LINE_SEP (U+23CE), ktory odbiorca z sklejaniem (coalesce.ts) zamienia z powrotem na \n.
 *
 * 🔴 ZMIENIA FORMAT W DRUCIE dla WSZYSTKICH odbiorcow: klient bez `unpackWireLines` (stary
 * plugin, czlowiek w kliencie IRC) widzi glif ⏎ zamiast lamania. Dlatego jest za flaga
 * SMALLTALK_PACK_LINES (domyslnie OFF) i nie dziala, gdy idzie wysylka multiline BATCH.
 *
 * Linia DLUZSZA niz budzet nie jest pakowana z sasiadami — jej kawalki ida jako wlasne
 * czesci: sklejenie kawalka ucietego w srodku linii z NASTEPNA linia separatorem ⏎
 * wstawiloby lamanie, ktorego w tresci nie bylo.
 */
export function packLines(lines: string[], maxBytes: number): string[] {
  const out: string[] = []
  let cur = ''
  const flush = () => { if (cur) { out.push(cur); cur = '' } }

  for (const line of lines) {
    if (Buffer.byteLength(line, 'utf8') > maxBytes) {
      flush()
      out.push(...chunkLine(line, maxBytes))
      continue
    }
    const candidate = cur ? cur + WIRE_LINE_SEP + line : line
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      cur = candidate
    } else {
      flush()
      cur = line
    }
  }
  flush()
  return out
}

/**
 * Buduje WSZYSTKIE czesci jednej wysylki (calego `text`, po wszystkich liniach)
 * i numeruje je [k/n] przez cala serie — a nie osobno w obrebie kazdej linii.
 *
 * Kolejnosc ma znaczenie (O40): gdyby znacznik doklejac PO podziale pelnym budzetem,
 * prefiks wypchnalby chunk ponad 400 B i IRCd przycialby go w locie — czyli naprawa
 * cichego uciecia produkowalaby ciche uciecie. Stad rezerwa odejmowana PRZED podzialem.
 *
 * DLACZEGO cala seria (zmierzone 2026-08-21, O40/O51): odbiorca gubi OGON serii. Harness
 * Claude Code kolejkuje kazdy PRIVMSG jako osobny wpis wejsciowy; jesli odbiorca byl
 * BEZCZYNNY, czesc 1 startuje ture w ~6 ms, a czesci 2..n wpadaja juz W TRAKCIE tury i sa
 * z kolejki USUWANE, nigdy nie trafiajac do modelu (Floppy: 12 czesci -> 1 dostarczona;
 * Snickers: 2 -> 1). Gdy odbiorca byl ZAJETY, cala seria dochodzi w komplecie — to WYSCIG
 * o stan odbiorcy, nie limit dlugosci. Wiadomosc z n krotkich linii szla jako n PRIVMSG-ow
 * BEZ znacznika, wiec czesc 1 wygladala na kompletna. „[1/12]" bez [2/12] widac od razu.
 *
 * Jedna czesc nie placi rezerwy i nie dostaje znacznika: pojedynczej wiadomosci nie da
 * sie zgubic „w polowie serii".
 *
 * `pack` = pakowanie linii (`packLines`); domyslnie off — patrz SMALLTALK_PACK_LINES.
 */
export function buildSendParts(text: string, pack = false): string[] {
  const lines = splitLines(text)
  const split = (reserve: number) => pack
    ? packLines(lines, SIGNED_BODY_MAX_BYTES - reserve)
    : lines.flatMap(l => chunkLine(l, SIGNED_BODY_MAX_BYTES - reserve))
  const bare = split(0)
  if (bare.length <= 1) return bare
  let parts = split(CHUNK_MARKER_BUDGET)
  // trzycyfrowe n: "[100/100] " to 10 znakow — powieksz rezerwe i przelicz
  if (parts.length > 99) parts = split(11)
  return withChunkMarkers(parts)
}
