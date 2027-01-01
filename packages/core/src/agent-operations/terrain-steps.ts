import { z } from 'zod'
import { isAgentRefusal, refuse } from '../agent-tools/refusal'
import { addStepsToGroundTool } from '../agent-tools/terraforming'
import { GROUND_SUPPORT_ID } from '../hooks/spatial-grid/support-host-id'
import { floorSlabsOf } from '../lib/grade-standing'
import { heightAt } from '../lib/terrain-field'
import { isLevelAtSiteDatum } from '../lib/terrain-support-query'
import { type AnyNode, type AnyNodeId, type DoorNode, type LevelNode, StairNode } from '../schema'
import { isNativeDoor, isNativeStair, isNativeWall } from '../schema/element-base-kinds'
import type { Vec2 } from '../services/plan-geometry'
import { getLevelFloorToFloorHeight, levelPlaneWorldY } from '../services/storey'
import { pointInPolygon as onFloorPlate } from '../systems/slab/slab-support'
import { createDefaultStairSegment } from '../systems/stair/stair-flight'
import { getWallCurveFrameAt, getWallCurveLength } from '../systems/wall/wall-curve'
import { getWallFaceOffsets } from '../systems/wall/wall-frame'
import { applySceneChanges } from './apply-changes'
import { round } from './terraforming'
import { groundOf, parseInput } from './terrain'
import { terrainFacts } from './terrain-facts'
import { sillOf } from './terrain-facts-reading'
import type { AgentOperation, SceneChanges, SceneNodes } from './types'

const stepsInput = z.strictObject(addStepsToGroundTool.input)

/** The edge of an outline that looks most to `direction`, with its outward unit normal. */
export function edgeFacing(outline: Vec2[], direction: Vec2) {
  const centre: Vec2 = [
    outline.reduce((sum, point) => sum + point[0], 0) / outline.length,
    outline.reduce((sum, point) => sum + point[1], 0) / outline.length,
  ]
  let best: { from: Vec2; to: Vec2; normal: Vec2; score: number } | undefined
  outline.forEach((from, index) => {
    const to = outline[(index + 1) % outline.length] as Vec2
    const length = Math.hypot(to[0] - from[0], to[1] - from[1])
    if (length < 1e-6) return
    let normal: Vec2 = [(to[1] - from[1]) / length, -(to[0] - from[0]) / length]
    const mid: Vec2 = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]
    if ((mid[0] - centre[0]) * normal[0] + (mid[1] - centre[1]) * normal[1] < 0)
      normal = [-normal[0], -normal[1]]
    // The longest edge among those that face the direction squarely.
    const facing = normal[0] * direction[0] + normal[1] * direction[1]
    const score = facing > 0.7 ? facing + length / 1000 : facing - 1
    if (!best || score > best.score) best = { from, to, normal, score }
  })
  return best as { from: Vec2; to: Vec2; normal: Vec2; score: number }
}

/**
 * Flights that climbed to a house's doors from the ground: the sills and the ground have moved, so
 * each is solved again from the two, or taken away where its door now meets the ground. Adds what
 * it writes to `changes`.
 */
