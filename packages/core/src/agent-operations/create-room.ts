import { isAgentRefusal, refuse } from '../agent-tools/refusal'
import { doorFacing, planWallOpening, type WallOpeningInput } from '../building/wall-openings'
import { createZone, walledRoomAt } from '../commands/structure/create-zone'
import { structureChangeBatch } from '../commands/structure/shared'
import { levelFootprintLoops } from '../lib/building-footprint'
import { doorPositionForFacing } from '../lib/door-opening'
import { foundationReadingOfLevel } from '../lib/foundation-construction'
import { foundationWallRule, levelHoldsFoundationWalls } from '../lib/foundation-wall'
import { isAllocatedRoomName } from '../lib/room-name'
import { lotOverhang } from '../lib/site-placement'
import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  generateId,
  type LevelNode,
  type WallNode,
  type ZoneNode,
} from '../schema'
import { isNativeDoor, isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { polygonArea, type Vec2 } from '../services/plan-geometry'
import { applySceneChanges } from './apply-changes'
import { type LevelTargetInput, targetLevel } from './level-target'
import { refuseLinkedHost } from './linked-level-guard'
import { slabFloorOverlaps } from './room-findings'
import { levelRole, queryNodes, queryWalls } from './scene-queries'
import type { AgentContext, AgentOperationOutcome, SceneChanges, SceneNodes } from './types'

type OpeningSpec = Pick<
  WallOpeningInput,
  | 'doorType'
  | 'sidelightLeft'
  | 'sidelightRight'
  | 'transomHeight'
  | 'leafCount'
  | 'slidingStyle'
  | 'slideDirection'
  | 'operator'
  | 'operatorHeight'
  | 'mounting'
  | 'mountingOverlap'
  | 'mountingOffset'
  | 'floorGuide'
  | 'windowType'
  | 'columns'
  | 'rows'
  | 'sashGrid'
  | 'windowHandle'
  | 'sillInterior'
  | 'shutters'
  | 'shutterWidth'
  | 'openingDirection'
  | 'tiltTurnMode'
  | 'sillOverhang'
  | 'sillInteriorDepth'
  | 'sillInteriorThickness'
  | 'sillInteriorOverhang'
  | 'shutterOpen'
  | 'shutterSides'
  | 'rollerShutter'
  | 'rollerShutterBoxHeight'
  | 'rollerShutterOpen'
> & {
  wallIndex: number
  t?: number
  width?: number
  height?: number
  sillHeight?: number
  hingesSide?: 'left' | 'right'
  handleStyle?: DoorNode['handleStyle']
  handleSide?: 'left' | 'right'
  swingDirection?: 'inward' | 'outward'
  style?: string
}

export type CreateRoomInput = LevelTargetInput & {
  name: string
  polygon: number[][]
  color?: string
  wallHeight?: number
  wallThickness?: number
  outdoor?: boolean
  rename?: boolean
  doors?: OpeningSpec[]
  windows?: OpeningSpec[]
}

type SkippedOpening = { kind: 'door' | 'window'; index: number; code: string; message: string }

// A wall counts as running along a polygon edge when both its ends sit this close to the edge's line.
const EDGE_TOLERANCE = 0.2

const lerp = (a: Vec2, b: Vec2, t: number): Vec2 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
]

/** Distance from `point` to the line through a and b, and where it projects along a → b (0..1). */
export function edgeProjection(a: Vec2, b: Vec2, point: readonly number[]) {
  const dx = b[0] - a[0]
  const dz = b[1] - a[1]
  const lengthSq = dx * dx + dz * dz
  if (lengthSq < 1e-12) return { distance: Math.hypot(point[0]! - a[0], point[1]! - a[1]), t: 0 }
  const rx = point[0]! - a[0]
  const rz = point[1]! - a[1]
  return {
    distance: Math.abs(rx * dz - rz * dx) / Math.sqrt(lengthSq),
    t: (rx * dx + rz * dz) / lengthSq,
  }
}

export const wallsOn = (nodes: SceneNodes, levelId: string) => queryWalls(nodes, levelId)

