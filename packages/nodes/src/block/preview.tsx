'use client'

import type { BlockNode } from '@pascal-app/core'
import { EDITOR_LAYER } from '@pascal-app/editor'
import { prepareTranslucentPreview, usePreviewObject3D, useViewer } from '@pascal-app/viewer'
import { buildBlockGeometry } from './geometry'

export default function BlockPreview({ node, valid = true }: { node: BlockNode; valid?: boolean }) {
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneTheme = useViewer((state) => state.sceneTheme)
  const preview = usePreviewObject3D(() => {
    const next = buildBlockGeometry(node, undefined, shading, textures, colorPreset, sceneTheme)
    prepareTranslucentPreview(next, {
      opacity: 0.52,
      depthWrite: false,
      layer: EDITOR_LAYER,
      tintColor: valid ? undefined : '#ef4444',
    })
    return next
  }, [colorPreset, node, sceneTheme, shading, textures, valid])

  return preview ? <primitive object={preview} /> : null
}