export function resolveFlights(nodes: SceneNodes, changes: SceneChanges, buildingId: string) {
  const stepsResolved: {
    stairId: string
    doorId: string
    stepCount?: number
    riseM?: number
    removed?: true
  }[] = []
  const stepsUnmet: string[] = []
  // Only a flight this set makes: one straight segment standing on the ground, to a door that
  // opens on the ground (a door with a stoop, a flight of several segments are left as drawn).
  const readBefore = terrainFacts({ ...nodes })
  const flights = (readBefore?.steps ?? []).filter((flight) => {
    const stair = nodes[flight.stairId]
    const parent = stair?.parentId ? nodes[stair.parentId] : undefined
    const door = readBefore?.houses
      .flatMap((each) => each.doors)
      .find((each) => each.doorId === flight.doorId)
    return (
      isNativeStair(stair) &&
      parent?.parentId === buildingId &&
      stair.supportSlabId === GROUND_SUPPORT_ID &&
      stair.stairType === 'straight' &&
      (stair.children ?? []).length === 1 &&
      door?.outside === 'ground'
    )
  })
  if (flights.length) {
    const seatedNodes = applySceneChanges(nodes, changes) as SceneNodes
    for (const flight of flights) {
      const stair = nodes[flight.stairId] as StairNode
      const doorId = flight.doorId as string
      let solved: DoorSteps
      try {
        solved = solveDoorSteps(seatedNodes, doorId)
      } catch (error) {
        if (!isAgentRefusal(error)) throw error
        continue
      }
      const storey = getLevelFloorToFloorHeight(solved.level.id, seatedNodes as never)
      if (solved.rise < 0.05) {
        changes.delete = [...(changes.delete ?? []), stair.id]
        stepsResolved.push({ stairId: stair.id, doorId, removed: true })
        if (solved.rise < -0.02)
          stepsUnmet.push(
            `The ground outside ${doorId} now stands ${(-solved.rise).toFixed(2)} m over its sill; its steps were taken away.`,
          )
        continue
      }
      if (solved.rise >= Math.min(storey, 2)) {
        stepsUnmet.push(
          `The sill of ${doorId} now stands ${solved.rise.toFixed(2)} m over the ground: its steps (${stair.id}) are left as they were, no longer a flight to the ground.`,
        )
        continue
      }
      const segmentId = stair.children?.[0]
      changes.update = [
        ...(changes.update ?? []),
        {
          id: stair.id,
          data: {
            position: [solved.foot[0], round(solved.footY, 4), solved.foot[1]],
            rotation: solved.rotation,
            totalRise: solved.rise,
            stepCount: solved.stepCount,
            railingMode: solved.stepCount > 3 ? 'both' : 'none',
          } as Partial<AnyNode>,
        },
        ...(segmentId
          ? [
              {
                id: segmentId,
                data: {
                  height: solved.rise,
                  length: solved.runM,
                  stepCount: solved.stepCount,
                } as Partial<AnyNode>,
              },
            ]
          : []),
      ]
      stepsResolved.push({
        stairId: stair.id,
        doorId,
        stepCount: solved.stepCount,
        riseM: round(solved.rise, 3),
      })
    }
  }
  return { stepsResolved, stepsUnmet }
}

export const STEP = { maxRiser: 0.19, comfort: 0.63, minGoing: 0.25, maxGoing: 0.35 } as const

type DoorSteps = {
  door: DoorNode
  level: LevelNode
  rise: number
  stepCount: number
  runM: number
  sill: number
  /** The foot in the level's frame, the flight's turn, the height of its foot over the level's own ground reference. */
  foot: Vec2
  rotation: number
  footY: number
  footSite: Vec2
  groundAtFootM: number
  doorWidth: number
}

/**
 * The flight an exterior door needs: its top at the sill against the wall, its foot on the ground,
 * the rise and the run solved from the two. Refuses a door that is not exterior; the caller reads
 * `rise` for a door at, under or far over the ground.
 */
function solveDoorSteps(nodes: SceneNodes, doorId: string): DoorSteps {
  const record = nodes as Record<AnyNodeId, AnyNode>
  const door = nodes[doorId]
  if (!door) refuse('node_not_found', `No node ${doorId} in the scene.`)
  if (!isNativeDoor(door)) refuse('not_a_door', `Node ${doorId} is not a door.`)
  const wall = door.parentId ? nodes[door.parentId] : undefined
  const level = wall?.parentId ? nodes[wall.parentId] : undefined
  const building = level?.parentId ? nodes[level.parentId] : undefined
  if (!isNativeWall(wall) || level?.type !== 'level' || building?.type !== 'building')
    refuse('not_exterior', `Door ${door.id} is not on a wall of a building's level.`)
  if (Math.abs(building.rotation[0]) > 1e-9 || Math.abs(building.rotation[2]) > 1e-9)
    refuse('building_rotation_unsupported', 'The building tips out of the site plane.')
  const { field } = groundOf(nodes)
  const cos = Math.cos(building.rotation[1])
  const sin = Math.sin(building.rotation[1])
  const toSite = ([lx, lz]: Vec2): Vec2 => [
    cos * lx + sin * lz + building.position[0],
    -sin * lx + cos * lz + building.position[2],
  ]
  const ground = (local: Vec2) => {
    const [sx, sz] = toSite(local)
    return field ? heightAt(field, sx, sz) : 0
  }
  const length = getWallCurveLength(wall)
  const { position, height, width: doorWidth } = door as DoorNode
  const curve = getWallCurveFrameAt(wall, position[0] / length)
  const faces = getWallFaceOffsets(wall)
  const floors = floorSlabsOf(record, level)
  const beside = (offset: number): Vec2 => [
    curve.point.x + curve.normal.x * offset,
    curve.point.y + curve.normal.y * offset,
  ]
  const onFloor = ([lx, lz]: Vec2) => floors.some((slab) => onFloorPlate(lx, lz, slab.polygon))
  const a = onFloor(beside(faces.a + 0.15))
  const b = onFloor(beside(faces.b - 0.15))
  if (a === b)
    refuse(
      'not_exterior',
      `Door ${door.id} has a floor on ${a ? 'both sides' : 'neither side'}: steps to the ground climb to a door with a floor on one side only.`,
    )
  // The floor is on the `b` side: out is along the normal, from the `a` face.
  const outward = a ? -1 : 1
  const face = a ? faces.b : faces.a
  const out = (distance: number) => beside(face + outward * distance)
  const plane = levelPlaneWorldY(record, level.id) ?? 0
  const sill = sillOf(
    wall,
    { position, height },
    a ? beside(faces.a + 0.15) : beside(faces.b - 0.15),
    floors,
    plane,
    nodes,
  )
  let rise = sill - ground(out(0.3))
  let stepCount = 1
  let runM = STEP.maxGoing
  for (let i = 0; i < 6; i++) {
    // No riser over 0.19 m: a 0.25 m rise is two steps, not one tall one.
    stepCount = Math.max(1, Math.ceil(rise / STEP.maxRiser - 1e-9))
    const going = Math.min(
      STEP.maxGoing,
      Math.max(STEP.minGoing, STEP.comfort - (2 * rise) / stepCount),
    )
    runM = stepCount * going
    const next = sill - ground(out(runM))
    if (Math.abs(next - rise) < 1e-3) {
      rise = next
      break
    }
    rise = next
  }
  const foot = out(runM)
  const groundAtFootM = ground(foot)
  return {
    door: door as DoorNode,
    level,
    rise,
    stepCount,
    runM,
    sill,
    foot,
    // A flight climbs along +z turned by its rotation: toward the wall is against the outward normal.
    rotation: Math.atan2(-outward * curve.normal.x, -outward * curve.normal.y),
    // A level the ground carries stands its flights on the ground; on any other the foot states
    // the ground's height itself.
    footY: isLevelAtSiteDatum(record, level.id) ? 0 : groundAtFootM - plane,
    footSite: toSite(foot),
    groundAtFootM,
    doorWidth,
  }
}

