import type {
  FloorplanGeometry,
  FloorplanPoint,
  GeometryContext,
  RobotNode,
} from '@pascal-app/core'
import { robotNodeExtent } from './extent'
import { robotPlacement } from './stored-placement'

const BODY_FILL = '#cbd5e1'
const BODY_STROKE = '#475569'
const ROTATE_ARROW_OFFSET = 0.22

/**
 * The robot in plan: what it occupies (the extent its footprint uses, dashed while only the
 * fallback box is known), its forward heading (+X of its frame) and the point it stands on. No
 * legs, wheels or floor are assumed: a vacuum robot and a humanoid differ by their extent alone.
 */
export function buildRobotFloorplan(node: RobotNode, ctx: GeometryContext): FloorplanGeometry {
  const { position, rotation } = robotPlacement(node)
  const [px, , pz] = position
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  // A local (x, z) in the robot's frame, on the plan: a positive yaw turns +X toward −Z.
  const toPlan = (x: number, z: number): FloorplanPoint => [
    px + x * cos + z * sin,
    pz - x * sin + z * cos,
  ]
  const { min, max, known } = robotNodeExtent(node)
  const view = ctx.viewState
  const palette = view?.palette
  const selected = (view?.selected || view?.highlighted) ?? false
  const stroke =
    selected && palette
      ? palette.selectedStroke
      : view?.hovered && palette
        ? palette.wallHoverStroke
        : BODY_STROKE
  const fill = selected && palette ? palette.selectedFill : BODY_FILL

  // Forward mark: a chevron inside the front of the extent, sized to it.
  const length = Math.min(max[0] - min[0], max[2] - min[2])
  const tip = max[0] - length * 0.12
  const back = tip - length * 0.3
  const half = length * 0.22

  const children: FloorplanGeometry[] = [
    {
      kind: 'polygon',
      points: [
        toPlan(min[0], min[2]),
        toPlan(max[0], min[2]),
        toPlan(max[0], max[2]),
        toPlan(min[0], max[2]),
      ],
      fill,
      fillOpacity: 0.6,
      stroke,
      strokeWidth: selected ? 2 : 1.5,
      vectorEffect: 'non-scaling-stroke',
      strokeLinejoin: 'round',
      ...(known ? {} : { strokeDasharray: '4 3' }),
    },
    {
      kind: 'polyline',
      points: [toPlan(back, -half), toPlan(tip, 0), toPlan(back, half)],
      stroke,
      strokeWidth: 1.5,
      vectorEffect: 'non-scaling-stroke',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      fill: 'none',
      pointerEvents: 'none',
    },
    {
      kind: 'circle',
      cx: px,
      cy: pz,
      r: Math.max(0.02, length * 0.06),
      fill: stroke,
      pointerEvents: 'none',
    },
  ]

  if (view?.selected) {
    children.push({ kind: 'move-handle', point: [px, pz] })
    const corner = toPlan(max[0] + ROTATE_ARROW_OFFSET, max[2] + ROTATE_ARROW_OFFSET)
    children.push({
      kind: 'rotate-arrow',
      point: corner,
      angle: Math.atan2(corner[1] - pz, corner[0] - px),
      affordance: 'robot-rotate',
      pivot: [px, pz],
    })
  }

  return { kind: 'group', children }
}
