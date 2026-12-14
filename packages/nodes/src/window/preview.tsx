'use client'

import { EDITOR_LAYER } from '@pascal-app/editor'
import { buildWindowPreviewMesh, disposeObject3DResources } from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import { applyGhost } from '../shared/ghost-materials'
import type { WindowNode } from './schema'

/**
 * Translucent preview of a window — used by the placement tool's floating ghost.
 *
 * Builds the window mesh via buildWindowPreviewMesh (so the preview shape stays in
 * lockstep with committed windows), then applies ghost treatment (translucent,
 * raycast-off, tinted red if invalid).
 *
 * The root mesh's layer is set to EDITOR_LAYER because the invisible hitbox
 * material on SCENE_LAYER would poison the WebGPU MRT pass (project gotcha).
 */
const WindowPreview = ({
  node,
  invalid,
  valid,
}: {
  node: WindowNode
  invalid?: boolean
  valid?: boolean
}) => {
  const mesh = useMemo(() => {
    const m = buildWindowPreviewMesh(node)
    // The mesh builder poses the opening in its wall; the family preview group already
    // supplies that whole frame, so the ghost itself stays at the node origin.
    m.position.set(0, 0, 0)
    m.rotation.set(0, 0, 0)
    m.layers.set(EDITOR_LAYER)
    return m
  }, [node])

  // Ghost treatment (clone + tint + raycast-off) re-applies if the tint flips;
  // its cleanup only disposes the clones it made.
  useEffect(() => applyGhost(mesh, { invalid, valid }), [mesh, invalid, valid])

  // Release leased plain geometry buffers and dispose unshared preview resources.
  useEffect(
    () => () => {
      disposeObject3DResources(mesh)
    },
    [mesh],
  )

  return <primitive object={mesh} />
}

export default WindowPreview
