'use client'

import {
  type StairNode,
  type StairSegmentNode,
  stairSegmentConstructionError,
  stairSegmentDetailError,
  useNode,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import { isNativeStair } from '@pascal-app/core/schema'
import { useNodeEvents, useViewer } from '@pascal-app/viewer'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { createPlaceholderGeometry } from '../shared/placeholder-geometry'
import { resolveStairSegmentMaterials } from '../stair/materials'

export const StairSegmentRenderer = ({ node }: { node: StairSegmentNode }) => {
  const ref = useRef<THREE.Mesh>(null!)

  useRegistry(node.id, 'stair-segment', ref)

  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id])

  const handlers = useNodeEvents(node, 'stair-segment')
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const parent = useNode(node.parentId) as StairNode | undefined
  const parentNode = isNativeStair(parent) ? parent : undefined

  const sceneMaterials = useScene((state) => state.materials)
  const material = useMemo(
    () =>
      resolveStairSegmentMaterials(
        node,
        parentNode,
        sceneMaterials,
        shading,
        textures,
        colorPreset,
      ),
    [node, parentNode, sceneMaterials, shading, textures, colorPreset],
  )

  // 2 groups map 1:1 to the stair segment's 2-material array (body + tread).
  const placeholderGeometry = useMemo(() => createPlaceholderGeometry(2), [])

  useEffect(() => {
    return () => {
      placeholderGeometry.dispose()
    }
  }, [placeholderGeometry])

  return (
    <mesh
      geometry={placeholderGeometry}
      material={material}
      position={node.position}
      ref={ref}
      rotation-y={node.rotation}
      visible={node.visible}
      userData={{
        slotIds: ['treads', 'body'],
        segmentIds: [node.id, node.id],
        pascalExportRefusal:
          stairSegmentDetailError(node) ?? stairSegmentConstructionError(node, parentNode),
      }}
      {...handlers}
    />
  )
}

export default StairSegmentRenderer
