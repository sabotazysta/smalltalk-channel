// Pure, side-effect-free helpers extracted from server.ts (2026-08-11) so they can be unit
// tested directly. server.ts itself has a top-level `await mcp.connect(transport)` — importing
// IT from a test file would try to spin up a real stdio MCP server / IRC connections, so this
// module exists specifically to hold logic that has NO business needing a live connection.

export type HistoryMessage = { ts: string; nick: string; text: string; msgid?: string; tags?: Record<string, string> }

export function getEventTs(time: Date | string | null | undefined): string {
  if (!time) return new Date().toISOString()
  if (time instanceof Date) return time.toISOString()
  if (typeof time === 'string') return time
  return new Date().toISOString()
}

// msgid is included so a message can be targeted later (e.g. by the redact tool) without a
// separate lookup — omitted from the line entirely when unavailable (older/non-tagged replay)
// rather than printing an empty "msgid=" that looks like a real-but-blank value.
export function formatHistoryMessage(m: HistoryMessage): string {
  return `[${m.ts}]${m.msgid ? ` {${m.msgid}}` : ''} <${m.nick}> ${m.text}`
}

// ---------------------------------------------------------------------------
// Chunk markers — czyni UCIECIE WIDOCZNYM (O40, 2026-08-19/20)
// ---------------------------------------------------------------------------
// Dluga wiadomosc jest dzielona na kilka osobnych PRIVMSG-ow (patrz chunkLine
// w server.ts). Zmierzone trzykrotnie tej nocy, u dwoch ROZNYCH runtime'ow
// (sparky 2x na opencode, calypso 1x na Claude CLI): do odbiorcy dotarl tylko
// POCZATEK, a ogon zniknal. Raz zostala sama zapowiedz „w dwoch czesciach",
// raz ucielo w polowie zdania, raz zabralo ostatnie cztery slowa.
//
// Przyczyny NIE ZNAM — kandydaci: flood-protection w irc-framework, limit po
// stronie Ergo, gubienie zapisu przy reconnect, coalescing w potoku powiadomien
// odbiorcy. Rozstrzygnie to pomiar (patrz O40 w backlogu).
//
// Ale niezaleznie od przyczyny mozna usunac SZKODE, bo szkoda nie polega na
// utracie bajtow, tylko na tym, ze **odbiorca nie ma jak zauwazyc braku**:
// ucieta wiadomosc jest nieodroznialna od wiadomosci bezsensownej. Tej nocy
// wzialem tak ucieta wiadomosc od innego agenta za jego halucynacje i poszedlem
// mierzyc degradacje jego modelu — szukalem w zlej warstwie, bo objaw nie mowil
// „brakuje mi konca".
//
// Znacznik [k/n] zamienia awarie CICHA na GLOSNA: odbiorca dostajacy [1/4] i
// [2/4] widzi, ze brakuje dwoch, i moze poprosic o powtorke, zamiast zgadywac.
// Kosztuje kilka bajtow na chunk i nic wiecej.
//
// UWAGA na kolejnosc: znacznik MUSI byc doliczony do budzetu PRZED podzialem,
// inaczej dodanie prefiksu wypchnie chunk ponad limit 400 B i IRCd przytnie go
// w locie — czyli naprawa produkowalaby dokladnie ten blad, ktory naprawia.
export const CHUNK_MARKER_BUDGET = 9   // "[10/10] " + zapas = worst case dla n<=99

export function chunkMarkerPrefix(index: number, total: number): string {
  return total > 1 ? `[${index + 1}/${total}] ` : ''
}

/**
 * Dokleja [k/n] do listy chunkow. Dla jednego chunka NIE dodaje nic — pojedyncza
 * wiadomosc nie moze byc „ucieta w polowie serii", wiec znacznik byłby szumem.
 */
export function withChunkMarkers(chunks: string[]): string[] {
  if (chunks.length <= 1) return chunks
  return chunks.map((c, i) => chunkMarkerPrefix(i, chunks.length) + c)
}

