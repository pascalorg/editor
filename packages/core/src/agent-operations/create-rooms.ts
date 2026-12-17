import { isAgentRefusal } from '../agent-tools/refusal'
import { isNode } from '../runtime/node-queries'
import { WallNode, ZoneNode } from '../schema'
import { getWallZoneSpans } from '../systems/wall/wall-finish'
import { applySceneChanges, mergeSceneChanges } from './apply-changes'
import {
  type CreateRoomInput,
  createRoom,
  derivedSurfaces,
  roomDoorUpdates,
  roomLevel,
  roomWallIds,
  wallsAlong,
  wallsOn,
} from './create-room'
import type { LevelTargetInput } from './level-target'
import type { Vec2 } from './plan-geometry'
import type { AgentOperation, SceneChanges, SceneNodes } from './types'

export type CreateRoomsInput = LevelTargetInput & {
  rooms: Omit<CreateRoomInput, keyof LevelTargetInput>[]
  onRefusal?: 'stop' | 'skip'
}

export const createRooms: AgentOperation<CreateRoomsInput> = (nodes, input, context) => {
  const level = roomLevel(nodes, input, context)
  let workingNodes = nodes
  const sets: SceneChanges[] = []
  const plans: {
    result: ReturnType<typeof createRoom>['result']
    polygon: Vec2[]
    foundations: WallNode[]
  }[] = []
  const skipped: { index: number; name: string; code: string; message: string }[] = []
  const pendingRoomIds = new Set<string>()
  for (const [index, room] of input.rooms.entries()) {
    let outcome: ReturnType<typeof createRoom>
    try {
      outcome = createRoom(workingNodes, { ...room, levelId: level.id }, context, pendingRoomIds)
    } catch (error) {
      if (input.onRefusal !== 'skip' || !isAgentRefusal(error)) throw error
      skipped.push({ index, name: room.name, code: error.code, message: error.message })
      continue
    }
    const { changes, result } = outcome
    const next = applySceneChanges(workingNodes, changes)
    if (!room.outdoor) pendingRoomIds.add(result.zoneId)
    workingNodes = next
    sets.push(changes)
    // A rename can reuse a zone with a different starting corner. Keep each successful
    // request's own edges, even when two requests name the same zone.
    const foundations = (result.construction?.foundationWallIds ?? [])
      .map((id) => next[id])
      .filter((wall): wall is WallNode => isNode(wall, WallNode))
    plans.push({ result, polygon: room.polygon as Vec2[], foundations })
  }

  const summariesAt = (scene: SceneNodes) => {
    const walls = wallsOn(scene, level.id)
    return plans.map(({ result, polygon, foundations }) => {
      const room = { ...result, wallIds: roomWallIds(walls, polygon) }
      if (result.construction) {
        // A foundation receipt lists every segment raised, including both halves of a split.
        const ids = foundations.flatMap((wall) =>
          scene[wall.id]
            ? [wall.id]
            : wallsAlong(walls, wall.start, wall.end)
                .filter((part) => part.assembly)
                .map((part) => part.id),
        )
        room.construction = { ...result.construction, foundationWallIds: [...new Set(ids)] }
      }
      return room
    })
  }
  const report = (rooms: ReturnType<typeof summariesAt>) => ({
    ok: true,
    levelId: level.id,
    count: rooms.length,
    rooms,
    ...(skipped.length ? { skipped } : {}),
    message: `Created ${rooms.length} room${rooms.length === 1 ? '' : 's'} on ${level.name || level.id}${skipped.length ? `, skipped ${skipped.length}` : ''}.`,
  })
  const changes = mergeSceneChanges(sets)
  const newWalls = new Set(
    changes.create.flatMap(({ node }) => (isNode(node, WallNode) ? [node.id] : [])),
  )
  return {
    result: report(summariesAt(workingNodes)),
    changes,
    afterReconcile(derived) {
      const summaries = summariesAt(derived)
      const zones = summaries
        .map(({ zoneId }) => derived[zoneId])
        .filter((zone): zone is ZoneNode => isNode(zone, ZoneNode) && zone.hasCeiling !== false)
      const doorIds = summaries.flatMap((room) => room.doorIds)
      const update = roomDoorUpdates(derived, doorIds, (wall, door) => {
        // With separate calls the first room established an outside before its neighbour
        // made the wall a partition. A door on that wall keeps the original facing.
        if (
          door.side ||
          !newWalls.has(wall.id) ||
          wall.frontSide !== 'interior' ||
          wall.backSide !== 'interior'
        )
          return wall
        for (const zone of zones) {
          const [span] = getWallZoneSpans(wall, [zone])
          if (span)
            return span.face === 'a'
              ? { frontSide: 'interior', backSide: 'exterior' }
              : { frontSide: 'exterior', backSide: 'interior' }
        }
        return wall
      })
      const rooms = summaries.map((room) => ({
        ...room,
        ...derivedSurfaces(derived, level.id, room.zoneId),
      }))
      return { result: report(rooms), ...(update.length ? { changes: { update } } : {}) }
    },
  }
}
