import { positionCopiedNode } from '../intent/copy'
import {
  evaluateSurface,
  roofSurfaceFeatureAt,
  type SurfaceGet,
  surfaceCoordinates,
  surfaceFeatures,
} from '../intent/surface-charts'
import {
  placementSurface,
  resolveNodeSurfacePose,
  surfacePlanContains,
} from '../intent/surface-placement'
import { dot, relativeSurfaceFrame, subtract } from '../intent/surfaces'
import { isDrain, roofBehavior } from '../node-behaviors/roof-relations'
import type { Vec3 } from '../procedural-items/recipe'
import { composeFrames, type Frame, frame } from '../procedural-items/spatial'
import { nodeLevelFrame } from '../procedural-items/world-pose'
import { isKindKnown } from '../registry/registry'
import { editRecord } from '../runtime/record-edits'
import { isNativeWall } from '../schema/element-base-kinds'
import type { SurfaceBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'
import { mirroredBodyAxis } from './plan-node-rotation'

type Nodes = Readonly<Record<string, AnyNode>>
type Bound = AnyNode & { surfaceBinding?: SurfaceBinding; surfaceRotation?: number }

/** Where a set of copies is taken, in the coordinates of the level they are on. */
export type PlanCarry = {
  point(at: Vec3): Vec3
  direction(along: Vec3): Vec3
  mirrored: boolean
}

const bindingOf = (node: AnyNode) => (node as Bound).surfaceBinding
const isLine = (feature: string) => /^(ridge|eave|edge):/.test(feature)
const family = (feature: string) => (feature.includes(':') ? feature.split(':')[0] : '')

/**
 * What the copies rest on, read as they stand before they are taken elsewhere. The function it
 * gives puts each on the same spot of what it rests on afterwards: a mirrored wall shows its other
 * face there, a mirrored roof its other slope or eave. Undefined when none is bound to anything.
 */
export function readRests(
  copies: readonly AnyNode[],
  context: Nodes = {},
): ((carry: PlanCarry) => void) | undefined {
  const bound = copies.filter((node) => bindingOf(node))
  const planned = copies.filter((node) => 'planBinding' in node && node.planBinding)
  // A run before what drains it: a downspout is hosted where its gutter is.
  const drains = copies
    .filter(isDrain)
    .sort((a, b) => Number('outlets' in b) - Number('outlets' in a))
  if (!bound.length && !planned.length && !drains.length) return undefined

  const taken = new Set<string>(copies.map((node) => node.id))
  const record = (nodes: readonly AnyNode[]) => {
    const edited = editRecord(context as Record<string, AnyNode>)
    for (const node of nodes) edited[node.id] = node
    return edited
  }
  // The copies are changed in place, and surfaces are remembered by the node they were read from.
  const before = record(copies.map((node) => ({ ...node })))
  const rests = new Map<string, { surface: Frame; place: Vec3 }>()
  for (const node of bound) {
    const { target, feature, u, v } = bindingOf(node)!
    const host = before[target]
    if (!host || !isKindKnown(host)) continue
    try {
      const face = evaluateSurface(host, feature, u, v, (id) => before[id])
      const turn = frame([0, 0, 0], [0, (node as Bound).surfaceRotation ?? 0, 0])
      rests.set(node.id, {
        surface: composeFrames(nodeLevelFrame(host.id, before), composeFrames(face, turn)),
        place: nodeLevelFrame(node.id, before).position,
      })
    } catch {
      // A surface that cannot be read holds nothing: the copy stands where it is taken.
      rests.delete(node.id)
    }
  }

  return (carry) => {
    const after = record(copies)
    const get: SurfaceGet = (id) => after[id]
    const waiting = new Map<string, AnyNode>(bound.map((node) => [node.id, node]))
    const seat = (node: AnyNode) => {
      if (!waiting.delete(node.id)) return
      const binding = bindingOf(node)!
      for (const id of [binding.target, node.parentId])
        if (id && waiting.has(id)) seat(waiting.get(id)!)
      const host = after[binding.target]
      if (!host || !isKindKnown(host)) return
      const rest = rests.get(node.id)
      const moved = taken.has(host.id)
      if (rest && !moved && isNativeWall(host) && node.parentId === host.id) {
        // On a wall that stays, its place along the wall is already its own.
        positionCopiedNode(node, (node as { position: Vec3 }).position, get)
        return
      }
      if (rest && rebind(node, host, moved, rest.surface, carry, after)) return
      release(node, host, rest && carry.point(rest.place), after)
    }
    for (const node of bound) seat(node)
    for (const node of planned)
      if ('position' in node) positionCopiedNode(node, node.position as Vec3, get)
    for (const node of drains)
      Object.assign(node, roofBehavior(node)?.project(node, get(node.parentId ?? ''), get))
  }
}

function rebind(
  node: Bound,
  host: AnyNode,
  moved: boolean,
  surface: Frame,
  carry: PlanCarry,
  nodes: Nodes,
): boolean {
  const get: SurfaceGet = (id) => nodes[id]
  const binding = node.surfaceBinding!
  const body = mirroredBodyAxis(node)
  const over = (axis: 'x' | 'z', along: Vec3) =>
    (carry.mirrored && body === axis ? along.map((n) => -n) : along) as Vec3
  const [side, normal, forward] = surface.axes.map(carry.direction) as Frame['axes']
  try {
    const wanted = relativeSurfaceFrame(
      {
        position: carry.point(surface.position),
        axes: [over('x', side), normal, over('z', forward)],
      },
      nodeLevelFrame(host.id, nodes),
    )
    if (!moved && !surfacePlanContains(host, wanted.position, get)) return false
    const at = nearestFace(host, moved, binding.feature, wanted, get)
    const next: SurfaceBinding = { ...binding, feature: at.feature, u: at.u, v: at.v }
    if (carry.mirrored && next.wallYaw) next.wallYaw = -next.wallYaw
    let turn = node.surfaceRotation ?? 0
    if (binding.pose === 'normal' && !isLine(at.feature)) {
      const [across] = at.face.axes
      const read = Math.atan2(dot(across, wanted.axes[2]), dot(across, wanted.axes[0]))
      turn = Math.abs(read) < 1e-9 ? 0 : read
    }
    const pose = resolveNodeSurfacePose(node, next, node.parentId, nodes, turn)
    node.surfaceBinding = next
    if (turn || node.surfaceRotation !== undefined) node.surfaceRotation = turn
    Object.assign(node, {
      position: pose.position,
      ...('rotation' in node ? { rotation: pose.rotation } : {}),
      ...('surfaceNormal' in node && node.surfaceNormal && node.parentId === host.id
        ? { surfaceNormal: at.face.axes[1] }
        : {}),
    })
    return true
  } catch {
    return false
  }
}

/** The face of `host`, of the kind of `feature`, that lies and looks as `wanted` does. */
function nearestFace(
  host: AnyNode,
  moved: boolean,
  feature: string,
  wanted: Frame,
  get: SurfaceGet,
) {
  const read = (name: string) => {
    const { u, v } = surfaceCoordinates(host, name, wanted.position, get)
    const face = evaluateSurface(host, name, u, v, get)
    const gap =
      Math.hypot(...subtract(face.position, wanted.position)) +
      1 -
      dot(face.axes[1], wanted.axes[1])
    return { feature: name, u, v, face, gap }
  }
  // A roof that stays has the slope over that spot, whichever way the copy faced.
  const under = moved ? undefined : roofSurfaceFeatureAt(host, wanted.position)
  if (under && family(under) === family(feature)) return read(under)
  return surfaceFeatures(host, get)
    .filter((name) => name !== feature && family(name) === family(feature))
    .map(read)
    .reduce((best, face) => (face.gap < best.gap - 1e-6 ? face : best), read(feature))
}

/** Taken off what it rested on: it keeps the place it was carried to, on nothing. */
function release(node: Bound, host: AnyNode, place: Vec3 | undefined, nodes: Nodes) {
  const { offset } = node.surfaceBinding!
  delete node.surfaceBinding
  delete node.surfaceRotation
  if (!place) return
  const parent = nodes[node.parentId ?? '']
  const onLevel = !parent || parent.type === 'level'
  const [x, y, z] = onLevel
    ? place
    : relativeSurfaceFrame(frame(place), nodeLevelFrame(parent.id, nodes)).position
  Object.assign(node, { position: [x, placementSurface(host) === 'floor' ? offset : y, z] })
}
