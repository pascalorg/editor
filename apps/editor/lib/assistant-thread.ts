import type { FileUIPart, UIMessage } from 'ai'

/**
 * The assistant panel's thread: what stays in memory, what is stored, and what a request sends.
 */

/** Messages kept in memory and in storage, and sent with a request (the server's limit too). */
export const HISTORY_LIMIT = 60
/** A tool's result can be a large scene dump; the stored thread only needs enough to show it. */
export const STORED_OUTPUT_CHARS = 4000

/** What an attached image becomes once it is no longer kept: a note the model can read. */
export const imageNote = (part: FileUIPart) =>
  ({ type: 'text', text: `[Attached image ${part.filename ?? ''} — not kept]\n` }) as const

/**
 * The live thread, bounded once a request is done: the last `HISTORY_LIMIT` messages, and an
 * image kept only on the newest request (older ones become a note, as in storage). Returns the
 * same array when there is nothing to drop.
 */
export function compactThread(messages: UIMessage[]): UIMessage[] {
  const recent = messages.length > HISTORY_LIMIT ? messages.slice(-HISTORY_LIMIT) : messages
  let newestUser = recent.length - 1
  while (newestUser >= 0 && recent[newestUser]!.role !== 'user') newestUser--
  let changed = recent !== messages
  const compacted = recent.map((message, index) => {
    if (index === newestUser || !message.parts.some((part) => part.type === 'file')) return message
    changed = true
    return {
      ...message,
      parts: message.parts.map((part) => (part.type === 'file' ? imageNote(part) : part)),
    }
  })
  return changed ? compacted : messages
}

/**
 * What a request sends: the last `HISTORY_LIMIT` messages, the replies as their text only (the
 * server keeps nothing else of them), and an image only on the newest message.
 */
export function outgoingMessages(messages: UIMessage[]): UIMessage[] {
  const recent = messages.slice(-HISTORY_LIMIT)
  const newest = recent.length - 1
  return recent.flatMap((message, index): UIMessage[] => {
    const parts = message.parts.flatMap((part): UIMessage['parts'] => {
      if (part.type === 'text') return part.text ? [{ type: 'text', text: part.text }] : []
      if (part.type !== 'file' || message.role !== 'user') return []
      if (index !== newest) return [imageNote(part)]
      return [
        {
          type: 'file',
          mediaType: part.mediaType,
          ...(part.filename ? { filename: part.filename } : {}),
          url: part.url,
        },
      ]
    })
    if (parts.length === 0 || (message.role !== 'user' && message.role !== 'assistant')) return []
    return [{ id: message.id, role: message.role, parts }]
  })
}

/** The provider part of a `provider:model` id (`vendor/model` is a gateway id). */
export function modelProvider(id: string): string {
  const colon = id.indexOf(':')
  if (colon > 0) return id.slice(0, colon)
  return id.includes('/') ? 'gateway' : id
}

