import { isAgentRefusal } from '../agent-tools/refusal'
import { isNode } from '../runtime/node-queries'
import { WallNode, ZoneNode } from '../schema'
import { getWallZoneSpans } from '../systems/wall/wall-finish'
import { applySceneChanges, mergeSceneChanges } from './apply-changes'
import {
  type CreateRoomInput,
  createRoom,
  derivedSurfaces,
  edgeProjection,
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

const LINEAGE_TOLERANCE = 1e-3

function collinearSplitParts(oldWall: WallNode, createdWalls: readonly WallNode[]) {
  return createdWalls.filter((part) => {
    const start = edgeProjection(oldWall.start, oldWall.end, part.start)
    const end = edgeProjection(oldWall.start, oldWall.end, part.end)
    return (
      Math.max(start.distance, end.distance) <= LINEAGE_TOLERANCE &&
      Math.min(start.t, end.t) >= -LINEAGE_TOLERANCE &&
      Math.max(start.t, end.t) <= 1 + LINEAGE_TOLERANCE &&
      Math.min(1, Math.max(start.t, end.t)) - Math.max(0, Math.min(start.t, end.t)) > 1e-6
    )
  })
}

function edgeDistance(a: Vec2, b: Vec2, wall: WallNode) {
  return Math.max(
    edgeProjection(a, b, wall.start).distance,
    edgeProjection(a, b, wall.end).distance,
  )
}

export const createRooms: AgentOperation<CreateRoomsInput> = (nodes, input, context) => {
  const level = roomLevel(nodes, input, context)
  let workingNodes = nodes
  const sets: SceneChanges[] = []
  const replacements = new Map<string, string[]>()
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
    const createdWalls = (changes.create ?? [])
      .map(({ node }) => node)
      .filter((node): node is WallNode => isNode(node, WallNode))
    if (createdWalls.length > 0) {
      for (const deletedId of changes.delete ?? []) {
        const oldWall = workingNodes[deletedId]
        if (!isNode(oldWall, WallNode)) continue
        const parts = collinearSplitParts(oldWall, createdWalls)
        if (parts.length > 0) {
          const prev = (replacements.get(oldWall.id) ?? []).filter((id) => id !== oldWall.id)
          replacements.set(oldWall.id, [...new Set([...prev, ...parts.map((part) => part.id)])])
        }
      }
      for (const { id, data } of changes.update ?? []) {
        const oldWall = workingNodes[id]
        if (!isNode(oldWall, WallNode) || !('start' in data || 'end' in data)) continue
        const parts = collinearSplitParts(oldWall, createdWalls)
        if (parts.length > 0) {
          const prev = replacements.get(oldWall.id) ?? []
          replacements.set(oldWall.id, [
            ...new Set([...prev, oldWall.id, ...parts.map((part) => part.id)]),
          ])
        }
      }
    }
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

  const liveWallDescendants = (
    id: string,
    scene: SceneNodes,
    visited = new Set<string>(),
  ): string[] => {
    if (visited.has(id)) return []
    visited.add(id)
    const direct = replacements.get(id)
    if (!direct) return isNode(scene[id], WallNode) ? [id] : []
    const out: string[] = []
    for (const childId of direct) {
      if (childId === id) {
        if (isNode(scene[id], WallNode)) out.push(id)
      } else {
        for (const leaf of liveWallDescendants(childId, scene, visited)) out.push(leaf)
      }
    }
    return [...new Set(out)]
  }

  const summariesAt = (scene: SceneNodes) => {
    const walls = wallsOn(scene, level.id)
    return plans.map(({ result, polygon, foundations }) => {
      const fallbackWallIds = roomWallIds(walls, polygon)
      const origWallIds = Array.isArray(result.wallIds) ? (result.wallIds as (string | null)[]) : []
      const wallIds = polygon.map((a, i) => {
        const b = polygon[(i + 1) % polygon.length]!
        const origId = origWallIds[i] ?? null
        const tracked = (() => {
          if (!origId) return undefined
          if (!replacements.has(origId) && isNode(scene[origId], WallNode)) return scene[origId]
          const descendants = liveWallDescendants(origId, scene)
            .map((id) => scene[id])
            .filter((node): node is WallNode => isNode(node, WallNode))
          return descendants.length > 0
            ? (wallsAlong(descendants, a, b)[0] ?? descendants[0])
            : undefined
        })()
        const fallbackId = fallbackWallIds[i] ?? null
        const fallback =
          fallbackId && isNode(scene[fallbackId], WallNode) ? scene[fallbackId] : undefined
        if (!tracked) return fallback?.id ?? null
        const trackedDist = edgeDistance(a, b, tracked)
        if (
          trackedDist > LINEAGE_TOLERANCE &&
          fallback &&
          edgeDistance(a, b, fallback) + LINEAGE_TOLERANCE < trackedDist
        ) {
          return fallback.id
        }
        return tracked.id
      })
      const room = { ...result, wallIds }
      if (result.construction) {
        // A foundation receipt lists every segment raised, including exact split descendants.
        const ids = foundations.flatMap((wall) => {
          if (isNode(scene[wall.id], WallNode) && !replacements.has(wall.id)) return [wall.id]
          const tracked = liveWallDescendants(wall.id, scene)
          const sourceIds =
            tracked.length > 0 ? tracked : collinearSplitParts(wall, walls).map((part) => part.id)
          return sourceIds.filter((id) => {
            const node = scene[id]
            return isNode(node, WallNode) && Boolean(node.assembly)
          })
        })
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
