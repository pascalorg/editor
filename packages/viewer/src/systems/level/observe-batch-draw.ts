import type { Mesh } from 'three'
import { batchExperimentEnabled } from '../../lib/batch-upload-state'

/** One existing check per packed page. Removing its owner also revokes the
 * admission exception for geometry larger than the normal vertex limit. */
export function observeBatchDraw(
  mesh: Mesh,
  checks: (() => boolean)[],
  parts: string[],
  resourceId: (resource: object) => number,
) {
  const { nodeBatch, batchVersion, visibleSlices } = mesh.userData
  const instances = 'instanceCount' in mesh ? mesh.instanceCount : undefined
  const guarded = batchExperimentEnabled()
  const { onBeforeShadow, onAfterShadow } = mesh
  if (guarded) parts.push(`nodeBatch:${resourceId(onBeforeShadow)}:${resourceId(onAfterShadow)}`)
  // A recheck must change the fingerprint even when the draw callback
  // has already restored its initial state since the last snapshot.
  checks.push(
    () =>
      mesh.userData.batchVersion !== batchVersion ||
      mesh.userData.visibleSlices !== visibleSlices ||
      ('instanceCount' in mesh ? mesh.instanceCount : undefined) !== instances ||
      (guarded &&
        (mesh.userData.nodeBatch !== nodeBatch ||
          mesh.onBeforeShadow !== onBeforeShadow ||
          mesh.onAfterShadow !== onAfterShadow)),
  )
}
