import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  toUIMessageStream,
} from 'ai'
import { listAssistantModels, resolveAssistantModel } from '@/lib/assistant-models'
import {
  AssistantRequestError,
  type AssistantRequest,
  parseAssistantRequest,
  readJsonBody,
} from '@/lib/assistant-request'
import {
  assistantAvailability,
  markAssistantTurn,
  openAssistantSession,
  runExclusive,
  sceneSavesSettled,
} from '@/lib/assistant-session'
import { releasedWhenDone } from '@/lib/assistant-stream'
import { forgetLastTurn, rememberTurn } from '@/lib/assistant-undo'
import {
  guardSceneApiRequest,
  sceneApiJson,
  sceneApiPreflight,
  withSceneApiHeaders,
} from '@/lib/scene-api-security'
import { getSceneOperations } from '@/lib/scene-store-server'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 300

type RouteParams = { params: Promise<{ id: string }> }

/** Model steps per turn: each step is one model call and the tools it runs. */
const MAX_STEPS = 40

/** How long a stopped turn waits for a tool call still running before it lets the next in. */
const TOOL_SETTLE_TIMEOUT_MS = 60_000

const EDITOR_INSTRUCTIONS = `You are the assistant built into the Pascal editor, working on the project the user has open.

- The project is already loaded and bound: every change your tools make is saved and appears in the user's editor right away. Never ask the user to save or reload.
- Before changing something, read what is there (list_levels, get_level_summary, get_zones, get_walls, find_by_type) and keep unrelated work intact.
- Pascal uses metres; X and Z are the floor plan, Y is up.
- Only the common tools are loaded. If you need another one (roofs, stairs, levels, fences, units…), call load_tools with its name first.
- Prefer one batched call (run_batch, place_items with several items) over many single calls. run_batch cannot run apply_patch: call apply_patch on its own.
- paint takes walls, slabs, ceilings, doors, windows, cabinets and items, not zones: paint a room's walls (get_walls) and floor slab.
- add_fence makes the fence only. A gate is a node on a fence: after add_fence, apply_patch [{"op":"create","parentId":"<fence id>","node":{"type":"fence-gate","center":<metres from the fence's start>,"width":1.1}}] (about 3 m wide for a driveway).
- A floor plan or sketch the user attaches: read each room's name and size from it (the printed dimensions; else scale from a door at 0.9 m), say in one line what you read, then build the rooms side by side with create_room, sharing walls, and add the doors and windows it shows.
- If a tool refuses, read its code and message, adjust, and try again; tell the user if you cannot do it.
- Place each piece once, where it fits. Run check_collisions at most twice a turn: move or remove only what it names, and if overlaps remain after the second round, stop and list them rather than placing everything again.
- When you finish, reply in a few short sentences: what you changed, with names and sizes. Do not paste tool output.

# Furnishing

Placing or making furniture is refused until design_brief has recorded the request, once per turn. Where the furniture comes from is the brief's source:
- source "catalog" only when the person's own words name the catalog ("from the catalog", "catalog furniture"). Put those exact words in sourceQuote. Then furnish_room, place_items and place_in_room work.
- Otherwise source is "open": catalog placement is refused and the pieces would have to be designed. Do not loop on it: say so and ask whether catalog furniture is fine.

A design_brief input that is accepted (seven axes, each {kind:"open", design: at least a few words} or {kind:"bounded", quote: the person's words (≤300 characters), reading}; beyond names pieces for at least six of its eight layers):
{"source":"catalog","sourceQuote":"catalog furniture","vision":"A bright kitchen and a calm parlor in oak and linen.","axes":{"action":{"kind":"open","design":"furnish both rooms as a whole"},"size":{"kind":"open","design":"pieces sized to fit each room"},"pieces":{"kind":"open","design":"the pieces each room needs"},"openings":{"kind":"open","design":"keep the doors and windows clear"},"style":{"kind":"open","design":"one calm character throughout"},"materials":{"kind":"open","design":"finishes chosen surface by surface"},"dressing":{"kind":"open","design":"rooms dressed lived-in, stated in beyond"}},"beyond":{"textiles":["linen cushions"],"light":["a floor lamp"],"windows":["light curtains"],"walls":["framed art"],"floor":["a wool rug"],"plants":["a plant by the window"],"objects":["books"],"smallFurniture":{"none":"the rooms are small"}}}`

const NOT_CONFIGURED = {
  error: 'assistant_not_configured',
  message:
    'Set a model key (AI_GATEWAY_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY) in .env at the repository root and restart bun dev, or start Ollama.',
}

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

const NOT_AVAILABLE = {
  error: 'assistant_unavailable',
  message:
    'This server cannot run the assistant’s tools: it needs Bun and the editor’s source tree, or PASCAL_ASSISTANT_MCP_URL pointing at a running Pascal MCP service.',
}

/**
 * The models the assistant can use here, for the panel's picker, or why it cannot run here.
 * No model is chosen for the viewer: the panel sends the one they pick.
 */
export async function GET(request: Request) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const availability = assistantAvailability()
  if (!availability.ok) {
    return sceneApiJson(request, { available: false, reason: availability.reason, models: [] })
  }
  return sceneApiJson(request, { available: true, models: await listAssistantModels() })
}