/** The walls of the level that run along the edge a → b, exact boundaries ranked ahead of parallel neighbours. */
export function wallsAlong(walls: WallNode[], a: Vec2, b: Vec2): WallNode[] {
  const ranked: { wall: WallNode; dist: number; order: number }[] = []
  for (const [order, wall] of walls.entries()) {
    const start = edgeProjection(a, b, wall.start)
    const end = edgeProjection(a, b, wall.end)
    const dist = Math.max(start.distance, end.distance)
    if (
      dist < EDGE_TOLERANCE &&
      Math.min(1, Math.max(start.t, end.t)) - Math.max(0, Math.min(start.t, end.t)) > 1e-6
    ) {
      ranked.push({ wall, dist, order })
    }
  }
  return ranked.sort((x, y) => x.dist - y.dist || x.order - y.order).map(({ wall }) => wall)
}

export function roomWallIds(walls: WallNode[], polygon: Vec2[]) {
  return polygon.map(
    (a, i) => wallsAlong(walls, a, polygon[(i + 1) % polygon.length]!)[0]?.id ?? null,
  )
}

/**
 * Where on which wall a point of a polygon edge falls: by position among the walls of the room's
 * own level, never by the id a wall had — walls split and join, and the floor below has walls on
 * the same line.
 */
function wallAt(nodes: SceneNodes, levelId: string, a: Vec2, b: Vec2, point: Vec2) {
  for (const wall of wallsAlong(wallsOn(nodes, levelId), a, b)) {
    const { t } = edgeProjection(wall.start, wall.end, point)
    if (t >= -1e-6 && t <= 1 + 1e-6) return { wallId: wall.id, t: Math.min(1, Math.max(0, t)) }
  }
  return null
}

/** The construction the host derived for the room: its floor plate and its ceiling. */
export function derivedSurfaces(nodes: SceneNodes, levelId: string, zoneId: string) {
  const children = queryNodes(nodes, { parentId: levelId })
  const slab = children.find(
    (node) => isNativeSlab(node) && node.boundary === 'auto' && node.zoneIds?.includes(zoneId),
  )
  const ceiling = children.find(
    (node) => node.type === 'ceiling' && node.boundary === 'auto' && node.zoneId === zoneId,
  )
  const warnings = slab ? slabFloorOverlaps(nodes, levelId, slab.id) : []
  return {
    slabId: slab?.id ?? null,
    ceilingId: ceiling?.id ?? null,
    ...(warnings.length ? { warnings } : {}),
  }
}

export function roomDoorUpdates(
  derived: SceneNodes,
  doorIds: readonly string[],
  wallForFacing?: (wall: WallNode, door: DoorNode) => Pick<WallNode, 'frontSide' | 'backSide'>,
) {
  return doorIds.flatMap((id) => {
    const door = derived[id]
    const wall = derived[door?.parentId ?? '']
    if (!isNativeDoor(door) || !isNativeWall(wall)) return []
    const facing = doorFacing(wallForFacing?.(wall, door) ?? wall)
    return facing.side && facing.side !== door.side
      ? [{ id, data: { ...facing, position: doorPositionForFacing(door, facing.rotation) } }]
      : []
  })
}

export function roomLevel(nodes: SceneNodes, input: LevelTargetInput, context: AgentContext) {
  const level = targetLevel(nodes, input, context)
  if (levelRole(nodes, level).role === 'roof')
    refuse(
      'roof_level',
      `${level.name || level.id} is a roof level, not a storey: build the room on the storey below it.`,
      { levelId: level.id },
    )
  refuseLinkedHost(nodes, level.id, 'a room')
  return level
}

const roundArea = (value: number) => Math.round(value * 100) / 100

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/**
 * `create_room`: the editor's room command — walls where no wall runs yet, the zone that names the
 * room — then the doors and windows declared by polygon edge, each placed as add_door / add_window
 * place one. The floor plate and the ceiling are the host's to derive; the result reads them back.
 */