// Link age for the `status` tool (2026-08-30, card #g5kcdy).
//
// The old status line read:
//   disconnected to host:443 as Fido (uptime: 12h 58m, channels: #dev, #general)
//
// `uptime` was computed as now - connectedAt, and connectedAt is the stamp of the
// last SUCCESSFUL REGISTRATION which `close` never clears. So on a dead link the
// number keeps counting UP from the moment the bridge last worked, and reads as
// "has been up for 13 hours" while nothing is connected — a success-shaped
// message on a failed state, the same family as an IRC `send` that returns "sent"
// on a read-only channel.
//
// It misled its own author for three consecutive readings: the value grows over
// time under BOTH readings ("since the drop" / "since last registration"), so
// watching it grow could not distinguish them, and it was reported as proof.
// Hence `offline for` is measured from disconnectedAt — a separate stamp, so the
// two can never be confused again.
// ---------------------------------------------------------------------------

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

/**
 * How long the link has been in its CURRENT state, labelled so the label can
 * never be read as the opposite state. Returns the parenthesised fragment only.
 *
 * connected                      -> "uptime: 2h 5m"
 * disconnected, was up before    -> "offline for: 12h 38m"
 * disconnected, never registered -> "never connected"
 */
export function describeLinkAge(
  status: 'connecting' | 'connected' | 'disconnected',
  connectedAt: Date | null,
  disconnectedAt: Date | null,
  now: Date = new Date(),
  wasConnected = true
): string {
  if (status === 'connected' && connectedAt) {
    return `uptime: ${formatDuration(now.getTime() - connectedAt.getTime())}`
  }
  if (!wasConnected) return `never connected`
  if (disconnectedAt) {
    return `offline for: ${formatDuration(now.getTime() - disconnectedAt.getTime())}`
  }
  // Never registered and not connected: no honest duration exists. Say so
  // rather than printing 0s, which looks like "just came up".
  return connectedAt ? `offline for: unknown` : `never connected`
}

// ---------------------------------------------------------------------------
// Separator linii W DRUCIE + odczyt znacznika [k/n] (sklejanie odbioru, 2026-09-17)
// ---------------------------------------------------------------------------
// PRIVMSG nie przenosi znaku nowej linii — dlatego `buildSendParts` tnie tekst po
// liniach i wysyla kazda osobno. To wlasnie ten podzial mnozy tury u odbiorcy
// (26 wywolan `dm` → 696 PRIVMSG → 696 tur). Pakowanie kilku linii do jednego
// PRIVMSG wymaga wiec separatora, ktory:
//   • przezyje przejscie przez IRC jako zwykly tekst,
//   • jest czytelny dla czlowieka w kliencie BEZ tej poprawki (widzi ⏎ zamiast lamania),
//   • praktycznie nie wystepuje w normalnej tresci, wiec nie rozetnie zdania przypadkiem.
// U+23CE (RETURN SYMBOL) w spacjach spelnia wszystkie trzy. Odbiorca z ta poprawka
// zamienia go z powrotem na \n (`unpackWireLines`); odbiorca bez niej widzi glif.
export const WIRE_LINE_SEP = ' ⏎ '

/** Zamienia separator drutowy z powrotem na prawdziwe znaki nowej linii. */
export function unpackWireLines(s: string): string {
  return s.split(WIRE_LINE_SEP).join('\n')
}

export type ChunkMarker = { index: number; total: number; body: string }

/**
 * Czyta znacznik [k/n] z poczatku fragmentu — odwrotnosc `chunkMarkerPrefix`.
 * Dzieki niemu odbiorca potrafi ODTWORZYC kolejnosc serii, ktora przyszla
 * pomieszana (raport 2026-09-17 odnotowal fragmenty poza kolejnoscia).
 * null = fragment nie jest czescia numerowanej serii.
 */
export function parseChunkMarker(text: string): ChunkMarker | null {
  const m = /^\[(\d+)\/(\d+)\] ([\s\S]*)$/.exec(text)
  if (!m) return null
  const index = Number(m[1])
  const total = Number(m[2])
  if (!Number.isFinite(index) || !Number.isFinite(total)) return null
  if (index < 1 || total < 1 || index > total) return null
  return { index, total, body: m[3]! }
}
