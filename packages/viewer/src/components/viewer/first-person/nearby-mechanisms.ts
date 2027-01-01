import { sceneRegistry } from '@pascal-app/core'
import { Vector3 } from 'three'

const kinds = ['door', 'window', 'elevator'] as const
export type NearbyKind = (typeof kinds)[number]

const noIds = (): Record<NearbyKind, Set<string>> => ({
  door: new Set(),
  window: new Set(),
  elevator: new Set(),
})

/** The doors, windows and elevators around the walker: the ones with colliders of their own. */
export function createNearbyMechanisms() {
  let spare = noIds()
  const position = new Vector3(Infinity, Infinity, Infinity)
  const nearby = {
    ids: noIds(),
    /** Of the registry, and where the walker stood, when they were last looked up. */
    revision: -1,
    position,
    isStale: (at: Vector3) =>
      nearby.revision !== sceneRegistry.revision || position.distanceToSquared(at) >= 1,
    /** Whether any came or went. */
    refresh(at: Vector3) {
      const next = spare
      for (const kind of kinds) {
        next[kind].clear()
        for (const id of sceneRegistry.byType[kind] ?? []) {
          const root = sceneRegistry.nodes.get(id)
          if (!root) continue
          root.updateWorldMatrix(true, false)
          const e = root.matrixWorld.elements
          const dx = at.x - e[12]!,
            dz = at.z - e[14]!
          // A shaft spans multiple storeys; its registered origin is at one landing.
          if (dx * dx + dz * dz <= 15 ** 2 && (kind === 'elevator' || Math.abs(at.y - e[13]!) <= 4))
            next[kind].add(id)
        }
      }
      let changed = false
      for (const kind of kinds) {
        if (next[kind].size !== nearby.ids[kind].size) changed = true
        if (changed) break
        for (const id of next[kind])
          if (!nearby.ids[kind].has(id)) {
            changed = true
            break
          }
      }
      spare = nearby.ids
      nearby.ids = next
      position.copy(at)
      nearby.revision = sceneRegistry.revision
      return changed
    },
  }
  return nearby
}

export type NearbyMechanisms = ReturnType<typeof createNearbyMechanisms>
