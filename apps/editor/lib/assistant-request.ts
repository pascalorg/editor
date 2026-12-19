import type { UIMessage } from 'ai'
import { z } from 'zod'

/**
 * The assistant route's input, checked on the server: the browser's own limits are not a
 * boundary. A request is read only up to `MAX_BODY_BYTES`, and what reaches the model is rebuilt
 * from the parts it may carry:
 * - a user message: text, and on the newest message only, one image whose bytes are verified;
 * - an assistant message: its text only. Tool calls and results from earlier turns are dropped,
 *   so a caller cannot hand the model a tool result it never got; the model reads the project
 *   again when it needs to.
 */

/** The largest image a request may attach, decoded (the panel's limit too). */
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024
/**
 * A 6 MB image as a base64 data URL (8 MB), plus room for the conversation. It stays under the
 * 10 MB that Next buffers for a route behind `proxy.ts` (`proxyClientMaxBodySize`): a longer body
 * reaches the route cut short, and is refused here as too large rather than read as broken JSON.
 */
export const MAX_BODY_BYTES = 9 * 1024 * 1024
/** Messages a request may carry (the panel keeps the last 60). */
export const MAX_MESSAGES = 60
const MAX_TEXT_CHARS = 20_000
const MAX_TOTAL_TEXT_CHARS = 400_000
const MAX_PARTS = 400

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
type ImageType = (typeof IMAGE_TYPES)[number]

export class AssistantRequestError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const invalid = (message: string) => new AssistantRequestError(400, 'invalid_request', message)

/** Reads the body as JSON, refusing past `limit` bytes before anything is parsed. */
export async function readJsonBody(request: Request, limit = MAX_BODY_BYTES): Promise<unknown> {
  const tooLarge = () =>
    new AssistantRequestError(413, 'too_large', `The request is over ${limit / 1024 / 1024} MB.`)
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw tooLarge()
  if (!request.body) throw invalid('The request has no body.')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      throw tooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw invalid('The request is not valid JSON.')
  }
}

const textPart = z.object({ type: z.literal('text'), text: z.string().max(MAX_TEXT_CHARS) })
const filePart = z.object({
  type: z.literal('file'),
  mediaType: z.enum(IMAGE_TYPES),
  filename: z.string().max(255).optional(),
  url: z.string(),
})
const messageId = z.string().min(1).max(128)

const userMessage = z.object({
  id: messageId,
  role: z.literal('user'),
  parts: z
    .array(z.discriminatedUnion('type', [textPart, filePart]))
    .min(1)
    .max(8),
})
// Any part type is read past; only text is kept.
const assistantMessage = z.object({
  id: messageId,
  role: z.literal('assistant'),
  parts: z.array(z.looseObject({ type: z.string().max(64) })).max(MAX_PARTS),
})

const requestBody = z.object({
  /** The chat the panel keeps per project: undo belongs to it. */
  id: z.string().min(1).max(128),
  model: z.string().min(1).max(200).optional(),
  messages: z
    .array(z.discriminatedUnion('role', [userMessage, assistantMessage]))
    .min(1)
    .max(MAX_MESSAGES),
})

const SIGNATURES: Record<ImageType, (bytes: Uint8Array) => boolean> = {
  'image/png': (b) =>
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => b[index] === byte),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) =>
    String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...b.subarray(8, 12)) === 'WEBP',
}

/** A `data:` URL of the declared image type, at most `MAX_IMAGE_BYTES`, whose bytes are that type. */
export function verifiedImageUrl(url: string, mediaType: ImageType): string {
  const match = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(url)
  if (!match || match[1] !== mediaType) {
    throw invalid('An attached image must be a PNG, JPEG or WebP sent inline.')
  }
  const base64 = match[2]!
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  if ((base64.length * 3) / 4 - padding > MAX_IMAGE_BYTES) {
    throw new AssistantRequestError(413, 'too_large', 'An attached image is over 6 MB.')
  }
  const bytes = Buffer.from(base64, 'base64')
  if (!SIGNATURES[mediaType](bytes)) throw invalid(`The attached image is not a ${mediaType} file.`)
  return url
}

export type AssistantRequest = { chatId: string; model: string | null; messages: UIMessage[] }

/** The request as the model may see it, or an `AssistantRequestError`. */
export function parseAssistantRequest(body: unknown): AssistantRequest {
  const parsed = requestBody.safeParse(body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw invalid(
      issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'The request is not valid.',
    )
  }
  const { id, model, messages } = parsed.data
  const last = messages.length - 1
  if (messages[last]!.role !== 'user') throw invalid('The last message must be the user’s.')

  let totalText = 0
  const rebuilt: UIMessage[] = []
  for (const [index, message] of messages.entries()) {
    const parts: UIMessage['parts'] = []
    if (message.role === 'user') {
      const files = message.parts.filter((part) => part.type === 'file')
      if (files.length > 0 && index !== last) {
        throw invalid('Only the newest message may attach an image.')
      }
      if (files.length > 1) throw invalid('Attach one image at a time.')
      for (const part of message.parts) {
        if (part.type === 'text') parts.push({ type: 'text', text: part.text })
        else
          parts.push({
            type: 'file',
            mediaType: part.mediaType,
            ...(part.filename ? { filename: part.filename } : {}),
            url: verifiedImageUrl(part.url, part.mediaType),
          })
      }
    } else {
      for (const part of message.parts) {
        const text = (part as { text?: unknown }).text
        if (part.type === 'text' && typeof text === 'string' && text) {
          parts.push({ type: 'text', text: text.slice(0, MAX_TEXT_CHARS) })
        }
      }
      if (parts.length === 0) continue
    }
    for (const part of parts) if (part.type === 'text') totalText += part.text.length
    rebuilt.push({ id: message.id, role: message.role, parts })
  }
  if (totalText > MAX_TOTAL_TEXT_CHARS) {
    throw new AssistantRequestError(413, 'too_large', 'The conversation is too long; clear it.')
  }
  return { chatId: id, model: model ?? null, messages: rebuilt }
}