/**
 * `add_steps_to_ground`: the outside flight an exterior door needs, its top at the sill against
 * the wall, its foot on the ground, the rise and the run solved from the two.
 */
export const addStepsToGround: AgentOperation<z.infer<typeof stepsInput>> = (nodes, raw) => {
  const input = parseInput(stepsInput, raw)
  const solved = solveDoorSteps(nodes, input.doorId)
  const { door, level, rise, stepCount, runM, sill, foot } = solved
  if (rise < -0.02)
    refuse(
      'door_below_ground',
      `The ground outside ${door.id} stands ${(-rise).toFixed(2)} m over its sill: grade the ground down to the door before steps.`,
      { stepM: rise },
    )
  if (rise < 0.05)
    refuse(
      'steps_not_needed',
      `The sill of ${door.id} is ${rise.toFixed(2)} m over the ground outside it; there is no rise to climb.`,
      { stepM: rise },
    )
  const storey = getLevelFloorToFloorHeight(level.id, nodes as never)
  if (rise >= Math.min(storey, 2))
    refuse(
      'steps_too_tall',
      `The sill of ${door.id} is ${rise.toFixed(2)} m over the ground outside it: that is a flight between storeys, not steps to the ground, or ground to raise first.`,
      { rise },
    )
  const width = input.width ?? solved.doorWidth + 0.4
  const segment = createDefaultStairSegment({
    width,
    height: rise,
    length: runM,
    stepCount,
    attachmentSide: 'front',
    fillToFloor: true,
  })
  const stair = StairNode.parse({
    name: `Steps to ${door.name ?? door.id}`,
    parentId: level.id,
    position: [foot[0], round(solved.footY, 4), foot[1]],
    rotation: solved.rotation,
    supportSlabId: GROUND_SUPPORT_ID,
    stairType: 'straight',
    fromLevelId: level.id,
    toLevelId: null,
    totalRise: rise,
    width,
    stepCount,
    railingMode: stepCount > 3 ? 'both' : 'none',
    children: [segment.id],
  })
  return {
    result: {
      stairId: stair.id,
      doorId: door.id,
      stepCount,
      riseM: round(rise, 3),
      runM: round(runM, 3),
      sillM: round(sill, 3),
      foot: [round(solved.footSite[0], 3), round(solved.footSite[1], 3)],
      groundAtFootM: round(solved.groundAtFootM, 3),
    },
    changes: {
      create: [
        { node: stair, parentId: level.id },
        { node: { ...segment, parentId: stair.id }, parentId: stair.id },
      ],
    },
  }
}
