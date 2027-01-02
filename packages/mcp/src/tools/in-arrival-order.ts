import type { McpServer } from '@modelcontextprotocol/server'

/**
 * Tools that wait on the client's model, which may call other tools before it answers: they take no
 * turn. One that then writes the scene takes its turn for the write (`takeTurn`).
 */
const ASKS_THE_CLIENT: ReadonlySet<string> = new Set([
  'analyze_floorplan_image',
  'analyze_room_photo',
  'photo_to_scene',
])

const lastTurns = new WeakMap<McpServer, Promise<unknown>>()

/** Runs `run` once the turns taken before it are over; not at all when its call is cancelled first. */
export function takeTurn<T>(
  server: McpServer,
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  const turn = (lastTurns.get(server) ?? Promise.resolve()).then(() => {
    signal.throwIfAborted()
    return run()
  })
  lastTurns.set(
    server,
    turn.catch(() => undefined),
  )
  return turn
}

/**
 * A session's tool calls run one at a time, in the order they arrived. A client may send several
 * without waiting, and they share one scene: run together, each write saved against the version
 * another was replacing, so most answered `live_sync_version_conflict` with their change already in
 * the scene, and the agent's retry made it twice. A call takes its turn as it arrives, before the
 * SDK reads it, so a small call never overtakes a large one sent before it.
 */
export function answerInArrivalOrder(server: McpServer): void {
  server.server.use('tools/call', (request, ctx, next) =>
    ASKS_THE_CLIENT.has(String(request.params?.name))
      ? next(request, ctx)
      : takeTurn(server, ctx.mcpReq.signal, () => next(request, ctx)),
  )
  // A read between a call's change and its save would show a change that may yet be taken back.
  server.server.use('resources/read', (request, ctx, next) =>
    takeTurn(server, ctx.mcpReq.signal, () => next(request, ctx)),
  )
}
