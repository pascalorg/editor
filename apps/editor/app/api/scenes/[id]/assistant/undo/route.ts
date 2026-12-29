import { z } from 'zod'
import { AssistantRequestError, readJsonBody } from '@/lib/assistant-request'
import { runExclusive } from '@/lib/assistant-session'
import { forgetTurn, lastTurn, revertTurn } from '@/lib/assistant-undo'
import { guardSceneApiRequest, sceneApiJson, sceneApiPreflight } from '@/lib/scene-api-security'
import { updateSharedSceneArtifacts } from '@/lib/scene-sharing'
import { getSceneOperations } from '@/lib/scene-store-server'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

type RouteParams = { params: Promise<{ id: string }> }

const chatId = z.string().min(1).max(128)

export function OPTIONS(request: Request) {
  return sceneApiPreflight(request)
}

/** Whether the chat's last request changed the project, so the panel offers to undo it. */
export async function GET(request: Request, { params }: RouteParams) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  const chat = chatId.safeParse(new URL(request.url).searchParams.get('chat'))
  if (!chat.success) return sceneApiJson(request, { error: 'invalid_request' }, { status: 400 })
  const { id } = await params
  // After any turn still running, so its changes are recorded.
  const available = await runExclusive(async () => lastTurn(id, chat.data) !== null)
  return sceneApiJson(request, { available })
}

/**
 * Takes back the chat's last request on the project as it is now: edits made since, here or in
 * another tab, are kept, and an edit since to what the request changed refuses the undo. The
 * save is pinned to the version the revert was worked out on, so an edit landing meanwhile fails
 * it rather than being lost. Runs in the assistant's turn queue, never beside a turn.
 */
export async function POST(request: Request, { params }: RouteParams) {
  const guard = guardSceneApiRequest(request)
  if (guard) return guard
  let chat: string
  try {
    const parsed = z.object({ chat: chatId }).safeParse(await readJsonBody(request, 4096))
    if (!parsed.success) throw new AssistantRequestError(400, 'invalid_request', 'chat is required')
    chat = parsed.data.chat
  } catch (error) {
    if (!(error instanceof AssistantRequestError)) throw error
    return sceneApiJson(request, { error: error.code }, { status: error.status })
  }
  const { id } = await params
  const operations = await getSceneOperations()

  return runExclusive(async () => {
    const turn = lastTurn(id, chat)
    if (!turn) return sceneApiJson(request, { error: 'nothing_to_undo' }, { status: 404 })
    const current = await operations.loadStoredScene(id)
    if (!current) return sceneApiJson(request, { error: 'not_found' }, { status: 404 })

    const result = revertTurn(turn.before, turn.after, current.graph as Record<string, unknown>)
    if (!result.ok) {
      return sceneApiJson(
        request,
        { error: 'undo_conflict', conflicts: result.conflicts.slice(0, 20) },
        { status: 409 },
      )
    }

    let version: number
    try {
      const meta = await operations.saveScene({
        id,
        name: current.name,
        projectId: current.projectId,
        ownerId: current.ownerId,
        thumbnailUrl: current.thumbnailUrl,
        graph: result.graph as never,
        expectedVersion: current.version,
      })
      version = meta.version
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (code === 'version_conflict') {
        return sceneApiJson(request, { error: 'version_conflict' }, { status: 409 })
      }
      throw error
    }
    forgetTurn(id, turn)
    await updateSharedSceneArtifacts(id)

    // Open editors load the undone project from the live feed. Whether that worked is part of
    // the answer: when it did not, the panel has the editor load it itself.
    let announced = false
    try {
      announced =
        (await operations.appendSceneEvent({
          sceneId: id,
          version,
          kind: 'restore',
          graph: result.graph as never,
        })) !== null
    } catch (error) {
      console.warn('[assistant] the undo was saved but not announced on the live feed', error)
    }
    return sceneApiJson(request, { version, announced })
  })
}
