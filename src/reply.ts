// Reply context (IRCv3 `+draft/reply`). Hanza Talk tags a reply to a specific message with
// `+draft/reply=<msgid>` (ergo's msgid of the quoted line). The plugin used to drop the tag, so the
// agent had no idea which message was being answered. This module keeps a per-connection LRU of
// recently seen PRIVMSGs (msgid -> who/what/where) and formats the quote prepended to the
// notification. Pure, no connection: the CHATHISTORY fallback for a miss lives in server.ts.

export const REPLY_BUFFER_MAX = 500
export const REPLY_QUOTE_MAX_CHARS = 300

export type BufferedMsg = { nick: string; text: string; target: string }

// msgids go back to the server in `CHATHISTORY AROUND <t> msgid=<id>`: tag values are unescaped
// (`\n` -> a real newline), so anything outside this set could inject a raw command. ergo's
// msgids are base32; this is generous but has no space, control char, ',' or ';'.
const MSGID_RE = /^[A-Za-z0-9_\-+/=.:~]{1,128}$/

/**
 * The replied-to msgid from a message's tags (`+draft/reply`, or `draft/reply` without the client
 * prefix). Returns `null` when there is no reply tag, `'malformed'` when there is one but its value
 * is not a usable msgid.
 */
export function replyTagOf(tags: Record<string, string> | undefined): string | null | 'malformed' {
  const v = tags?.['+draft/reply'] ?? tags?.['draft/reply']
  if (v === undefined) return null
  return typeof v === 'string' && MSGID_RE.test(v) ? v : 'malformed'
}

/** Small LRU: Map insertion order, a hit moves the entry to the end. */
export class ReplyBuffer {
  private m = new Map<string, BufferedMsg>()
  constructor(private max = REPLY_BUFFER_MAX) {}

  set(msgid: string, msg: BufferedMsg): void {
    this.m.delete(msgid)
    // one char over the quote limit is kept, so replyPrefix still knows to add `…`
    this.m.set(msgid, { ...msg, text: Array.from(msg.text).slice(0, REPLY_QUOTE_MAX_CHARS + 1).join('') })
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value as string)
  }

  get(msgid: string): BufferedMsg | undefined {
    const v = this.m.get(msgid)
    if (v) { this.m.delete(msgid); this.m.set(msgid, v) }
    return v
  }

  get size(): number { return this.m.size }
}

// Quoted text is someone else's words: it must not be able to close the quote and fake the
// framing the agent trusts ([verified-operator], [DM from …], <nick>). Brackets, quote marks and
// angle brackets are swapped for look-alikes that are not markers.
const DEFANG: Record<string, string> = { '[': '(', ']': ')', '„': '"', '”': '"', '<': '‹', '>': '›' }
const defang = (t: string) => t.replace(/[\[\]„”<>]/g, (c) => DEFANG[c])

/** `[odpowiedź na <nick>: „<quote>”] ` — newlines collapsed, at most 300 chars, `…` when cut, defanged. */
export function replyPrefix(quoted: { nick: string; text: string } | null, msgid: string): string {
  if (!quoted) return `[odpowiedź na wiadomość ${msgid}, treść niedostępna] `
  const flat = Array.from(quoted.text.replace(/\s*[\r\n]+\s*/g, ' '))
  const q = flat.length > REPLY_QUOTE_MAX_CHARS ? flat.slice(0, REPLY_QUOTE_MAX_CHARS).join('') + '…' : flat.join('')
  return `[odpowiedź na ${defang(quoted.nick.replace(/\s+/g, ''))}: „${defang(q)}”] `
}
