import {
  type AnyNode,
  type AnyNodeId,
  constrainWallCurveOffsetToAvoidIntersections,
  getWallChordFrame,
  getWallCurveFrameAt,
  getWallLocalFaceZ,
  getWallThickness,
  type CanonicalHandleDescriptor as HandleDescriptor,
  isNativeWall,
  queryNodes,
  type SceneApi,
  type WallNode,
  type WallPlanPoint,
  wallEdit,
  wallPullSeed,
} from '@pascal-app/core'
import { pathPointHandles, startWallPull, wordedWallEdit } from '@pascal-app/editor'
import { bendHandle, type LineBody, thicknessHandles } from '../shared/line-handles'
import { resolveWallOpeningCeiling } from '../shared/wall-opening-ceiling'
import { hasWallCurveBlockingChildren } from './curve-eligibility'
import { readWallLevel, type WallLevel } from './edit-plan'
import { planWallEndDrag, type WallEnd, wallsAtEnd } from './end-move'
import { wallMoveHandle } from './move'

type Nodes = ReturnType<SceneApi['nodes']>
type Handle = HandleDescriptor<WallNode>

const MIN_THICKNESS = 0.05
/** How far past an end its pull arrow lies, clear of the end's own handle, and off the floor. */
const PULL_REACH = 0.4
const PULL_LIFT = 0.02

/** A plan vector of the level in the wall's own space, which runs along its chord. */
function alongChord(wall: WallNode, dx: number, dz: number): [number, number] {
  const { tangent, normal } = getWallChordFrame(wall)
  return [dx * tangent.x + dz * tangent.y, dx * normal.x + dz * normal.y]
}

/** Halfway up: the middle of the wall's foot, its top and its sides have handles of their own. */
const body: LineBody<WallNode> = {
  place: (wall, [px, pz]) => {
    const [x, z] = alongChord(wall, px - wall.start[0], pz - wall.start[1])
    return [x, 0, z]
  },
  middle: (wall, t, scene) => resolveWallOpeningCeiling(wall, scene.nodes(), t) / 2,
}

const wallsBeside = (wall: WallNode, nodes: Nodes) =>
  queryNodes(nodes, { parentId: wall.parentId }).filter(isNativeWall)

/** What a wall's edits are planned on, read again only when the scene is written. */
function levelReader(wall: WallNode) {
  let level: WallLevel | null = null
  return (scene: SceneApi) => {
    const nodes = scene.nodes()
    if (level?.nodes !== nodes) level = readWallLevel(wall.id as AnyNodeId, nodes)
    return level
  }
}

/** Both ends of the wall: what a new place of one does to the walls, their doors and the rooms. */
function endHandles(wall: WallNode): Handle[] {
  const read = levelReader(wall)
  return pathPointHandles(wall, ['start', 'end'], {
    place: body.place,
    measureAt: (node, scene) => resolveWallOpeningCeiling(node, scene.nodes(), 0.5) + 0.3,
    joined: (node, end, nodes) => wallsAtEnd(node, end, wallsBeside(node, nodes as Nodes)),
    plan: (_wall, patch, scene, { end, detached }) => {
      const level = read(scene)
      const point = end && (patch[end] as WallPlanPoint | undefined)
      return level && point ? planWallEndDrag(level, end, point, detached) : null
    },
  })
}

/** The wall's bend, as far as the walls beside it leave room. */
function curveHandle(wall: WallNode): Handle {
  const read = levelReader(wall)
  return bendHandle(wall, {
    ...body,
    within: (node, bend, scene) =>
      constrainWallCurveOffsetToAvoidIntersections(node, bend, read(scene)?.walls ?? []),
    plan: ({ id }, data, scene) => {
      const level = read(scene)
      const update = [{ id: id as AnyNodeId, data: data as Partial<AnyNode> }]
      return level && wordedWallEdit(wallEdit(level, { create: [], update, delete: [] }, {}))
    },
  })
}

/** Past an end, out along the wall: pressed and dragged, it draws the next wall from there. */
function pullHandle(end: WallEnd): Handle {
  const out = (wall: WallNode) => {
    const seed = wallPullSeed(wall, end)
    return seed ? alongChord(wall, seed.reference[0], seed.reference[1]) : ([1, 0] as const)
  }
  return {
    kind: 'action',
    cursor: 'grab',
    onActivate: (wall, _scene, { press }) => startWallPull(wall.id, end, press ?? {}),
    placement: {
      position: (wall) => {
        const [x, z] = out(wall)
        const foot =
          end === 'start' ? 0 : Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
        return [foot + x * PULL_REACH, PULL_LIFT, z * PULL_REACH]
      },
      rotationY: (wall) => {
        const [x, z] = out(wall)
        return Math.atan2(-z, x)
      },
    },
  }
}

/** A wall's own handles; its height and its sides have theirs. */
export function wallHandles(wall: WallNode, scene?: SceneApi): Handle[] {
  const nodes = scene?.nodes() ?? {}
  const children = (wall.children ?? []).flatMap(
    (id) => (nodes as Record<string, AnyNode>)[id] ?? [],
  )
  return [
    ...endHandles(wall),
    ...(hasWallCurveBlockingChildren(children) ? [] : [curveHandle(wall)]),
    // A railing's posts set its thickness, and the layers of an assembly theirs.
    ...(wall.wallType === 'railing' || (wall.assembly && wall.wallType !== 'curtain')
      ? []
      : thicknessHandles({
          ...body,
          frameAt: getWallCurveFrameAt,
          face: (node, side) => side * getWallLocalFaceZ(node, side > 0 ? 'a' : 'b'),
          thickness: getWallThickness,
          min: MIN_THICKNESS,
        })),
    pullHandle('start'),
    pullHandle('end'),
    wallMoveHandle(wall),
  ]
}
