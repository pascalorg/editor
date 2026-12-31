import {
  type AlignmentAnchor,
  type AnyNode,
  type AnyNodeId,
  type FenceNode,
  isSplineFence,
  linkPorts,
  nodeAlignmentAnchors,
  nodeRegistry,
  resolveAlignment,
  roomBoundaryKinds,
  sampleFenceCenterline,
  TUNING,
  useScene,
  type WallNode,
  wallDraftFields,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { getSegmentAngleReferenceAtPoint } from '../components/tools/shared/segment-angle'
import {
  findWallSnapTarget,
  getSegmentGridStep,
  type SnapLine,
  snapWallDraftPointDetailed,
} from '../components/tools/wall/wall-drafting'
import useAlignmentGuides from '../store/use-alignment-guides'
import useEditor, {
  isAlignmentGuideActive,
  isAngleSnapActive,
  isMagneticSnapActive,
  isSnappingOff,
} from '../store/use-editor'
import useWallSnapIndicator from '../store/use-wall-snap-indicator'
import { drawingSurfaceLines } from './drawing-surface'
import { clearSurfacePlanSnapFeedback, resolveSurfacePlanPointSnap } from './surface-plan-snap'

type Point = [number, number]

/** What a drawn line's ends join: its own kind; for one whose body closes rooms, every such kind. */
export const joinedBy = (kind: string | undefined) => {
  const bodies = roomBoundaryKinds('body')
  const joined = bodies.some((body) => body === kind) ? new Set<unknown>(bodies) : null
  return ({ type }: SnapLine) => type === kind || !!joined?.has(type)
}
interface Nodes {
  readonly [id: string]: AnyNode
}

/** A node as the line it runs along, bent or not; null when it runs along none. */
export function snapLineOf(node: AnyNode): SnapLine | null {
  const line = node as SnapLine & { path?: FenceNode['path'] }
  if (line.start?.length !== 2 || line.end?.length !== 2) return null
  if (!isSplineFence(line)) return line
  const points = sampleFenceCenterline(node as FenceNode).map(({ x, y }): Point => [x, y])
  return { ...line, start: points[0]!, end: points.at(-1)!, points }
}

function captureTargets(parentId: string, nodes: Nodes) {
  const siblings = useScene.document.byParent(parentId).filter((node) => node.visible !== false)
  const lines: SnapLine[] = []
  const structural: SnapLine[] = []
  const segment = (id: string, start: Point, end: Point, curveOffset?: number) =>
    structural.push({
      id: id as WallNode['id'],
      ...wallDraftFields(),
      type: 'wall',
      object: 'node',
      parentId,
      start,
      end,
      curveOffset,
      visible: true,
      metadata: {},
      children: [],
      frontSide: 'unknown',
      backSide: 'unknown',
    })
  for (const node of siblings) {
    const { drawingSnap, pointSnap } = nodeRegistry.forNode(node) ?? {}
    const line = drawingSnap === 'segment' || pointSnap ? snapLineOf(node) : null
    if (line) lines.push(line)
    const { position } = node as { position?: [number, number, number] }
    if (drawingSnap === 'point' && position)
      segment(node.id, [position[0], position[2]], [position[0], position[2]])
    if (drawingSnap !== 'segment' || !line) continue
    segment(node.id, line.start, line.end, line.curveOffset)
    if (!line.thickness || line.curveOffset) continue
    const [dx, dz] = [line.end[0] - line.start[0], line.end[1] - line.start[1]]
    const length = Math.hypot(dx, dz)
    if (!length) continue
    for (const side of [-1, 1]) {
      const [x, z] = [
        ((-dz / length) * line.thickness * side) / 2,
        ((dx / length) * line.thickness * side) / 2,
      ]
      segment(node.id, [line.start[0] + x, line.start[1] + z], [line.end[0] + x, line.end[1] + z])
    }
  }
  return {
    /** What runs along a line, as it runs. */
    lines,
    /** The structural targets: the lines and faces of some kinds, the points of others. */
    walls: structural,
    bands: siblings.filter(
      (node): node is WallNode => 'frontSide' in node && 'backSide' in node,
    ) as WallNode[],
    candidates: siblings.flatMap((node) => nodeAlignmentAnchors(node, nodes)),
    nodes,
    levelId: parentId as string | null,
    ports: siblings.flatMap((node) =>
      (linkPorts(node) ?? []).map((port) => ({ ...port, nodeId: node.id as AnyNodeId })),
    ),
  }
}
export type DrawingSnapTargets = ReturnType<typeof captureTargets>

let captured: { parentId: string; targets: DrawingSnapTargets } | null = null
/**
 * What a point can catch: all that stands beside it on its own storey and is seen, but what moves
 * with it. Gathered once for each version of the scene, whoever asks; a pointer move reads nothing.
 */
export function drawingSnapTargets(
  parentId: string,
  moving?: string | ReadonlySet<string>,
): DrawingSnapTargets {
  const { nodes } = useScene.getState()
  if (captured?.parentId !== parentId || captured.targets.nodes !== nodes)
    captured = { parentId, targets: captureTargets(parentId, nodes) }
  const { targets } = captured
  if (!moving) return targets
  const still = (id: string) => (typeof moving === 'string' ? id !== moving : !moving.has(id))
  return {
    ...targets,
    lines: targets.lines.filter(({ id }) => still(id)),
    walls: targets.walls.filter(({ id }) => still(id)),
    bands: targets.bands.filter(({ id }) => still(id)),
    candidates: targets.candidates.filter(({ nodeId }) => still(nodeId)),
    ports: targets.ports.filter(({ nodeId }) => still(nodeId)),
  }
}
/**
 * A leg given a direction ends there, as long as it was: the length typed, else what it reaches, else
 * the last leg's where the pointer has not left the corner. In radians from +x towards +z.
 */
export function turnLeg(
  points: readonly Point[],
  end: Point,
  heading: number,
  length?: number | null,
): Point {
  const start = points.at(-1)!
  const before = points.at(-2) ?? start
  const reach =
    length ??
    [end, before].map((p) => Math.hypot(p[0] - start[0], p[1] - start[1])).find((d) => d > 0.001) ??
    0
  return [start[0] + Math.cos(heading) * reach, start[1] + Math.sin(heading) * reach]
}
export function snapDrawingPoint(
  raw: Point,
  fallback: Point,
  targets: DrawingSnapTargets | undefined,
  magnetic: boolean,
  constraint: {
    start?: Point
    angle?: boolean
    ray?: number | null
    length?: number | null
    /** What is drawn: its ends join what `joinedBy` says, snapping off or not. */
    kind?: string
  } = {},
): Point {
  clearSurfacePlanSnapFeedback()
  const { start, angle, ray, length, kind } = constraint
  if (start && (angle || ray != null || length != null)) {
    const bearing = Math.atan2(raw[1] - start[1], raw[0] - start[0])
    const direction =
      ray != null
        ? ray * TUNING.turn.step
        : angle
          ? Math.round(bearing / TUNING.turn.step) * TUNING.turn.step
          : bearing
    const distance = length ?? Math.hypot(raw[0] - start[0], raw[1] - start[1])
    fallback = [
      start[0] + Math.cos(direction) * distance,
      start[1] + Math.sin(direction) * distance,
    ]
  }
  if (!targets || ray != null || length != null) return fallback
  if (isSnappingOff()) {
    const { point, snap, targetWallIds } = snapWallDraftPointDetailed({
      point: raw,
      walls: targets.lines.filter(joinedBy(kind)),
    })
    if (!snap) return fallback
    useWallSnapIndicator
      .getState()
      .set({ x: point[0], z: point[1], kind: snap, wallIds: targetWallIds })
    return [point[0], point[1]]
  }
  const structural = resolveSurfacePlanPointSnap({
    ...targets,
    rawPoint: raw,
    fallbackPoint: raw,
    magnetic: true,
    align: false,
    step: 0,
  })
  if (structural.wallSnap) return structural.point
  return resolveSurfacePlanPointSnap({
    ...targets,
    walls: [],
    rawPoint: raw,
    fallbackPoint: fallback,
    magnetic,
    step: 0,
  }).point
}

type LineSnapOptions = {
  /** The point before it, which the 15° rays turn about. */
  start?: Point
  /** Lines to join besides those in the scene. */
  drawn?: readonly SnapLine[]
  /** Lines to line up with that cannot be joined, and what aligns with them. */
  seen?: { lines: readonly SnapLine[]; anchors: readonly AlignmentAnchor[] }
  /** False: it lines up with nothing. */
  align?: boolean
}

/** Along the body a point was caught on, to where something lines up with it. */
function slideAlong(line: SnapLine, at: Point, anchors: readonly AlignmentAnchor[]): Point {
  const direction = getSegmentAngleReferenceAtPoint(at, line)?.vector
  if (!direction) return at
  const [axis, across] = Math.abs(direction[0]) >= Math.abs(direction[1]) ? [0, 1] : [1, 0]
  const { guides } = resolveAlignment({
    moving: [{ nodeId: line.id, kind: 'corner', x: at[0], z: at[1] }],
    candidates: anchors,
    threshold: TUNING.line.align,
  })
  const guide = guides.find((entry) => entry.axis === (axis ? 'z' : 'x'))
  if (!guide) return at
  const slide = guide.coord - at[axis]!
  const next: Point = [...at]
  next[axis] = guide.coord
  next[across] = at[across]! + (slide * direction[across]!) / direction[axis]!
  return findWallSnapTarget(next, [line], { radius: 1e-3 }) ?? at
}

/** The guides through a placed point: those it stands on, and off Lines mode only the near ones. */
function showGuides(at: Point, anchors: readonly AlignmentAnchor[], magnetic: boolean) {
  const { guides } = resolveAlignment({
    moving: [{ nodeId: '__point__', kind: 'corner', x: at[0], z: at[1] }],
    candidates: magnetic
      ? anchors
      : anchors.filter(({ x, z }) => Math.hypot(at[0] - x, at[1] - z) <= TUNING.wall.touch),
    threshold: magnetic ? 1e-6 : TUNING.line.align,
  })
  useAlignmentGuides.getState().set(guides)
}

/**
 * Where a point of a line lands, drawn or dragged, in both views. Corners, middles, crossings and
 * bodies come first, as far as the kind reaches for them (`pointSnap`); then the grid or a 15° ray;
 * then what it lines up with. The snapping mode says which. Alt leaves it at the pointer.
 */
export function linePointSnapper(
  node: { type: string; parentId?: string | null },
  moving?: () => ReadonlySet<string>,
) {
  let held: {
    nodes: Nodes
    ignored?: ReadonlySet<string>
    targets: DrawingSnapTargets
    own: readonly SnapLine[]
  } | null = null
  return (
    raw: Point,
    alt: boolean,
    { start, drawn = [], seen, align = true }: LineSnapOptions = {},
  ): { point: Point; targetIds: string[] } => {
    clearSurfacePlanSnapFeedback()
    if (alt || !node.parentId) return { point: raw, targetIds: [] }
    const ignored = moving?.()
    if (held?.nodes !== useScene.getState().nodes || held.ignored !== ignored) {
      const targets = drawingSnapTargets(node.parentId, ignored)
      const own = targets.lines.filter(joinedBy(node.type))
      held = { nodes: targets.nodes, ignored, targets, own }
    }
    const reach = nodeRegistry.get(node.type)?.pointSnap
    const off = isSnappingOff()
    const magnetic = isMagneticSnapActive()
    const angleSnap = !!start && isAngleSnapActive()
    const step = getSegmentGridStep()
    const place = { point: raw, start, angleSnap, step, magnetic }
    const joinable = drawn.length ? [...held.own, ...drawn] : held.own
    let caught = snapWallDraftPointDetailed({
      ...place,
      walls: off ? joinable : !reach ? [] : seen ? [...joinable, ...seen.lines] : joinable,
      bodyWalls: reach ? joinable : [],
      captureWallBodies: true,
      snapRadii: reach?.own,
    })
    const others = reach
      ? magnetic && reach.others
      : (magnetic || angleSnap || step > 0) && TUNING.wall.outline
    if (!caught.snap && others && !off) {
      const structural = snapWallDraftPointDetailed({
        point: raw,
        walls: held.targets.walls,
        step: 0,
        snapRadii: others,
      })
      if (structural.snap) caught = structural
    }
    let { point } = caught
    if (align && isAlignmentGuideActive()) {
      const anchors = seen ? [...held.targets.candidates, ...seen.anchors] : held.targets.candidates
      if (magnetic && caught.snap === 'wall') {
        const [host] = caught.targetWallIds
        const line = [...joinable, ...held.targets.walls].find(
          (other) =>
            other.id === host && findWallSnapTarget(caught.point, [other], { radius: 1e-6 }),
        )
        if (line) point = slideAlong(line, point, anchors)
      } else if (magnetic && !caught.snap) {
        const { snap } = resolveAlignment({
          moving: [{ nodeId: '__point__', kind: 'corner', x: point[0], z: point[1] }],
          candidates: anchors,
          threshold: TUNING.line.align,
        })
        if (snap) point = [point[0] + snap.dx, point[1] + snap.dz]
      }
      showGuides(point, anchors, magnetic)
    }
    const targetIds = [...new Set(caught.targetWallIds)]
    if (caught.snap)
      useWallSnapIndicator
        .getState()
        .set({ x: point[0], z: point[1], kind: caught.snap, wallIds: targetIds })
    return { point: [point[0], point[1]], targetIds }
  }
}

/** The same for a node's own point, held for a drag of it. */
export function drawingPointSnapper(node: AnyNode, moving?: () => ReadonlySet<string>) {
  const self = new Set([node.id])
  const snap = linePointSnapper(node, moving ?? (() => self))
  return (raw: Point, alt: boolean, start?: Point): Point => snap(raw, alt, { start }).point
}

let armed: {
  kind: string
  levelId: string | null
  snap: ReturnType<typeof linePointSnapper>
} | null = null
/** Where the armed tool puts a point it draws from `start`, in either view. */
export function snapDrawnPoint(raw: Point, start?: Point, alt = false): Point {
  const kind = useEditor.getState().tool
  const { levelId } = useViewer.getState().selection
  if (!kind) return raw
  if (armed?.kind !== kind || armed.levelId !== levelId)
    armed = { kind, levelId, snap: linePointSnapper({ type: kind, parentId: levelId }) }
  const drawn = drawingSurfaceLines()
  return armed.snap(raw, alt, { start, drawn, align: !drawn.length }).point
}