export function createRoom(
  nodes: SceneNodes,
  input: CreateRoomInput,
  context: AgentContext,
  pendingRoomIds?: ReadonlySet<string>,
): AgentOperationOutcome & {
  changes: SceneChanges
  result: {
    zoneId: string
    doorIds: string[]
    construction?: { foundationWallIds: string[] }
  }
} {
  const level = roomLevel(nodes, input, context)
  const polygon = input.polygon as Vec2[]

  // A room a person named stands where these walls are: no twin zone, and no silent rename. The
  // agent passes rename: true to give it the new name, or asks the person.
  const named = walledRoomAt(nodes, level.id, polygon, pendingRoomIds)
  if (named && !isAllocatedRoomName(named.name) && !input.rename)
    refuse(
      'room_named_by_person',
      named.name === input.name
        ? `The walls here already enclose the room "${named.name}", with a name of its own, so there is nothing to create: its walls, doors and windows are there. Add what is missing with add_door and add_window.`
        : `The walls here already enclose the room "${named.name}", which has a name of its own (not a number the editor gave it). Creating "${input.name}" would stack a second room on it. To give it the name "${input.name}", pass rename: true only if the person asked for the rename; otherwise ask them whether to rename it. To keep it, leave it as it is.`,
      { zoneId: named.id, roomName: named.name },
    )

  let plan: ReturnType<typeof createZone>
  try {
    plan = createZone(nodes, {
      levelId: level.id,
      polygon,
      name: input.name,
      enclose: !input.outdoor,
      ...(input.rename ? { adoptNamed: true } : {}),
      ...(input.outdoor
        ? { intent: { hasCeiling: false } }
        : {
            wall: {
              ...(input.wallHeight === undefined ? {} : { height: input.wallHeight }),
              ...(input.wallThickness === undefined ? {} : { thickness: input.wallThickness }),
            },
          }),
      ...(pendingRoomIds ? { pendingRoomIds } : {}),
      mintId: generateId,
    })
  } catch (error) {
    if (!(error instanceof Error && error.name === 'Error')) throw error
    if (/valid polygon/.test(error.message))
      refuse(
        'invalid_polygon',
        'The polygon is not a room: give at least three corners in order, edges that do not cross, an area above 0.01 m².',
      )
    refuse('cannot_enclose', error.message, { levelId: level.id })
  }
  // The refusal takes the conflict's own code: today createZone reports only a terrace overlapping
  // a room (outdoor-room-overlap), and an indoor conflict must not borrow that name.
  if (plan.conflicts?.length)
    refuse(
      plan.conflicts[0]!.code.replaceAll('-', '_'),
      plan.conflicts.map((conflict) => conflict.message).join(' '),
      { conflicts: plan.conflicts },
    )

  const roomChanges = structureChangeBatch(plan.changes)
  if (input.color && plan.renamed)
    roomChanges.update = [
      ...roomChanges.update.filter((entry) => entry.id !== plan.zoneId),
      {
        id: plan.zoneId as AnyNodeId,
        data: {
          ...roomChanges.update.find((entry) => entry.id === plan.zoneId)?.data,
          color: input.color,
        },
      },
    ]
  else if (input.color)
    roomChanges.create = roomChanges.create.map((entry) =>
      entry.node.id === plan.zoneId
        ? { ...entry, node: { ...entry.node, color: input.color } as AnyNode }
        : entry,
    )
  let scene = applySceneChanges(nodes, roomChanges)

  const openings: { node: AnyNode; parentId: string }[] = []
  const skippedOpenings: SkippedOpening[] = []
  const place = (kind: 'door' | 'window', specs: OpeningSpec[] = []) =>
    specs.flatMap(({ wallIndex, t = 0.5, ...spec }, index) => {
      const skip = (code: string, message: string) => {
        skippedOpenings.push({ kind, index, code, message })
        return []
      }
      if (wallIndex >= polygon.length)
        return skip(
          'edge_out_of_range',
          `The polygon has ${polygon.length} edges (0–${polygon.length - 1}); there is no edge ${wallIndex}.`,
        )
      const a = polygon[wallIndex]!
      const b = polygon[(wallIndex + 1) % polygon.length]!
      const host = wallAt(scene, level.id, a, b, lerp(a, b, t))
      if (!host) return skip('no_wall', `No wall runs along edge ${wallIndex} at t ${t}.`)
      try {
        const planned = planWallOpening(scene, { kind, ...spec, wallId: host.wallId, t: host.t })
        const create = { node: planned.node, parentId: planned.wallId }
        scene = applySceneChanges(scene, { create: [create] })
        openings.push(create)
        return [planned.node.id]
      } catch (error) {
        if (!isAgentRefusal(error)) throw error
        return skip(error.code, error.message)
      }
    })
  const doorIds = place('door', input.doors)
  const windowIds = place('window', input.windows)

  const wallIds = roomWallIds(wallsOn(scene, level.id), polygon)
  const reusedWalls = wallIds.filter((id) => id && nodes[id]).length
  // the room and the walls it raised, their mitred bands: what crosses the lot line
  const raised = new Set(
    roomChanges.create.flatMap((entry) => (isNativeWall(entry.node) ? [entry.node.id] : [])),
  )
  const holdsFoundation =
    raised.size > 0 &&
    !input.outdoor &&
    input.wallThickness === undefined &&
    levelHoldsFoundationWalls(scene, level.id)
  const foundation = holdsFoundation
    ? [...raised].filter((id) => (scene[id as AnyNodeId] as WallNode | undefined)?.assembly)
    : []
  const partitions = holdsFoundation ? raised.size - foundation.length : 0
  const reading = foundationReadingOfLevel(scene, level.id)
  const site = lotOverhang(scene, level.id, [
    polygon,
    ...levelFootprintLoops(scene, scene[level.id] as LevelNode, null, raised),
  ])
  const result = {
    ok: true,
    zoneId: plan.zoneId,
    wallIds,
    reusedWalls,
    areaSqMeters: roundArea(
      polygonArea(plan.renamed ? (nodes[plan.zoneId] as ZoneNode).polygon : polygon),
    ),
    doorIds,
    windowIds,
    ...(skippedOpenings.length ? { skippedOpenings } : {}),
    ...(site ? { site } : {}),
    ...(foundation.length
      ? {
          construction: {
            assembly: reading.construction.description,
            foundationWallIds: foundation,
            region: reading.region,
            basis: reading.basis,
          },
        }
      : {}),
    message: [
      plan.renamed
        ? `Named the ${input.outdoor ? 'outdoor room' : 'room'} the walls already enclose "${input.name}" (it was ${plan.renamed}) on ${level.name || level.id}`
        : `Created ${input.outdoor ? 'outdoor room' : 'room'} "${input.name}" on ${level.name || level.id}`,
      ...(reusedWalls ? [`reused ${plural(reusedWalls, 'wall')} already there`] : []),
      ...(foundation.length
        ? [
            `${plural(foundation.length, 'new wall')} against the ground ${foundation.length === 1 ? 'is a foundation wall' : 'are foundation walls'} (${reading.construction.description}; ${reading.basis})`,
          ]
        : []),
      ...(partitions
        ? [
            `${plural(partitions, 'new wall')} inside the outline ${partitions === 1 ? 'is an ordinary wall' : 'are ordinary walls'}: ${foundationWallRule(reading)}`,
          ]
        : []),
      ...(doorIds.length ? [plural(doorIds.length, 'door')] : []),
      ...(windowIds.length ? [plural(windowIds.length, 'window')] : []),
      ...(skippedOpenings.length
        ? [`skipped ${plural(skippedOpenings.length, 'opening')} (see skippedOpenings)`]
        : []),
      ...(site
        ? [
            `it reaches ${site.overhangM} m past the lot line (${site.sides.join(', ')}): the house belongs inside the buildable area (get_site, place_building)`,
          ]
        : []),
    ].join(', '),
  }
  return {
    result,
    changes: { ...roomChanges, create: [...roomChanges.create, ...openings] },
    // The doors were planned before the host derived the room, so a new wall did not know its
    // outside yet; once it does, a door on an outside wall faces out, as add_door's does.
    afterReconcile: (derived) => {
      const update = roomDoorUpdates(derived, doorIds)
      return {
        result: { ...result, ...derivedSurfaces(derived, level.id, plan.zoneId) },
        ...(update.length ? { changes: { update } } : {}),
      }
    },
  }
}
