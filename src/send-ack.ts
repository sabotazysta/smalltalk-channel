// send-ack.ts — wykrywanie ODMOWY DOSTARCZENIA po PRIVMSG (O50).
//
// Powod (zmierzone 2026-08-20 07:53): po wlaczeniu `+m` na kanalach narzedzie `send`
// zwracalo "sent to #general", a serwer wiadomosc ODRZUCAL — w historii kanalu nie bylo
// jej wcale. To proof-of-submission udajacy proof-of-delivery: agent dostaje potwierdzenie,
// probuje dalej, diagnozuje cisze i nie rozumie, dlaczego nikt nie odpowiada.
//
// IRC nie ma pozytywnego ACK dla PRIVMSG — serwer milczy przy sukcesie i odpowiada
// numerykiem przy odmowie. Wiec jedyna uczciwa konstrukcja to: wyslij, poczekaj krotka
// chwile na numeryk odmowy, i JESLI przyszedl — zglos blad zamiast sukcesu.
// Brak odmowy NIE jest dowodem dostarczenia i tak to nazywamy w komunikacie.

export type Rejection = { numeric: string; target: string; reason: string; contexts?: string[] }

// Pseudo-numeryk: polaczenie padlo w oknie oczekiwania — wynik NIEZNANY, nie sukces.
export const DISCONNECTED = 'DISCONNECTED'

// Numeryki, ktore znacza "ta wiadomosc nie zostala dostarczona".
// 404 ERR_CANNOTSENDTOCHAN  — m.in. moderowany kanal (+m), zbanowany, +n bez czlonkostwa
// 401 ERR_NOSUCHNICK        — adresat nie istnieje / wylogowany
// 403 ERR_NOSUCHCHANNEL     — kanal nie istnieje
// 477 ERR_NEEDREGGEDNICK    — kanal wymaga zarejestrowanego konta
// 482 ERR_CHANOPRIVSNEEDED  — brak uprawnien (np. przy komendach kanalowych)
// 531/716 — polityki DM (Ergo: "user does not accept DMs")
// 407 ERR_TOOMANYTARGETS     — za duzo celow / duplikaty
// 489 ERR_SECUREONLYCHAN     — kanal tylko dla polaczen TLS
// FAIL PRIVMSG|NOTICE ...    — IRCv3 standard replies (Ergo: np. INVALID_TARGET)
// FAIL BATCH ...             — odrzucony draft/multiline batch (Ergo: MULTILINE_INVALID, MULTILINE_MAX_*)
const REJECTION_NUMERICS = new Set(['401', '403', '404', '407', '477', '482', '489', '531', '716'])
const FAIL_COMMANDS = new Set(['PRIVMSG', 'NOTICE', 'BATCH'])

/** Parsuje surowa linie serwera. Zwraca Rejection tylko dla numerykow odmowy. */
export function parseRejection(line: string): Rejection | null {
  if (!line) return null
  // Format: [@tags] :prefix NUMERIC nick target :reason
  let rest = line.startsWith('@') ? line.slice(line.indexOf(' ') + 1) : line
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ')
    if (sp < 0) return null
    rest = rest.slice(sp + 1)
  }
  const colon = rest.indexOf(' :')
  const head = (colon >= 0 ? rest.slice(0, colon) : rest).trim().split(/\s+/)
  const reason = colon >= 0 ? rest.slice(colon + 2).trim() : ''
  const numeric = head[0]
  // IRCv3: FAIL <command> <code> [<context>...] :<description> — bez nicka i bez stalej
  // pozycji celu, wiec cel = '' (bez celu), a konteksty zostaja do dopasowania.
  if (numeric === 'FAIL') {
    if (!head[1] || !FAIL_COMMANDS.has(head[1].toUpperCase())) return null
    return { numeric: `FAIL ${head[1]} ${head[2] ?? ''}`.trim(), target: '', reason, contexts: head.slice(3) }
  }
  if (!numeric || !REJECTION_NUMERICS.has(numeric)) return null
  // head = [numeric, ourNick, target?] — target bywa nieobecny (np. 716 bez celu)
  const target = head[2] ?? ''
  return { numeric, target, reason }
}

/**
 * Czy odmowa dotyczy tego celu? Cel IRC jest case-insensitive.
 * Odmowa BEZ celu (np. 716 bez parametru, FAIL bez naszego celu w kontekstach) jest
 * przypisywana TYLKO gdy na tym kliencie trwa dokladnie jedna wysylka — przy kilku
 * rownoleglych nie wiadomo, ktorej dotyczy, wiec ja ignorujemy (zamiast oznaczyc jako
 * odrzucona wysylke, ktora mogla przejsc). Koszt: wtedy taka odmowa daje "nie odmowil".
 */
