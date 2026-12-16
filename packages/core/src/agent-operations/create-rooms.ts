import { isAgentRefusal } from '../agent-tools/refusal'
import type { ZoneNode } from '../schema'
import { getWallZoneSpans } from '../systems/wall/wall-finish'
import { applySceneChanges, mergeSceneChanges } from './apply-changes'
import {
  type CreateRoomInput,
  createRoom,
  derivedSurfaces,
  roomDoorUpdates,
  roomLevel,
} from './create-room'
import type { LevelTargetInput } from './level-target'
import type { AgentOperation, SceneChanges } from './types'

export type CreateRoomsInput = LevelTargetInput & {
  rooms: Omit<CreateRoomInput, keyof LevelTargetInput>[]
  onRefusal?: 'stop' | 'skip'
}

export const createRooms: AgentOperation<CreateRoomsInput> = (nodes, input, context) => {
  const level = roomLevel(nodes, input, context)
  let workingNodes = nodes
  const sets: SceneChanges[] = []
  const summaries: ReturnType<typeof createRoom>['result'][] = []
  const skipped: { index: number; name: string; code: string; message: string }[] = []
  for (const [index, room] of input.rooms.entries()) {
    let outcome: ReturnType<typeof createRoom>
    try {
      outcome = createRoom(workingNodes, { ...room, levelId: level.id }, context)
    } catch (error) {
      if (input.onRefusal !== 'skip' || !isAgentRefusal(error)) throw error
      skipped.push({ index, name: room.name, code: error.code, message: error.message })
      continue
    }
    const { changes, result } = outcome
    const next = applySceneChanges(workingNodes, changes)
    // Only the planning copy needs this hint. The host will derive it on the committed
    // zone, but a later room must already respect the name given to this enclosure.
    const zone = next[result.zoneId]
    if (!room.outdoor && zone?.type === 'zone' && !zone.autoFromWalls)
      next[zone.id] = { ...zone, autoFromWalls: true }
    workingNodes = next
    sets.push(changes)
    summaries.push(result)
  }

  const report = (rooms: typeof summaries) => ({
    ok: true,
    levelId: level.id,
    count: rooms.length,
    rooms,
    ...(skipped.length ? { skipped } : {}),
    message: `Created ${rooms.length} room${rooms.length === 1 ? '' : 's'} on ${level.name || level.id}${skipped.length ? `, skipped ${skipped.length}` : ''}.`,
  })
  const changes = mergeSceneChanges(sets)
  const newWalls = new Set(
    changes.create.flatMap(({ node }) => (node.type === 'wall' ? [node.id] : [])),
  )
  return {
    result: report(summaries),
    changes,
    afterReconcile(derived) {
      const zones = summaries
        .map(({ zoneId }) => derived[zoneId])
        .filter((zone): zone is ZoneNode => zone?.type === 'zone' && zone.hasCeiling !== false)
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
