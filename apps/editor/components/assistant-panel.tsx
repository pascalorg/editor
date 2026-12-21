'use client'

import { Chat, useChat } from '@ai-sdk/react'
import { randomId, usePascalI18n } from '@pascal-app/core'
import { SaveFlushError } from '@pascal-app/editor'
import { DefaultChatTransport, type FileUIPart, type UIMessage } from 'ai'
import {
  ArrowUp,
  Check,
  CircleAlert,
  ImagePlus,
  LoaderCircle,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import { useParams } from 'next/navigation'
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { AssistantModelOption } from '@/lib/assistant-models'
import {
  compactThread,
  HISTORY_LIMIT,
  imageNote,
  modelProvider,
  outgoingMessages,
  STORED_OUTPUT_CHARS,
} from '@/lib/assistant-thread'
import { flushEditorSave, holdEditorReadOnly, reloadEditorScene } from '@/lib/editor-save-flush'
import { cn } from '@/lib/utils'

const SUGGESTIONS = [
  /* i18n */ {
    id: 'app.assistant.suggestion.summarise',
    message: 'Summarise what is on this floor',
  },
  /* i18n */ {
    id: 'app.assistant.suggestion.bedroom',
    message: 'Add a 4 × 3 m bedroom with a door and a window',
  },
  /* i18n */ {
    id: 'app.assistant.suggestion.furnishKitchen',
    message: 'Furnish the kitchen with catalog furniture',
  },
  /* i18n */ {
    id: 'app.assistant.suggestion.paintLivingRoom',
    message: 'Paint the living room walls a warm white',
  },
]

// The conversation of each project opened on this page, so switching sidebar tabs (which
// unmounts the panel) keeps the thread. Only the most recently used few stay in memory: the
// rest are already in this browser's storage and come back from there.
const chats = new Map<string, Chat<UIMessage>>()
const MAX_LIVE_CHATS = 4

const historyKey = (sceneId: string) => `pascal.assistant.chat:${sceneId}`

function storedHistory(sceneId: string): UIMessage[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(historyKey(sceneId)) ?? '[]')
    return Array.isArray(parsed) ? (parsed as UIMessage[]) : []
  } catch {
    return []
  }
}

function storeHistory(sceneId: string, messages: UIMessage[]) {
  const trimmed = messages.slice(-HISTORY_LIMIT).map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      // An attached image is a data URL of megabytes: the thread keeps a note of it.
      if (part.type === 'file') return imageNote(part)
      const output = (part as { output?: unknown }).output
      if (output === undefined) return part
      const text = typeof output === 'string' ? output : JSON.stringify(output)
      return text.length > STORED_OUTPUT_CHARS
        ? { ...part, output: `${text.slice(0, STORED_OUTPUT_CHARS)}…` }
        : part
    }),
  }))
  try {
    if (trimmed.length === 0) localStorage.removeItem(historyKey(sceneId))
    else localStorage.setItem(historyKey(sceneId), JSON.stringify(trimmed))
  } catch {
    // Full or blocked storage: the thread still lasts for this page.
  }
}

// Undo belongs to this page's conversation, so each page gets its own chat id per project, kept
// for the life of the page even when the project's thread leaves memory.
const chatIds = new Map<string, string>()

function pageChatId(sceneId: string): string {
  let id = chatIds.get(sceneId)
  if (!id) {
    id = `assistant-${sceneId}-${randomId(21)}`.slice(0, 128)
    chatIds.set(sceneId, id)
  }
  return id
}

