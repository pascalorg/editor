import { roofSurfaceFeatureAt, surfaceFeatures } from '../intent/surface-charts'
import { elementBaseKind, hasNativeTrait, isNativeConstruction } from '../schema/element-base-kinds'
import type { RoofSegmentNode } from '../schema/nodes/roof-segment'
import { isRidgeVent } from '../schema/nodes/roof-vent'
import type { AnyNode } from '../schema/types'
import { roofLineCoordinates, roofSegmentLines } from './roof-segment-lines'

export function isRoofAccessory(node: AnyNode): node is Accessory {
  return Object.hasOwn(accessoryBehaviors, node.type) && isNativeConstruction(node)
}
export type Accessory = Extract<
  AnyNode,
  {
    type: 'roof-vent' | 'cupola' | 'chimney' | 'solar-panel' | 'skylight'
    shapeSource: { kind: 'native' }
  }
>
function ridgeAt(host: RoofSegmentNode, point: [number, number, number]) {
  let nearest: string | undefined
  let best = Infinity
  for (const line of roofSegmentLines(host)) {
    if (!line.feature.startsWith('ridge:')) continue
    const { dx, dz, u, length } = roofLineCoordinates(line, point)
    const along = Math.max(0, Math.min(u, length))
    const d = Math.hypot(
      point[0] - line.start[0] - dx * along,
      point[2] - line.start[1] - dz * along,
    )
    if (d < best) {
      nearest = line.feature
      best = d
    }
  }
  return nearest
}

export function roofAccessoryRelations(node: Accessory, host: AnyNode | undefined) {
  if (!hasNativeTrait(host, 'roofSurface')) return { hostedBy: undefined, roofSegmentId: undefined }
  const point = node.position ?? [0, 0, 0]
  const surfaceId =
    (node.surfaceBinding && surfaceFeatures(host).includes(node.surfaceBinding.feature)
      ? node.surfaceBinding.feature
      : undefined) ??
    (isRidgeVent(node) ? ridgeAt(host, point) : undefined) ??
    roofSurfaceFeatureAt(host, point) ??
    surfaceFeatures(host).find((f) => f.startsWith('slope:'))
  const cutMode =
    elementBaseKind(node.type)?.traits.includes('aperture') && host.roofSystem !== 'glazed'
      ? 'through'
      : 'none'
  return { roofSegmentId: host.id, hostedBy: { hostId: host.id, surfaceId, cutMode } }
}

const accessoryBehavior = {
  project: roofAccessoryRelations,
  validate(node: Accessory, get: (id: string) => AnyNode | undefined) {
    const parent = node.parentId ? get(node.parentId) : undefined
    const expected = roofAccessoryRelations(node, parent)
    if (
      node.hostedBy?.hostId !== expected.hostedBy?.hostId ||
      node.hostedBy?.cutMode !== expected.hostedBy?.cutMode
    )
      throw Error('Contradictory roof accessory host')
  },
}

export const accessoryBehaviors = {
  'roof-vent': accessoryBehavior,
  cupola: accessoryBehavior,
  chimney: accessoryBehavior,
  skylight: accessoryBehavior,
  'solar-panel': accessoryBehavior,
}
