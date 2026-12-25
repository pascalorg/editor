import {
  type AnyNode,
  type AnyNodeId,
  constrainWallCurveOffsetToAvoidIntersections,
  defaultI18n,
  formatAngleRadians,
  formatLinearMeasurement,
  getMaxWallCurveOffset,
  getWallChordFrame,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallLocalFaceZ,
  getWallMidpointHandlePoint,
  getWallThickness,
  type CanonicalHandleDescriptor as HandleDescriptor,
  type HandleEditPlan,
  type HandleReadout,
  isNativeWall,
  needsRoom,
  nodeAlignmentAnchors,
  normalizeWallCurveOffset,
  noWallEdit,
  queryNodes,
  resolveAlignment,
  type SceneApi,
  TUNING,
  type WallNode,
  type WallPlanPoint,
  type WallReason,
  wallEdit,
  wallPullSeed,
} from '@pascal-app/core'
import {
  getAngleToSegmentReference,
  getSegmentAngleReferenceAtPoint,
  getSegmentGridStep,
  isAlignmentGuideActive,
  isAngleSnapActive,
  isMagneticSnapActive,
  isSegmentLongEnough,
  snapScalarToGrid,
  snapWallDraftPointDetailed,
  startWallPull,
  useAlignmentGuides,
  useWallSnapIndicator,
  wordedWallEdit,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { resolveWallOpeningCeiling } from '../shared/wall-opening-ceiling'
import { hasWallCurveBlockingChildren } from './curve-eligibility'
import { lastThatFits, readWallLevel, type WallLevel } from './edit-plan'
import {
  endFits,
  endStuck,
  farEnd,
  linkedEndUpdates,
  planWallEndMove,
  type WallEnd,
  wallsAtEnd,
} from './end-move'
import { wallMoveHandle } from './move'

type Nodes = ReturnType<SceneApi['nodes']>
type Handle = HandleDescriptor<WallNode>

const MIN_THICKNESS = 0.05
/** How far past an end its pull arrow lies, clear of the end's own handle, and off the floor. */
const PULL_REACH = 0.4
const PULL_LIFT = 0.02

/** The walls a drag reads, gathered at its first move and again only if the scene is written. */
function besideOf(wall: WallNode) {
  let held: { nodes: Nodes; walls: WallNode[]; anchors: ReturnType<typeof nodeAlignmentAnchors> }
  return (nodes: Nodes) => {
    if (held?.nodes !== nodes) {
      const level = nodes[wall.parentId as AnyNodeId]
      const ids = level && 'children' in level ? (level.children as readonly string[]) : []
      held = {
        nodes,
        walls: queryNodes(nodes, { parentId: wall.parentId })
          .filter(isNativeWall)
          .filter(({ id }) => id !== wall.id),
        anchors: ids.flatMap((id) => {
          const node = id === wall.id ? undefined : nodes[id as AnyNodeId]
          return node ? nodeAlignmentAnchors(node, nodes) : []
        }),
      }
    }
    return held
  }
}

/** Where a dragged end lands: on another wall, the grid, a 15° ray of the far end, or a line. */
function snapEnd(
  wall: WallNode,
  end: WallEnd,
  point: WallPlanPoint,
  walls: WallNode[],
  anchors: ReturnType<typeof nodeAlignmentAnchors>,
): WallPlanPoint {
  // The walls that come along still stand where the drag found them: their corner is no target.
  const moving = [wall.id, ...wallsAtEnd(wall, end, walls).map(({ id }) => id)] as string[]
  const magnetic = isMagneticSnapActive()
  const snapped = snapWallDraftPointDetailed({
    point,
    walls,
    ignoreWallIds: moving,
    start: wall[farEnd(end)],
    angleSnap: isAngleSnapActive(),
    magnetic,
    captureWallBodies: true,
  })
  let [x, z] = snapped.point
  if (isAlignmentGuideActive()) {
    const { snap, guides } = resolveAlignment({
      moving: [{ nodeId: wall.id, kind: 'corner', x, z }],
      candidates: anchors.filter(({ nodeId }) => !moving.includes(nodeId)),
      threshold: TUNING.line.align,
    })
    useAlignmentGuides
      .getState()
      .set(
        magnetic
          ? guides
          : guides.filter(
              ({ anchor }) => Math.hypot(x - anchor.x, z - anchor.z) <= TUNING.wall.touch,
            ),
      )
    if (snap && magnetic) [x, z] = [x + snap.dx, z + snap.dz]
  } else useAlignmentGuides.getState().clear()
  useWallSnapIndicator.getState().set(snapped.snap ? { x, z, kind: snapped.snap } : null)
  return [x, z]
}

/** The wall's length, its angle to the wall it meets, and whether its corner comes along. */
function endReadout(
  wall: WallNode,
  end: WallEnd,
  nodes: Nodes,
  walls: readonly WallNode[],
  detached: boolean,
): HandleReadout[] {
  const { unit, metricNotation } = useViewer.getState()
  const linked = wallsAtEnd(nodes[wall.id as AnyNodeId] as WallNode, end, walls)
  const follow = new Map(
    detached
      ? []
      : linkedEndUpdates(nodes[wall.id as AnyNodeId] as WallNode, end, wall[end], linked),
  )
  const others = walls.map(
    (other) => ({ ...other, ...follow.get(other.id as AnyNodeId) }) as WallNode,
  )
  const angle = ([end, farEnd(end)] as const)
    .map((at) => {
      const own = getSegmentAngleReferenceAtPoint(wall[at], wall)
      const met = others
        .map((other) => getSegmentAngleReferenceAtPoint(wall[at], other))
        .find((reference) => reference !== null)
      const between = own && met ? getAngleToSegmentReference(own.vector, met) : null
      return between === null ? null : { at, between }
    })
    .find((found) => found !== null)
  const height = resolveWallOpeningCeiling(wall, nodes, 0.5)
  return [
    {
      text: formatLinearMeasurement(getWallCurveLength(wall), unit, metricNotation),
      at: [(wall.start[0] + wall.end[0]) / 2, height + 0.3, (wall.start[1] + wall.end[1]) / 2],
    },
    ...(angle
      ? [
          {
            text: formatAngleRadians(angle.between),
            at: [wall[angle.at][0], 0.34, wall[angle.at][1]] as const,
          },
        ]
      : []),
    ...(linked.length
      ? [
          {
            text: detached
              ? defaultI18n._(
                  /* i18n */ { id: 'node.wall.end.detaching', message: 'Detaching corner' },
                )
              : defaultI18n._(
                  /* i18n */ { id: 'node.wall.end.altToDetach', message: 'Alt to detach' },
                ),
            at: [wall[end][0], -0.3, wall[end][1]] as const,
          },
        ]
      : []),
  ]
}

function endHandle(wall: WallNode, end: WallEnd): Handle {
  const beside = besideOf(wall)
  let level: WallLevel | null = null
  const read = (nodes: Nodes) => {
    if (level?.nodes !== nodes) level = readWallLevel(wall.id as AnyNodeId, nodes)
    return level
  }
  let stopped: WallReason | null = null
  let planned: { level: WallLevel; key: string; edit: HandleEditPlan } | null = null
  return {
    kind: 'point',
    field: end,
    endpoint: end,
    // The wall's own space runs along its chord from its start.
    placement: {
      position: ({ start, end: far }) =>
        end === 'start' ? [0, 0, 0] : [Math.hypot(far[0] - start[0], far[1] - start[1]), 0, 0],
    },
    // Alt lets the end go free: nothing catches it, and its corner stays behind.
    apply: (initial, [x, , z], scene, modifiers) => {
      if (modifiers?.altKey) {
        useAlignmentGuides.getState().clear()
        useWallSnapIndicator.getState().clear()
      }
      const { walls, anchors } = beside(scene.nodes())
      const point: WallPlanPoint = modifiers?.altKey
        ? [x, z]
        : snapEnd(initial, end, [x, z], walls, anchors)
      stopped = null
      if (!isSegmentLongEnough(point, initial[farEnd(end)])) return {}
      const level = read(scene.nodes())
      const free = !!modifiers?.altKey
      const stuck = level && endStuck(level, end, point, free)
      if (!level || !needsRoom(stuck)) return { [end]: point }
      // As far as the doors and windows leave room.
      stopped = stuck
      const from = level.wall[end]
      if (!endFits(level, end, from, free)) return { [end]: from }
      return {
        [end]: lastThatFits(
          (t): WallPlanPoint => [
            from[0] + (point[0] - from[0]) * t,
            from[1] + (point[1] - from[1]) * t,
          ],
          (at) => endFits(level, end, at, free),
        ),
      }
    },
    plan: (_initial, patch, scene, modifiers) => {
      const level = read(scene.nodes())
      const point = patch[end] as WallPlanPoint | undefined
      if (!level || !point) return null
      const detached = !!modifiers?.altKey
      const key = `${point},${detached},${needsRoom(stopped) ? stopped.needs.id : stopped}`
      if (planned?.level !== level || planned.key !== key)
        planned = {
          level,
          key,
          edit:
            point[0] === level.wall[end][0] && point[1] === level.wall[end][1]
              ? wordedWallEdit(noWallEdit(stopped))
              : planWallEndMove(level, end, point, { detached, stopped }),
        }
      return planned.edit
    },
    readout: (initial, patch, scene, modifiers) =>
      endReadout(
        { ...initial, ...patch },
        end,
        scene.nodes(),
        beside(scene.nodes()).walls,
        modifiers?.altKey ?? false,
      ),
  }
}

/** A plan vector of the level in the wall's own space, which runs along its chord. */
function alongChord(wall: WallNode, dx: number, dz: number): [number, number] {
  const { tangent, normal } = getWallChordFrame(wall)
  return [dx * tangent.x + dz * tangent.y, dx * normal.x + dz * normal.y]
}

/** The wall's bend, dragged from the middle of its line. */
function curveHandle(wall: WallNode): Handle {
  const beside = besideOf(wall)
  const chord = getWallChordFrame(wall)
  const limit = getMaxWallCurveOffset(wall)
  let planned: { level: WallLevel; bend: number; edit: HandleEditPlan } | null = null
  return {
    kind: 'point',
    field: 'curveOffset',
    // Smaller than the two ends until the pointer is on it.
    role: 'quiet',
    placement: {
      // Halfway up: the middle of the wall's foot, top and faces have handles of their own.
      position: (node, scene) => {
        const point = getWallMidpointHandlePoint(node)
        const [x, z] = alongChord(node, point.x - node.start[0], point.y - node.start[1])
        return [x, resolveWallOpeningCeiling(node, scene.nodes(), 0.5) / 2, z]
      },
    },
    apply: (initial, [x, , z], scene, modifiers) => {
      const bend = -(
        (x - chord.midpoint.x) * chord.normal.x +
        (z - chord.midpoint.y) * chord.normal.y
      )
      const step = modifiers?.altKey ? 0 : getSegmentGridStep()
      const asked = Math.max(-limit, Math.min(limit, snapScalarToGrid(bend, step)))
      return {
        curveOffset: constrainWallCurveOffsetToAvoidIntersections(
          initial,
          normalizeWallCurveOffset(initial, asked),
          beside(scene.nodes()).walls,
        ),
      }
    },
    plan: (_initial, patch, scene) => {
      const nodes = scene.nodes()
      const level =
        planned?.level.nodes === nodes ? planned.level : readWallLevel(wall.id as AnyNodeId, nodes)
      if (!level || patch.curveOffset === undefined) return null
      if (planned?.level !== level || planned.bend !== patch.curveOffset)
        planned = {
          level,
          bend: patch.curveOffset,
          edit: wordedWallEdit(
            wallEdit(
              level,
              {
                create: [],
                update: [{ id: wall.id as AnyNodeId, data: { curveOffset: patch.curveOffset } }],
                delete: [],
              },
              {},
            ),
          ),
        }
      return planned.edit
    },
  }
}

/** Both faces out or in, from a quarter along the wall: its middle is where a side is pushed. */
function thicknessHandle(side: 1 | -1): Handle {
  const outward = (wall: WallNode) => {
    const { normal } = getWallCurveFrameAt(wall, 0.25)
    return alongChord(wall, normal.x * side, normal.y * side)
  }
  return {
    kind: 'extent',
    field: 'thickness',
    axis: 'z',
    dragAxis: (wall) => {
      const [x, z] = outward(wall)
      return [x, 0, z]
    },
    anchor: 'center',
    gridSnap: true,
    min: MIN_THICKNESS,
    currentValue: getWallThickness,
    apply: (_wall, thickness) => ({ thickness }),
    placement: {
      position: (wall, scene) => {
        const { point, normal } = getWallCurveFrameAt(wall, 0.25)
        const across = getWallLocalFaceZ(wall, side > 0 ? 'a' : 'b') + side * 0.12
        const [x, z] = alongChord(
          wall,
          point.x + normal.x * across - wall.start[0],
          point.y + normal.y * across - wall.start[1],
        )
        return [x, resolveWallOpeningCeiling(wall, scene.nodes(), 0.25) / 2, z]
      },
      // The arrow of a `z` handle points along +z; a bent wall's face turns from that.
      rotationY: (wall) => {
        const [x, z] = outward(wall)
        return Math.atan2(x, z)
      },
    },
  }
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
    endHandle(wall, 'start'),
    endHandle(wall, 'end'),
    ...(hasWallCurveBlockingChildren(children) ? [] : [curveHandle(wall)]),
    // A railing's posts set its thickness, and the layers of an assembly theirs.
    ...(wall.wallType === 'railing' || (wall.assembly && wall.wallType !== 'curtain')
      ? []
      : [thicknessHandle(1), thicknessHandle(-1)]),
    pullHandle('start'),
    pullHandle('end'),
    wallMoveHandle(wall),
  ]
}
