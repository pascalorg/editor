'use client'

import { prepareTranslucentPreview, usePreviewObject3D, useViewer } from '@pascal-app/viewer'
import { buildShelfGeometry } from './geometry'
import type { ShelfNode } from './schema'

/**
 * Translucent preview of a shelf — used by the placement tool's cursor
 * and the registry mover. Defers to `buildShelfGeometry` so the preview
 * shape stays in lockstep with whatever the actual shelf will render,
 * then clones each mesh's material for a translucent ghost and releases
 * shared geometry leases cleanly on cleanup.
 */
const ShelfPreview = ({ node }: { node: ShelfNode }) => {
  const shading = useViewer((s) => s.shading)
  const built = usePreviewObject3D(() => {
    const group = buildShelfGeometry(node, undefined, shading)
    prepareTranslucentPreview(group, { opacity: 0.5, depthWrite: false })
    return group
  }, [node, shading])

  return built ? <primitive object={built} /> : null
}

export default ShelfPreview
