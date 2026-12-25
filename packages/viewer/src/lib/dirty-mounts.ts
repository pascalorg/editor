import { type AnyNodeId, sceneRegistry } from '@pascal-app/core'
import type { Object3D } from 'three'

/** A compiler backlog can outnumber the entire mounted island by orders of magnitude. */
export function forEachDirtyMount(
  dirty: ReadonlySet<AnyNodeId>,
  visit: (id: AnyNodeId, mesh: Object3D) => void,
) {
  const { mounted } = sceneRegistry
  if (mounted.size < dirty.size) {
    for (const [id, mesh] of mounted) if (dirty.has(id as AnyNodeId)) visit(id as AnyNodeId, mesh)
  } else {
    for (const id of dirty) {
      const mesh = mounted.get(id)
      if (mesh) visit(id, mesh)
    }
  }
}
