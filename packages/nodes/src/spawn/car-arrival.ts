import type { AnyNode } from '@pascal-app/core'
import type { CarArrival } from '@pascal-app/viewer'
import type { SpawnNode } from './schema'

type Point = [number, number]

/**
 * The waypoints a spawn for a car carries in its metadata, as plan points. An entry is [x, z] or
 * [x, y, z]; the ground gives the height, and what is no point is left out.
 */
export function parseArrivalWaypoints(metadata: unknown): Point[] {
  const { waypoints, arrivalWaypoints } = (metadata ?? {}) as Record<string, unknown>
  const list = Array.isArray(waypoints) ? waypoints : arrivalWaypoints
  if (!Array.isArray(list)) return []
  return list.flatMap((entry): Point[] => {
    const sized = Array.isArray(entry) && (entry.length === 2 || entry.length === 3)
    return sized && entry.every(Number.isFinite) ? [[entry[0], entry.at(-1)]] : []
  })
}

const CAR_ARRIVAL = /car[\s_-]*arrival|drive[\s_-]*spawn|voiture|driving[\s_-]*arrival/i

/** A spawn for the car rather than for the visitor on foot, told by its `metadata` or its name. */
export function spawnCarArrival(node: AnyNode): CarArrival | null {
  const { metadata, name, position, rotation } = node as SpawnNode
  if (metadata?.kind !== 'car-arrival' && !CAR_ARRIVAL.test(name ?? '')) return null
  return { position, rotation, waypoints: parseArrivalWaypoints(metadata) }
}