function chatFor(sceneId: string): Chat<UIMessage> {
  let chat = chats.get(sceneId)
  if (chat) {
    // Most recently used goes last.
    chats.delete(sceneId)
    chats.set(sceneId, chat)
    return chat
  }
  const created: Chat<UIMessage> = new Chat({
    id: pageChatId(sceneId),
    messages: storedHistory(sceneId),
    // Stored and bounded when a request ends, whether or not the panel is open then.
    onFinish: ({ messages }) => {
      const compacted = compactThread(messages)
      storeHistory(sceneId, compacted)
      if (compacted !== messages) created.messages = compacted
    },
    transport: new DefaultChatTransport({
      api: `/api/scenes/${sceneId}/assistant`,
      prepareSendMessagesRequest: ({ id, messages, body }) => ({
        body: { ...body, id, messages: outgoingMessages(messages) },
      }),
    }),
  })
  chat = created
  chats.set(sceneId, chat)
  for (const [id, live] of chats) {
    if (chats.size <= MAX_LIVE_CHATS) break
    if (id === sceneId || live.status === 'submitted' || live.status === 'streaming') continue
    chats.delete(id)
  }
  return chat
}

// The server's limit too (`lib/assistant-request.ts`).
const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']

/** The attached image as a chat file part (a data URL the model reads). */
async function imagePart(file: File): Promise<FileUIPart[]> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  return [{ type: 'file', mediaType: file.type, filename: file.name, url }]
}

const MODEL_STORAGE_KEY = 'pascal.assistant.model'

function storedModel(): string | null {
  try {
    return localStorage.getItem(MODEL_STORAGE_KEY)
  } catch {
    return null
  }
}

function storeModel(id: string) {
  try {
    localStorage.setItem(MODEL_STORAGE_KEY, id)
  } catch {
    // Remembering the choice is a convenience only.
  }
}

type ModelDiscovery =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'unavailable' }
  | { state: 'ready'; models: AssistantModelOption[] }

/**
 * The models the server offers, and the one this viewer chose. Nothing is chosen for them: a
 * remembered model is used only while the server still offers it, and with none the panel waits
 * for a pick. A pick that moves to another provider waits for them to confirm it, since the
 * conversation and the project then go to that provider.
 */
function useAssistantModels(sceneId: string) {
  const [discovery, setDiscovery] = useState<ModelDiscovery>({ state: 'loading' })
  const [model, setModelState] = useState<string | null>(null)
  // The last provider used here, even when its model is gone (a local model no longer running).
  const [previous, setPrevious] = useState<string | null>(null)
  const [pending, setPending] = useState<AssistantModelOption | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setDiscovery({ state: 'loading' })
    fetch(`/api/scenes/${sceneId}/assistant`, { cache: 'no-store' })
      .then((response) =>
        response.ok
          ? (response.json() as Promise<{ available?: boolean; models?: AssistantModelOption[] }>)
          : null,
      )
      .catch(() => null)
      .then((result) => {
        if (cancelled) return
        if (!result || !Array.isArray(result.models)) {
          setDiscovery({ state: 'failed' })
          return
        }
        if (result.available === false) {
          setDiscovery({ state: 'unavailable' })
          return
        }
        setDiscovery({ state: 'ready', models: result.models })
        const remembered = storedModel()
        setPrevious(remembered)
        setModelState(
          remembered && result.models.some((option) => option.id === remembered)
            ? remembered
            : null,
        )
      })
    return () => {
      cancelled = true
    }
  }, [sceneId, attempt])

  const apply = (option: AssistantModelOption) => {
    setModelState(option.id)
    setPrevious(option.id)
    setPending(null)
    storeModel(option.id)
  }
  const choose = (id: string) => {
    if (discovery.state !== 'ready') return
    const option = discovery.models.find((candidate) => candidate.id === id)
    if (!option) return
    const from = model ?? previous
    if (from && modelProvider(from) !== modelProvider(option.id)) setPending(option)
    else apply(option)
  }
  return {
    discovery,
    model,
    pending,
    choose,
    confirm: () => pending && apply(pending),
    cancel: () => setPending(null),
    retry: () => setAttempt((count) => count + 1),
  }
}

async function undoAvailable(sceneId: string, chatId: string): Promise<boolean> {
  const response = await fetch(
    `/api/scenes/${sceneId}/assistant/undo?chat=${encodeURIComponent(chatId)}`,
    { cache: 'no-store' },
  )
  if (!response.ok) return false
  return ((await response.json()) as { available?: boolean }).available === true
}

type UndoOutcome = 'undone' | 'conflict' | 'changed' | 'nothing' | 'failed'