export async function POST(request: Request, { params }: RouteParams) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard

  let input: AssistantRequest
  try {
    input = parseAssistantRequest(await readJsonBody(request))
  } catch (error) {
    if (!(error instanceof AssistantRequestError)) throw error
    return sceneApiJson(
      request,
      { error: error.code, message: error.message },
      { status: error.status },
    )
  }
  if (!assistantAvailability().ok) return sceneApiJson(request, NOT_AVAILABLE, { status: 503 })

  // Only the model the viewer picked, and only one this server offers: never a stand-in, so a
  // conversation meant for a local model cannot end up with a hosted provider.
  const models = await listAssistantModels()
  if (models.length === 0) return sceneApiJson(request, NOT_CONFIGURED, { status: 503 })
  if (!input.model) {
    return sceneApiJson(
      request,
      { error: 'model_required', message: 'Choose a model for the assistant.' },
      { status: 400 },
    )
  }
  const model = models.some((option) => option.id === input.model)
    ? resolveAssistantModel(input.model)
    : null
  if (!model) {
    return sceneApiJson(
      request,
      {
        error: 'model_unavailable',
        message: `The model ${input.model} is not available on this server now. Choose another.`,
      },
      { status: 400 },
    )
  }

  const { id } = await params
  const operations = await getSceneOperations()
  if (!(await operations.loadStoredScene(id))) {
    return sceneApiJson(request, { error: 'not_found' }, { status: 404 })
  }

  // The turn holds the lock and the MCP session until its stream ends, so the
  // release is tied to the response body rather than to this handler.
  let releaseTurn: () => void = () => {}
  const turnDone = new Promise<void>((resolve) => {
    releaseTurn = resolve
  })
  // The project as the turn found it, read inside the lock, so undo can take back this turn's
  // changes and nothing else.
  let before: Record<string, unknown> | null = null
  // While the turn runs, the scene API holds off other saves to the project: the session writes
  // on the version it read, and undo attributes everything between `before` and `after` to it.
  let unmarkTurn: () => void = () => {}
  const session = await new Promise<Awaited<ReturnType<typeof openAssistantSession>> | null>(
    (resolve, reject) => {
      void runExclusive(async () => {
        // Cancelled while it waited for the turn before it: nothing to run.
        if (request.signal.aborted) {
          resolve(null)
          return
        }
        unmarkTurn = markAssistantTurn(id)
        try {
          // A save that started before the turn was marked lands first, so it is not the turn's.
          await sceneSavesSettled(id)
          before = ((await operations.loadStoredScene(id))?.graph ?? null) as typeof before
          resolve(await openAssistantSession(id))
        } catch (error) {
          unmarkTurn()
          reject(error)
          return
        }
        await turnDone
      })
    },
  ).catch((error: unknown) => {
    releaseTurn()
    throw error
  })
  if (!session) {
    releaseTurn()
    return new Response(null, { status: 499 })
  }

  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    // Still inside the lock: let a tool call still on its way (a stopped turn) land, record what
    // the turn left, then let the next turn in.
    void (async () => {
      try {
        await Promise.race([
          session.idle(),
          new Promise((resolve) => setTimeout(resolve, TOOL_SETTLE_TIMEOUT_MS)),
        ])
        const after = (await operations.loadStoredScene(id))?.graph as
          | Record<string, unknown>
          | undefined
        // A write from outside the turn landed while it ran: the stored graph mixes it with the
        // turn's own changes, so this turn cannot be undone safely, and the one before it is
        // no longer the last request.
        if (session.sawForeignWrite()) forgetLastTurn(id)
        else if (before && after) rememberTurn(id, { chatId: input.chatId, before, after })
      } catch (error) {
        forgetLastTurn(id)
        console.warn('[assistant] could not record the turn for undo', error)
      }
      unmarkTurn()
      await session.close()
    })().finally(releaseTurn)
  }
  request.signal.addEventListener('abort', finish, { once: true })

  try {
    const result = streamText({
      model,
      instructions: session.guide
        ? `${EDITOR_INSTRUCTIONS}\n\n# Pascal agent guide\n\n${session.guide}`
        : EDITOR_INSTRUCTIONS,
      messages: await convertToModelMessages(input.messages, {
        tools: session.tools,
        ignoreIncompleteToolCalls: true,
      }),
      tools: session.tools,
      stopWhen: isStepCount(MAX_STEPS),
      prepareStep: () => ({ activeTools: session.activeTools() }),
      onStepEnd: (step) => {
        const tools = step.toolCalls.map((call) => call.toolName).join(', ')
        console.info(
          `[assistant] step ${step.stepNumber} ${step.model.modelId} ${step.finishReason}${tools ? `: ${tools}` : ''}`,
        )
      },
      abortSignal: request.signal,
    })

    const stream = releasedWhenDone(
      toUIMessageStream({
        stream: result.stream,
        tools: session.tools,
        onError: (error) => (error instanceof Error ? error.message : String(error)),
      }),
      finish,
    )

    return withSceneApiHeaders(request, createUIMessageStreamResponse({ stream }))
  } catch (error) {
    finish()
    throw error
  }
}
