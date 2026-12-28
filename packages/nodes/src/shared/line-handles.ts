import {
  type CanonicalHandleDescriptor,
  getMaxWallCurveOffset,
  getWallChordFrame,
  getWallMidpointHandlePoint,
  type HandleEditPlan,
  normalizeWallCurveOffset,
  type SceneApi,
} from '@pascal-app/core'
import { getSegmentGridStep, type LineNode, snapScalarToGrid } from '@pascal-app/editor'

/** A node drawn from a start to an end, straight or bent, and how its handles stand on it. */
export type LineBody<N> = {
  /** Where a plan point lies in the node's own space. */
  place: (node: N, point: [number, number], scene: SceneApi) => readonly [number, number, number]
  /** How high the middle of its body is over its foot, `t` along it. */
  middle: (node: N, t: number, scene: SceneApi) => number
}
type Line = LineNode & { curveOffset?: number }
type Frame = { point: { x: number; y: number }; normal: { x: number; y: number } }

/** How far off its face a thickness arrow stands, and how far along: a side is pushed at its middle. */
const OFF_FACE = 0.12
const ALONG = 0.25

/** Both faces out or in about the centre line. */
export function thicknessHandles<N extends Line>({
  place,
  middle,
  frameAt,
  face,
  thickness,
  min,
}: LineBody<N> & {
  frameAt: (node: N, t: number) => Frame
  /** How far the face on the side of `normal` (1) or across from it (-1) is from the line. */
  face: (node: N, side: 1 | -1) => number
  thickness: (node: N) => number
  min: number
}): CanonicalHandleDescriptor<N>[] {
  return ([1, -1] as const).map((side) => {
    const at = (node: N, across: number, scene: SceneApi) => {
      const { point, normal } = frameAt(node, ALONG)
      return place(
        node,
        [point.x + normal.x * side * across, point.y + normal.y * side * across],
        scene,
      )
    }
    const outward = (node: N, scene: SceneApi) => {
      const [from, to] = [at(node, 0, scene), at(node, 1, scene)]
      return [to[0] - from[0], 0, to[2] - from[2]] as [number, number, number]
    }
    return {
      kind: 'extent',
      field: 'thickness',
      axis: 'z',
      dragAxis: outward,
      anchor: 'center',
      gridSnap: true,
      min,
      currentValue: thickness,
      apply: (_node, value) => ({ thickness: value }) as unknown as Partial<N>,
      placement: {
        position: (node, scene) => {
          const [x, y, z] = at(node, face(node, side) + OFF_FACE, scene)
          return [x, y + middle(node, ALONG, scene), z]
        },
        // The arrow of a `z` handle points along +z; a bent line's face turns from that.
        rotationY: (node, scene) => {
          const [x, , z] = outward(node, scene)
          return Math.atan2(x, z)
        },
      },
    }
  })
}

/** The bend of a line, dragged from its middle. */
export function bendHandle<N extends Line>(
  line: N,
  {
    place,
    middle,
    within = (_node, bend) => bend,
    plan,
  }: LineBody<N> & {
    /** The bend it may have, when something beside it is in the way. */
    within?: (node: N, bend: number, scene: SceneApi) => number
    plan: (node: N, patch: Partial<N>, scene: SceneApi) => HandleEditPlan | null
  },
): CanonicalHandleDescriptor<N> {
  const { midpoint, normal } = getWallChordFrame(line)
  const limit = getMaxWallCurveOffset(line)
  let planned: { nodes: object; bend: number; edit: HandleEditPlan | null } | null = null
  return {
    kind: 'point',
    field: 'curveOffset',
    // Smaller than the two ends until the pointer is on it.
    role: 'quiet',
    placement: {
      position: (node, scene) => {
        const point = getWallMidpointHandlePoint(node)
        const [x, y, z] = place(node, [point.x, point.y], scene)
        return [x, y + middle(node, 0.5, scene), z]
      },
    },
    apply: (initial, [x, , z], scene, modifiers) => {
      const bend = (midpoint.x - x) * normal.x + (midpoint.y - z) * normal.y
      const step = modifiers?.altKey ? 0 : getSegmentGridStep()
      const asked = Math.max(-limit, Math.min(limit, snapScalarToGrid(bend, step)))
      return {
        curveOffset: within(initial, normalizeWallCurveOffset(initial, asked), scene),
      } as Partial<N>
    },
    plan: (initial, patch, scene) => {
      const bend = patch.curveOffset
      if (bend === undefined) return null
      const nodes = scene.nodes()
      if (planned?.nodes !== nodes || planned.bend !== bend)
        planned = { nodes, bend, edit: plan(initial, patch, scene) }
      return planned.edit
    },
  }
}
