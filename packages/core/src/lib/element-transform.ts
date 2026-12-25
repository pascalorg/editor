import { resolveElementHost } from '../registry/element-host'

export { elementContracts, resolveElementHost } from '../registry/element-host'

import type { DocumentReader } from '../document/types'
import { nodeParentFrame } from '../procedural-items/world-pose'
import { ELEMENT_BASE_KINDS, isNativeConstruction } from '../schema/element-base-kinds'
import { isElementIn } from '../schema/element-classes'
import type {
  ElementAddress,
  ElementContracts,
  ElementLike,
  Pose6,
  Vec3,
} from '../schema/nodes/element'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { getLevelElevations } from '../services/storey'

type Reader = Pick<DocumentReader, 'get' | 'query'> & {
  view?: () => { nodes: Record<AnyNodeId, AnyNode> }
}
type SurfaceFrame = NonNullable<ElementContracts['hostsOpening']>[number]['frame']

/** Column-major rigid transform, compatible with the plain geometry matrix convention. */
function poseMatrix(position: readonly number[], rotation: readonly number[]): Float64Array {
  const [x = 0, y = 0, z = 0] = rotation
  const a = Math.cos(x),
    b = Math.sin(x),
    c = Math.cos(y),
    d = Math.sin(y),
    e = Math.cos(z),
    f = Math.sin(z)
  return new Float64Array([
    c * e,
    a * f + b * e * d,
    b * f - a * e * d,
    0,
    -c * f,
    a * e - b * f * d,
    b * e + a * f * d,
    0,
    d,
    -b * c,
    a * c,
    0,
    position[0]!,
    position[1]!,
    position[2]!,
    1,
  ])
}
function compose(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(16)
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++)
      for (let k = 0; k < 4; k++) out[col * 4 + row]! += a[k * 4 + row]! * b[col * 4 + k]!
  return out
}
const identity = () => poseMatrix([0, 0, 0], [0, 0, 0])
const fromPose = (pose: Pose6) => poseMatrix(pose.slice(0, 3), pose.slice(3))

export function validateElementSurfaceFrame(frame: SurfaceFrame): void {
  const { origin, uAxis: u, normal: n } = frame
  if (
    ![...origin, ...u, ...n].every(Number.isFinite) ||
    Math.abs(Math.hypot(...u) - 1) > 1e-6 ||
    Math.abs(Math.hypot(...n) - 1) > 1e-6 ||
    Math.abs(u[0] * n[0] + u[1] * n[1] + u[2] * n[2]) > 1e-6
  )
    throw new Error('Element surface frame must be orthonormal')
}
export function validateElementSurfaceChart(surface: {
  surfaceId: string
  frame: SurfaceFrame
}): void {
  validateElementSurfaceFrame(surface.frame)
  const { uAxis: u, normal: n } = surface.frame
  if (
    (surface.surfaceId === 'top' || surface.surfaceId === 'underside') &&
    Math.abs(n[1]) > 1 - 1e-8 &&
    (u[0] !== 1 || u[1] !== 0 || u[2] !== 0)
  )
    throw new Error('Horizontal top/underside surface uAxis must be [1, 0, 0]')
}
function surfaceMatrix(frame: SurfaceFrame): Float64Array {
  validateElementSurfaceFrame(frame)
  const { origin: o, uAxis: u, normal: n } = frame
  const v: Vec3 = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]]
  return new Float64Array([...u, 0, ...v, 0, ...n, 0, ...o, 1])
}

/**
 * World transform of a physical element, placement or composite part. Row.pose is already
 * authoritative (the generator has applied poseDelta); only a part delta is composed here.
 * Hosted positions are [u, v, offset] and rotations are XYZ radians in that surface chart.
 * Missing/suppressed addresses and cyclic legacy ancestry fail explicitly. No scale is applied.
 */
