import { expect, test } from 'bun:test'
import { type AnyNodeId, sceneRegistry } from '@pascal-app/core'
import { Group } from 'three'
import { forEachDirtyMount } from './dirty-mounts'

test('only mounted work is visited while the compiler drains, including ownership transfers', () => {
  let probes = 0
  class Backlog extends Set<AnyNodeId> {
    override has(id: AnyNodeId) {
      probes++
      return super.has(id)
    }
    override *[Symbol.iterator]() {
      for (const id of super.values()) {
        probes++
        yield id
      }
    }
  }
  const dirty = new Backlog(Array.from({ length: 17880 }, (_, i) => `item_backlog${i}` as const))
  const id = 'item_backlog0'
  const mounted = new Group()
  const compiled = new Group()
  compiled.userData.compilerStandIn = true
  const seen: Group[] = []
  try {
    for (const object of [compiled, mounted, compiled]) {
      sceneRegistry.nodes.set(id, object)
      forEachDirtyMount(dirty, (_, mesh) => seen.push(mesh as Group))
    }
    expect(seen).toEqual([mounted])
    expect(probes).toBeLessThanOrEqual(3 * sceneRegistry.mounted.size + 1)
    expect(dirty.size).toBe(17880)
  } finally {
    sceneRegistry.nodes.delete(id)
  }
})
