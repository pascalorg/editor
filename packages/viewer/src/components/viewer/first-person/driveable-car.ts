import {
  type AnyNode,
  getScaledDimensions,
  type ItemNode,
  type SpawnNode,
  useNodesOfKind,
} from '@pascal-app/core'

export const PREFERRED_CAR = 'item_bmh0m9i364bfktmy'
const CAR = /\b(roadster|tesla|r8|cobra|camaro|car)\b/i
const NOT_A_CAR = /\b(pad|rack|lift|canopy|cart|charger|connector|cover|port|park|powerwall)\b/i

/** By its size and its name: a scene has no kind of its own for what can be driven. */
export function isDriveable(node: AnyNode | undefined): node is ItemNode {
  if (node?.type !== 'item' || node.visible === false) return false
  if (node.id === PREFERRED_CAR) return true
  // The lights ask this of every scene, and one incomplete item must not cost it its lights.
  if (!node.asset?.dimensions) return false
  const [width, height, depth] = getScaledDimensions(node)
  const [long, wide] = [Math.max(width, depth), Math.min(width, depth)]
  const sized = long > 3 && long < 6.5 && wide > 1.3 && wide < 2.8 && height < 2.5
  const name = `${node.name ?? ''} ${node.asset.name}`
  return sized && CAR.test(name) && !NOT_A_CAR.test(name)
}

const CAR_ARRIVAL = /car[\s_-]*arrival|drive[\s_-]*spawn|voiture|driving[\s_-]*arrival/i

/**
 * A spawn for the car rather than for the visitor on foot: the arrival starts there, heading its
 * way. Its `metadata.waypoints` draw the path from it to the parked car.
 */
export function isArrivalSpawn(node: AnyNode | undefined): node is SpawnNode {
  if (node?.type !== 'spawn' || node.visible === false) return false
  return node.metadata?.kind === 'car-arrival' || CAR_ARRIVAL.test(node.name ?? '')
}

export const carNameOf = (node: ItemNode) => (node.name || node.asset.name).split(' — ')[0]!

/** Whether the scene has a car, for the controls that offer to drive it. */
export const useHasDriveableCar = () => useNodesOfKind('item').some(isDriveable)
