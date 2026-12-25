import {
  type AnyNode,
  linkPorts,
  nodeAlignmentAnchors,
  nodeRegistry,
  TUNING,
  useScene,
  type WallNode,
  wallDraftFields,
} from '@pascal-app/core'
import useEditor, {
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../store/use-editor'
import { clearSurfacePlanSnapFeedback, resolveSurfacePlanPointSnap } from './surface-plan-snap'

type Point = [number, number]
/** Capture indexed siblings once. Draft moves never scan the document. */
export function drawingSnapTargets(parentId: string, excludeId?: string) {
  const siblings = useScene.document
    .byParent(parentId)
    .filter((n) => n.id !== excludeId && n.visible !== false)
  const nodes = useScene.getState().nodes
  const walls: WallNode[] = []
  const segment = (node: AnyNode, start: Point, end: Point, suffix = '') =>
    walls.push({
      id: `${node.id}${suffix}`,
      ...wallDraftFields(),
      type: 'wall',
      object: 'node',
      parentId,
      start,
      end,
      visible: true,
      metadata: {},
      children: [],
      frontSide: 'unknown',
      backSide: 'unknown',
    } as WallNode)
  for (const node of siblings) {
    const shape = node as unknown as {
      start?: Point
      end?: Point
      position?: [number, number, number]
      thickness?: number
      curveOffset?: number
    }
    const target = nodeRegistry.forNode(node)?.drawingSnap
    if (target === 'segment' && shape.start?.length === 2 && shape.end?.length === 2) {
      segment(node, shape.start, shape.end)
      if (shape.thickness && !shape.curveOffset) {
        const dx = shape.end[0] - shape.start[0],
          dz = shape.end[1] - shape.start[1]
        const length = Math.hypot(dx, dz)
        if (length > 0)
          for (const side of [-1, 1]) {
            const x = (((-dz / length) * shape.thickness) / 2) * side,
              z = (((dx / length) * shape.thickness) / 2) * side
            segment(
              node,
              [shape.start[0] + x, shape.start[1] + z],
              [shape.end[0] + x, shape.end[1] + z],
              `:${side}`,
            )
          }
      }
    } else if (target === 'point' && shape.position)
      segment(node, [shape.position[0], shape.position[2]], [shape.position[0], shape.position[2]])
  }
  const candidates = siblings.flatMap((node) => nodeAlignmentAnchors(node, nodes))
  const bands = siblings.filter(
    (node): node is WallNode => 'frontSide' in node && 'backSide' in node,
  )
  return {
    walls,
    bands,
    candidates,
    nodes,
    levelId: parentId as string | null,
    ports: siblings.flatMap((node) => linkPorts(node) ?? []),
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
  targets: ReturnType<typeof drawingSnapTargets> | undefined,
  magnetic: boolean,
  constraint: {
    start?: Point
    angle?: boolean
    ray?: number | null
    length?: number | null
  } = {},
): Point {
  clearSurfacePlanSnapFeedback()
  const { start, angle, ray, length } = constraint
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

/** A handle holds this resolver for the drag; targets refresh only after authored changes. */
export function drawingPointSnapper(node: AnyNode) {
  let targets: ReturnType<typeof drawingSnapTargets> | undefined
  return (raw: Point, alt: boolean, start?: Point): Point => {
    clearSurfacePlanSnapFeedback()
    if (alt) return raw
    if (!targets || targets.nodes !== useScene.getState().nodes)
      targets = drawingSnapTargets(node.parentId!, node.id)
    const step = isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
    const fallback: Point = step ? (raw.map((v) => Math.round(v / step) * step) as Point) : raw
    return snapDrawingPoint(raw, fallback, targets, isMagneticSnapActive(), {
      start,
      angle: isAngleSnapActive(),
    })
  }
}
