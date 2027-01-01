import type { BatchedMesh, Object3D } from 'three'
import { geometryUploads } from '../../engine/geometry-uploads'

/**
 * Adds the pools of a linked group to its building, and queues the buffers of the new ones. A pool
 * that three does not project yet (out of the frustum, or furniture that is hidden) is otherwise
 * copied whole in the frame that first shows it. One in the frustum now gains nothing: r187 copies
 * the geometry of a draw before it finds that no instance is visible.
 */
export function mountTemplateBatches(parent: Object3D, batches: readonly BatchedMesh[]): void {
  const uploads = geometryUploads(parent)
  for (const batch of batches) {
    if (batch.parent !== parent) {
      parent.add(batch)
      uploads?.offer(batch)
    }
    batch.updateWorldMatrix(false, false)
  }
}