/** Takes back the last request's changes on the server, keeping every edit made since. */
async function undoLastTurn(sceneId: string, chatId: string): Promise<UndoOutcome> {
  const response = await fetch(`/api/scenes/${sceneId}/assistant/undo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat: chatId }),
  })
  if (response.ok) {
    const { announced } = (await response.json()) as { announced?: boolean }
    // The live feed did not carry it: have the editor load the undone project itself.
    if (!announced) await reloadEditorScene(sceneId)
    return 'undone'
  }
  const { error } = (await response.json().catch(() => ({}))) as { error?: string }
  if (error === 'undo_conflict') return 'conflict'
  if (error === 'version_conflict') return 'changed'
  if (error === 'nothing_to_undo') return 'nothing'
  return 'failed'
}

function toolLabel(name: string): string {
  const words = name.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

type ToolPart = Extract<UIMessage['parts'][number], { type: 'dynamic-tool' }>

/** Why a tool call failed: a thrown error, or the `{ error }` a refusal returns. */
function toolError(part: ToolPart): string | null {
  if (part.state === 'output-error') return part.errorText
  if (
    part.state === 'output-available' &&
    typeof part.output === 'object' &&
    part.output !== null &&
    'error' in part.output
  ) {
    return String((part.output as { error: unknown }).error)
  }
  return null
}

/** A refusal's message, without the JSON envelope the MCP tools wrap it in. */
function refusalMessage(error: string): string {
  try {
    const parsed = JSON.parse(error) as { message?: unknown; error?: unknown }
    if (typeof parsed.message === 'string') return parsed.message
    if (typeof parsed.error === 'string') return parsed.error
  } catch {
    // Plain text already.
  }
  return error
}

function ToolActivity({ part }: { part: ToolPart }) {
  const error = toolError(part)
  const running = part.state === 'input-streaming' || part.state === 'input-available'
  return (
    <div className="flex flex-col text-[11px] text-muted-foreground">
      <div className="flex items-center gap-1.5">
        {running ? (
          <LoaderCircle className="h-3 w-3 animate-spin" />
        ) : error !== null ? (
          <CircleAlert className="h-3 w-3 text-amber-500" />
        ) : (
          <Check className="h-3 w-3 text-emerald-500" />
        )}
        <span className={cn(error !== null && 'text-amber-500/90')}>
          {toolLabel(part.toolName)}
        </span>
      </div>
      {error !== null && (
        <p className="ml-[18px] line-clamp-2 text-muted-foreground/80" title={error}>
          {refusalMessage(error)}
        </p>
      )}
    </div>
  )
}

/** `**bold**` and `` `code` `` inside one line of a reply. */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((piece, index) => {
    if (piece.startsWith('**') && piece.endsWith('**') && piece.length > 4)
      return <strong key={index}>{piece.slice(2, -2)}</strong>
    if (piece.startsWith('`') && piece.endsWith('`') && piece.length > 2)
      return (
        <code className="rounded bg-muted px-1 font-mono text-[12px]" key={index}>
          {piece.slice(1, -1)}
        </code>
      )
    return piece
  })
}

/** The little Markdown models reply with: paragraphs, bullet lists, bold and code. */
function ReplyText({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  let bullets: string[] = []
  const flush = () => {
    if (bullets.length === 0) return
    blocks.push(
      <ul className="list-disc space-y-0.5 pl-4" key={blocks.length}>
        {bullets.map((item, index) => (
          <li key={index}>{inline(item)}</li>
        ))}
      </ul>,
    )
    bullets = []
  }
  for (const line of text.split('\n')) {
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/)
    if (bullet) {
      bullets.push(bullet[1]!)
      continue
    }
    flush()
    if (line.trim()) blocks.push(<p key={blocks.length}>{inline(line.replace(/^#+\s*/, ''))}</p>)
  }
  flush()
  return <div className="flex flex-col gap-1.5 text-sm leading-relaxed">{blocks}</div>
}

function MessageView({ message }: { message: UIMessage }) {
  const i18n = usePascalI18n()
  if (message.role === 'user') {
    const text = message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('')
    const images = message.parts.filter((part) => part.type === 'file')
    return (
      <div className="ml-6 flex flex-col gap-1.5 self-end rounded-xl bg-muted px-3 py-2 text-sm">
        {images.map((image, index) => (
          <img
            alt={
              image.filename ??
              i18n._({ id: 'app.assistant.attachedImage', message: 'Attached image' })
            }
            className="max-h-40 rounded-md object-contain"
            key={index}
            src={image.url}
          />
        ))}
        {text && <span className="whitespace-pre-wrap">{text}</span>}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-1.5">
      {message.parts.map((part, index) => {
        if (part.type === 'text') {
          return part.text ? <ReplyText key={index} text={part.text} /> : null
        }
        if (part.type === 'dynamic-tool') return <ToolActivity key={index} part={part} />
        return null
      })}
    </div>
  )
}

/** A server refusal's message, without its JSON envelope. */
function errorText(message: string): string {
  try {
    const parsed = JSON.parse(message) as { message?: unknown; error?: unknown }
    if (typeof parsed.message === 'string') return parsed.message
    if (typeof parsed.error === 'string') return parsed.error
  } catch {
    // Plain text already.
  }
  return message
}

function SetupNotice() {
  const i18n = usePascalI18n()
  return (
    <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs leading-relaxed">
      <p className="font-medium text-foreground">
        {i18n._({ id: 'app.assistant.setup.title', message: 'The assistant needs a model' })}
      </p>
      <p className="mt-1 text-muted-foreground">
        {i18n._({
          id: 'app.assistant.setup.addKey',
          message:
            'Add a key for any one provider to the .env.local file at the repository root, then restart the dev server:',
        })}
      </p>
      <pre className="mt-2 whitespace-pre-wrap rounded-md bg-background px-2 py-1.5 font-mono text-[11px]">
        {/* i18n-ignore: environment variable names, not display copy */}
        {`GOOGLE_GENERATIVE_AI_API_KEY=…
ANTHROPIC_API_KEY=…
OPENAI_API_KEY=…
AI_GATEWAY_API_KEY=…`}
      </pre>
      <p className="mt-2 text-muted-foreground">
        {i18n._({
          id: 'app.assistant.setup.ollama',
          message: 'Or run Ollama on this computer: its models appear here without a key.',
        })}
      </p>
    </div>
  )
}

export function AssistantPanel() {
  const i18n = usePascalI18n()
  const { id: sceneId } = useParams<{ id: string }>()
  const chat = chatFor(sceneId)
  const { messages, sendMessage, status, stop, error, clearError, setMessages } = useChat({ chat })
  const { discovery, model, pending, choose, confirm, cancel, retry } = useAssistantModels(sceneId)
  const [input, setInput] = useState('')
  // A floor plan, sketch or room photo for the model to read and build from.
  const [image, setImage] = useState<File | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [undoable, setUndoable] = useState(false)
  // A send or an undo on its way (saving the editor's edits first): one at a time.
  const [acting, setActing] = useState(false)
  const actingRef = useRef(false)
  const [note, setNote] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const busy = status === 'submitted' || status === 'streaming'
  const models = discovery.state === 'ready' ? discovery.models : null
  const notConfigured = models?.length === 0
  // Requests wait for the models to be known and one to be chosen (and confirmed).
  const canSend = models !== null && model !== null && pending === null && !acting

  /**
   * Runs one send or undo at a time, to its end: a send until the request it starts is done. While
   * it runs (with this panel open or not) the editor only shows the project: an edit made
   * meanwhile would be overwritten by the assistant's next change, or counted as its own.
   */
  const exclusively = async (run: () => Promise<void>) => {
    if (actingRef.current || busy) return
    actingRef.current = true
    setActing(true)
    const releaseReadOnly = holdEditorReadOnly(sceneId)
    try {
      await run()
    } finally {
      releaseReadOnly()
      actingRef.current = false
      setActing(false)
    }
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, status])

  // A thread changed here (cleared) is stored too; a finished request is stored by the chat.
  useEffect(() => {
    if (!busy) storeHistory(sceneId, messages)
  }, [busy, messages, sceneId])

  // Once a request is done, its changes can be undone if it made any.
  useEffect(() => {
    if (busy) return
    let live = true
    void undoAvailable(sceneId, chat.id)
      .catch(() => false)
      .then((available) => {
        if (live) setUndoable(available)
      })
    return () => {
      live = false
    }
  }, [busy, sceneId, chat.id])

  /** Why the editor's edits could not be saved, for the note under the thread. */
  const saveFailure = (failure: unknown) => {
    const reason = failure instanceof SaveFlushError ? failure.reason : null
    if (reason === 'paused')
      return i18n._({
        id: 'app.assistant.saveFailedPreview',
        message:
          'Close the version preview first: your latest edits are not saved while it is open.',
      })
    if (reason === 'blocked')
      return i18n._({
        id: 'app.assistant.saveFailedBlocked',
        message:
          'Autosave held back a change that would empty the project, so nothing was sent. Check the project, then try again.',
      })
    return i18n._({
      id: 'app.assistant.saveFailed',
      message: 'Couldn’t save your latest edits, so nothing was done. Try again.',
    })
  }

  const send = async (text: string) => {
    const attached = image
    const trimmed =
      text.trim() ||
      (attached
        ? i18n._({
            id: 'app.assistant.buildAttachedPlan',
            message: 'Build this floor plan in the project, room by room.',
          })
        : '')
    if (!trimmed || !canSend) return
    await exclusively(async () => {
      setInput('')
      setImage(null)
      setNote(null)
      if (error) clearError()
      // Edits not yet autosaved go first: the request works on the saved project, so it does
      // not start on a copy without them. The request is handed back to try again.
      const failure = await flushEditorSave(sceneId).then(
        () => null,
        (reason: unknown) => reason ?? new Error('save failed'),
      )
      if (failure) {
        setInput(text)
        setImage(attached ?? null)
        setNote(saveFailure(failure))
        return
      }
      setUndoable(false)
      const files = attached ? await imagePart(attached) : undefined
      await sendMessage({ text: trimmed, ...(files ? { files } : {}) }, { body: { model } })
    })
  }

  const undo = () =>
    exclusively(async () => {
      setNote(null)
      // Edits not yet saved go first, so the undo weighs them like any other edit since.
      const failure = await flushEditorSave(sceneId).then(
        () => null,
        (reason: unknown) => reason ?? new Error('save failed'),
      )
      if (failure) {
        setNote(saveFailure(failure))
        return
      }
      const outcome = await undoLastTurn(sceneId, chat.id).catch((): UndoOutcome => 'failed')
      if (outcome === 'undone' || outcome === 'nothing') setUndoable(false)
      setNote(
        outcome === 'undone'
          ? i18n._({
              id: 'app.assistant.undone',
              message: 'The last request’s changes were undone.',
            })
          : outcome === 'conflict'
            ? i18n._({
                id: 'app.assistant.undoConflict',
                message:
                  'Can’t undo: what the assistant changed has been edited since. Undo those edits first, or change it by hand.',
              })
            : outcome === 'changed'
              ? i18n._({
                  id: 'app.assistant.undoRaced',
                  message: 'The project changed while undoing, so nothing was undone. Try again.',
                })
              : outcome === 'nothing'
                ? i18n._({
                    id: 'app.assistant.undoNothing',
                    message: 'There is nothing left to undo.',
                  })
                : i18n._({ id: 'app.assistant.undoFailed', message: 'Undo failed.' }),
      )
    })

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    void send(input)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Keep editor shortcuts (V, M, Delete…) from firing while typing.
    event.stopPropagation()
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void send(input)
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-3 pt-3 pb-2">
        <div className="flex items-center gap-1.5 font-medium text-sm">
          <Sparkles className="h-4 w-4" />
          {i18n._({ id: 'app.assistant.title', message: 'Assistant' })}
        </div>
        <div className="flex min-w-0 items-center gap-1">
          {models && models.length > 0 && (
            <select
              aria-label={i18n._({ id: 'app.assistant.model', message: 'Model' })}
              className="min-w-0 max-w-44 truncate rounded-md border border-border bg-background px-1.5 py-1 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
              disabled={busy}
              onChange={(event) => choose(event.target.value)}
              value={pending?.id ?? model ?? ''}
            >
              <option disabled value="">
                {i18n._({ id: 'app.assistant.chooseModel', message: 'Choose a model…' })}
              </option>
              {[...new Set(models.map((option) => option.provider))].map((provider) => (
                <optgroup key={provider} label={provider}>
                  {models
                    .filter((option) => option.provider === provider)
                    .map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          )}
          {undoable && !busy && (
            <button
              aria-label={i18n._({
                id: 'app.assistant.undoLastRequest',
                message: 'Undo the last request’s changes',
              })}
              className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              disabled={acting}
              onClick={() => void undo()}
              title={i18n._({
                id: 'app.assistant.undoLastRequest',
                message: 'Undo the last request’s changes',
              })}
              type="button"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>
          )}
          {messages.length > 0 && (
            <button
              aria-label={i18n._({
                id: 'app.assistant.clearConversation',
                message: 'Clear conversation',
              })}
              className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              disabled={busy}
              onClick={() => setMessages([])}
              type="button"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-3 pb-3" ref={scrollRef}>
        {messages.length === 0 && models !== null && models.length > 0 && (
          <div className="flex flex-col gap-2 pt-2">
            <p className="text-muted-foreground text-xs leading-relaxed">
              {i18n._({
                id: 'app.assistant.intro',
                message:
                  'Describe a change and the assistant builds it in this project. Changes save and show in the editor as it works.',
              })}
            </p>
            {SUGGESTIONS.map((descriptor) => {
              const suggestion = i18n._(descriptor)
              return (
                <button
                  className="rounded-lg bg-muted/40 px-2.5 py-2 text-left text-muted-foreground text-xs hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                  disabled={!canSend}
                  key={descriptor.id}
                  onClick={() => void send(suggestion)}
                  type="button"
                >
                  {suggestion}
                </button>
              )
            })}
          </div>
        )}
        {messages.map((message) => (
          <MessageView key={message.id} message={message} />
        ))}
        {note && <p className="text-muted-foreground text-xs">{note}</p>}
        {status === 'submitted' && (
          <div className="flex items-center gap-1.5 text-muted-foreground text-xs">
            <LoaderCircle className="h-3 w-3 animate-spin" />
            {i18n._({ id: 'app.assistant.thinking', message: 'Thinking…' })}
          </div>
        )}
        {pending && (
          <div className="rounded-lg border border-amber-500/50 bg-amber-500/5 p-3 text-xs leading-relaxed">
            <p className="text-foreground">
              {i18n._({
                id: 'app.assistant.confirmProvider',
                message:
                  'Switch to {model}? From your next request, this conversation, the project and any image you attach go to {provider}.',
                values: { model: pending.label, provider: pending.provider },
              })}
            </p>
            <div className="mt-2 flex gap-2">
              <button
                className="rounded-md bg-primary px-2.5 py-1 font-medium text-primary-foreground hover:bg-primary/90"
                onClick={confirm}
                type="button"
              >
                {i18n._({ id: 'app.assistant.confirmProviderSwitch', message: 'Switch' })}
              </button>
              <button
                className="rounded-md border border-border px-2.5 py-1 font-medium hover:bg-muted"
                onClick={cancel}
                type="button"
              >
                {i18n._({ id: 'app.assistant.confirmProviderCancel', message: 'Cancel' })}
              </button>
            </div>
          </div>
        )}
        {discovery.state === 'ready' && models!.length > 0 && !model && !pending && (
          <p className="text-muted-foreground text-xs">
            {i18n._({
              id: 'app.assistant.chooseModelFirst',
              message: 'Choose a model above to start. Requests go to the provider it names.',
            })}
          </p>
        )}
        {discovery.state === 'failed' && (
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs leading-relaxed">
            <p className="text-muted-foreground">
              {i18n._({
                id: 'app.assistant.modelsFailed',
                message: 'Couldn’t load the models, so the assistant can’t send anything yet.',
              })}
            </p>
            <button
              className="mt-2 rounded-md border border-border px-2.5 py-1 font-medium hover:bg-muted"
              onClick={retry}
              type="button"
            >
              {i18n._({ id: 'app.assistant.modelsRetry', message: 'Try again' })}
            </button>
          </div>
        )}
        {discovery.state === 'unavailable' && (
          <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs leading-relaxed">
            <p className="font-medium text-foreground">
              {i18n._({
                id: 'app.assistant.unavailable.title',
                message: 'The assistant can’t run on this server',
              })}
            </p>
            <p className="mt-1 text-muted-foreground">
              {i18n._({
                id: 'app.assistant.unavailable.body',
                message:
                  'Its tools need Bun and the editor’s source tree, which this install (such as the Docker image) does not include. Set PASCAL_ASSISTANT_MCP_URL to a running Pascal MCP service to use it here.',
              })}
            </p>
          </div>
        )}
        {notConfigured ? (
          <SetupNotice />
        ) : (
          error && (
            <div className="rounded-lg border border-destructive/50 px-3 py-2 text-destructive text-xs">
              {errorText(error.message) ||
                i18n._({
                  id: 'app.assistant.stoppedWithError',
                  message: 'The assistant stopped with an error.',
                })}
              {models && models.length > 1 && (
                <p className="mt-1 text-muted-foreground">
                  {i18n._({
                    id: 'app.assistant.tryAnotherModel',
                    message: 'You can pick another model from the menu above and try again.',
                  })}
                </p>
              )}
            </div>
          )
        )}
      </div>

      <form className="border-border/50 border-t p-3" onSubmit={onSubmit}>
        {image && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 text-muted-foreground text-xs">
            <span className="truncate">{image.name}</span>
            <button
              aria-label={i18n._({ id: 'app.assistant.removeImage', message: 'Remove image' })}
              className="rounded p-0.5 hover:bg-muted hover:text-foreground"
              onClick={() => setImage(null)}
              type="button"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        <div className="flex items-end gap-2 rounded-xl border border-border bg-background px-3 py-2 focus-within:ring-2 focus-within:ring-ring">
          <input
            accept="image/png,image/jpeg,image/webp"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              if (!IMAGE_TYPES.includes(file.type)) {
                setNote(
                  i18n._({
                    id: 'app.assistant.imageType',
                    message: 'Attach a PNG, JPEG or WebP image.',
                  }),
                )
                return
              }
              if (file.size > MAX_IMAGE_BYTES) {
                setNote(
                  i18n._({
                    id: 'app.assistant.imageTooLarge',
                    message: 'That image is over 6 MB; attach a smaller one.',
                  }),
                )
                return
              }
              setImage(file)
            }}
            ref={fileRef}
            type="file"
          />
          <button
            aria-label={i18n._({
              id: 'app.assistant.attachImage',
              message: 'Attach a floor plan or photo',
            })}
            className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
            disabled={busy || !canSend}
            onClick={() => fileRef.current?.click()}
            title={i18n._({
              id: 'app.assistant.attachImage',
              message: 'Attach a floor plan or photo',
            })}
            type="button"
          >
            <ImagePlus className="h-3.5 w-3.5" />
          </button>
          <textarea
            className="max-h-40 min-h-[2.5rem] flex-1 resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={i18n._({
              id: 'app.assistant.placeholder',
              message: 'Ask the assistant to build or change something…',
            })}
            rows={2}
            value={input}
          />
          {busy ? (
            <button
              aria-label={i18n._({ id: 'app.assistant.stop', message: 'Stop' })}
              className="rounded-lg bg-muted p-1.5 text-foreground hover:bg-muted/80"
              onClick={() => stop()}
              type="button"
            >
              <Square className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              aria-label={i18n._({ id: 'app.assistant.send', message: 'Send' })}
              className="rounded-lg bg-primary p-1.5 text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
              disabled={!canSend || (!input.trim() && !image)}
              type="submit"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