export function createElementTransformResolver(reader: Reader, kinds = ELEMENT_BASE_KINDS) {
  const isElementNode = (node: AnyNode | undefined): node is ElementLike => isElementIn(node, kinds)
  let snapshot: Record<string, AnyNode> | undefined
  const nodes = () =>
    (snapshot ??=
      reader.view?.().nodes ?? Object.fromEntries(reader.query({}).map((node) => [node.id, node])))
  const rows = new Map<
    ElementLike,
    Map<string, NonNullable<ElementLike['placements']>['rows'][number]>
  >()
  const placement = (node: ElementLike, id: string) => {
    let index = rows.get(node)
    if (!index) {
      index = new Map(node.placements?.rows.map((row) => [row.placementId, row]))
      rows.set(node, index)
    }
    const row = index.get(id)
    if (!row || row.suppressed) throw new Error(`Missing element placement: ${id}`)
    return row
  }
  const placementFrame = (node: ElementLike, id: string) => fromPose(placement(node, id).pose)
  const frames = new Map<AnyNodeId, Float64Array>()
  const visiting = new Set<AnyNodeId>()
  const nodeFrame = (id: AnyNodeId): Float64Array => {
    const cached = frames.get(id)
    if (cached) return cached
    const frame = computeNodeFrame(id)
    frames.set(id, frame)
    return frame
  }
  const computeNodeFrame = (id: AnyNodeId): Float64Array => {
    if (visiting.has(id)) throw new Error(`Element transform cycle: ${id}`)
    const node = reader.get(id)
    if (!node) throw new Error(`Missing transform node: ${id}`)
    if (node.type === 'element-type') throw new Error('Element types have no physical transform')
    visiting.add(id)
    try {
      const parentNode = node.parentId ? reader.get(node.parentId) : undefined
      const generalHost = isElementNode(parentNode) && !isNativeConstruction(parentNode)
      if (
        (isNativeConstruction(node) && !generalHost) ||
        (!isElementNode(node) && node.type === 'wall')
      ) {
        const local = nodeParentFrame(node, {
          parent: parentNode ?? null,
          nodes: nodes(),
          builtinOnly: true,
        })
        const parent = node.parentId ? nodeFrame(node.parentId) : identity()
        if (!local) return parent
        return compose(
          parent,
          new Float64Array([
            ...local.axes[0],
            0,
            ...local.axes[1],
            0,
            ...local.axes[2],
            0,
            ...local.position,
            1,
          ]),
        )
      }
      if (isElementNode(node) && node.hostedBy) {
        const ref = node.hostedBy
        const surface = resolveElementHost(reader.get.bind(reader), ref, kinds)
        const host = surface.host
        let frame = nodeFrame(host.id)
        if (ref.hostPlacementId !== undefined && isElementNode(host))
          frame = compose(frame, placementFrame(host, ref.hostPlacementId))
        validateElementSurfaceChart(surface)
        return compose(
          compose(frame, surfaceMatrix(surface.frame)),
          poseMatrix(node.position, node.rotation),
        )
      }
      const parent = node.parentId ? nodeFrame(node.parentId as AnyNodeId) : identity()
      let position: readonly number[] =
        'position' in node && Array.isArray(node.position) ? node.position : [0, 0, 0]
      if (node.type === 'level') {
        position = [0, getLevelElevations(nodes()).get(node.id)?.baseY ?? 0, 0]
      }
      const rotation = 'rotation' in node ? node.rotation : undefined
      return compose(
        parent,
        poseMatrix(
          position,
          typeof rotation === 'number' ? [0, rotation, 0] : (rotation ?? [0, 0, 0]),
        ),
      )
    } finally {
      visiting.delete(id)
    }
  }
  const resolve = (address: ElementAddress): Float64Array => {
    const node = reader.get(address.nodeId)
    if (!isElementNode(node)) throw new Error(`Missing element: ${address.nodeId}`)
    let frame = nodeFrame(node.id)
    const row = address.placementId !== undefined ? placement(node, address.placementId) : undefined
    if (row) frame = compose(frame, fromPose(row.pose))
    if (address.partId !== undefined) {
      const type = node.typeId ? reader.get(node.typeId) : undefined
      const part =
        type?.type === 'element-type'
          ? type.parts?.find((p) => p.partId === address.partId)
          : undefined
      if (!part || row?.detachedParts?.includes(address.partId))
        throw new Error(`Missing element part: ${address.partId}`)
      frame = compose(frame, poseMatrix(part.localPosition, part.localRotation))
      const delta = row?.partOverrides?.[address.partId]?.poseDelta
      if (delta) frame = compose(frame, fromPose(delta))
    }
    return frame
  }
  const relativeToParent = (id: AnyNodeId): Float64Array => {
    const node = reader.get(id)
    if (!isElementNode(node)) throw new Error(`Missing element: ${id}`)
    const world = nodeFrame(id)
    if (!node.parentId) return world
    // Pascal parents own their full frame, including level elevation. Presentation offsets
    // (explode/lerp) never enter this calculation; they remain on the level group.
    const parent = nodeFrame(node.parentId as AnyNodeId)
    const inverse = identity()
    for (let col = 0; col < 3; col++)
      for (let row = 0; row < 3; row++) inverse[col * 4 + row] = parent[row * 4 + col]!
    for (let row = 0; row < 3; row++)
      inverse[12 + row] = -(
        inverse[row]! * parent[12]! +
        inverse[4 + row]! * parent[13]! +
        inverse[8 + row]! * parent[14]!
      )
    return compose(inverse, world)
  }
  return { resolve, relativeToParent }
}

export function resolveElementTransform(
  reader: Reader,
  address: ElementAddress,
  kinds = ELEMENT_BASE_KINDS,
): Float64Array {
  return createElementTransformResolver(reader, kinds).resolve(address)
}