export function rejectionMatches(rej: Rejection, target: string, inFlight = 1): boolean {
  const t = target.toLowerCase()
  if (rej.contexts?.some(c => c.toLowerCase() === t)) return true
  if (!rej.target) return inFlight === 1
  return rej.target.toLowerCase() === t
}

// Ile wysylek (watchForRejection) trwa teraz na danym kliencie.
const inFlightByClient = new WeakMap<object, number>()

type Cb = (e: any) => void
type RawEmitter = {
  on: (ev: string, cb: Cb) => void
  removeListener?: (ev: string, cb: Cb) => void
  off?: (ev: string, cb: Cb) => void
  connection?: { connected?: boolean }
}

/**
 * Zbiera odmowy dla `target` od momentu wywolania. Zwraca funkcje `stop()`, ktora
 * po `graceMs` oddaje pierwsza dopasowana odmowe albo null.
 * Nasluch startuje PRZED wysylka — inaczej mozna przegapic odmowe przy szybkim serwerze
 * (lokalny Ergo odpowiada w jednostkach milisekund).
 */
export function watchForRejection(client: RawEmitter, target: string, graceMs = 400) {
  let found: Rejection | null = null
  let dropped = false
  const onRaw = (e: { line: string; from_server: boolean }) => {
    if (found || !e?.from_server) return
    const rej = parseRejection(e.line)
    if (rej && rejectionMatches(rej, target, inFlightByClient.get(client) ?? 0)) found = rej
  }
  // Zerwane polaczenie w oknie = brak odmowy NIC nie znaczy (serwer nie mial jak odmowic).
  const onClose = () => { dropped = true }
  client.on('raw', onRaw)
  client.on('socket close', onClose)
  client.on('close', onClose)
  inFlightByClient.set(client, (inFlightByClient.get(client) ?? 0) + 1)
  let attached = true
  const detach = () => {
    if (!attached) return
    attached = false
    inFlightByClient.set(client, Math.max(0, (inFlightByClient.get(client) ?? 1) - 1))
    const rm = client.removeListener ?? client.off
    for (const [ev, cb] of [['raw', onRaw], ['socket close', onClose], ['close', onClose]] as const) {
      try { rm?.call(client, ev, cb) } catch { /* nieistotne */ }
    }
  }
  return {
    /** Czeka `graceMs` (lub od razu, jesli odmowa juz jest) i zwraca wynik. */
    async settle(): Promise<Rejection | null> {
      if (!found) await new Promise(r => setTimeout(r, graceMs))
      detach()
      if (found) return found
      if (dropped || client.connection?.connected === false) {
        return { numeric: DISCONNECTED, target, reason: 'polaczenie zerwane w oknie oczekiwania na odmowe' }
      }
      return null
    },
    cancel: detach,
  }
}

/**
 * Wyslij (`sayAll`) pod nasluchem odmowy. Nasluch startuje PRZED wysylka; jesli `sayAll`
 * rzuci, listener i licznik wysylek sa zwalniane (finally), a blad leci dalej.
 */
export async function sendWithAck(client: RawEmitter, target: string, graceMs: number, sayAll: () => void): Promise<Rejection | null> {
  const w = watchForRejection(client, target, graceMs)
  try {
    sayAll()
    return await w.settle()
  } finally {
    w.cancel()
  }
}

/** Komunikat bledu: mowi CO sie stalo i czego NIE wiemy. */
export function rejectionMessage(rej: Rejection, target: string): string {
  if (rej.numeric === DISCONNECTED) {
    return `NIEPEWNE dostarczenie do ${target}: polaczenie z serwerem zerwalo sie w trakcie wysylki. `
      + 'Nie wiadomo, czy wiadomosc dotarla — sprawdz historie (fetch_history) po ponownym polaczeniu, zanim ponowisz.'
  }
  const hint = rej.numeric === '404'
    ? ' — kanal jest najpewniej moderowany (+m) albo nie masz prawa pisania'
    : rej.numeric === '401'
      ? ' — nie ma takiego uzytkownika (moze byc offline)'
      : ''
  return `NIE DOSTARCZONO do ${target}: serwer odrzucil (${rej.numeric} ${rej.reason})${hint}. `
    + 'Wiadomosc NIE dotarla i nie dotrze — nie ponawiaj bez zmiany uprawnien.'
}
