import { type AnyNode, getScaledDimensions } from '@pascal-app/core'
import type { Vehicle } from '@pascal-app/viewer'
import type { ItemNode } from './schema'

const CAR = /\b(roadster|tesla|r8|cobra|camaro|car)\b/i
const NOT_A_CAR = /\b(pad|rack|lift|canopy|cart|charger|connector|cover|port|park|powerwall)\b/i

/** By its size and its name: a scene has no kind of its own for what can be driven. */
export function itemVehicle(node: AnyNode): Vehicle | null {
  const item = node as ItemNode
  // The lights ask this of every scene, and one incomplete item must not cost it its lights.
  if (!item.asset?.dimensions) return null
  const [width, height, depth] = getScaledDimensions(item)
  const [long, wide] = [Math.max(width, depth), Math.min(width, depth)]
  if (long <= 3 || long >= 6.5 || wide <= 1.3 || wide >= 2.8 || height >= 2.5) return null
  const name = `${item.name ?? ''} ${item.asset.name}`
  if (!CAR.test(name) || NOT_A_CAR.test(name)) return null
  return {
    name: (item.name || item.asset.name).split(' — ')[0]!,
    position: item.position,
    rotation: item.rotation,
    filed: item.asset.category === 'vehicles',
  }
}
