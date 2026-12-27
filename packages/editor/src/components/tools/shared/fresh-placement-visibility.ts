'use client'

import { type AnyNode, sceneRegistry, useScene } from '@pascal-app/core'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isFreshPlacementMetadata } from '../../../lib/placement-metadata'
import useEditor from '../../../store/use-editor'

type FreshPlacementNode = Pick<AnyNode, 'id' | 'metadata'>

type FreshPlacementVisibilityArgs = {
  node: FreshPlacementNode
  enabled?: boolean
}

export function useFreshPlacementVisibility({
  node,
  enabled = true,
}: FreshPlacementVisibilityArgs) {
  const isFreshPlacement = enabled && isFreshPlacementMetadata(node.metadata)
  const useAbsoluteCursorPlacement = isFreshPlacement && !useEditor.getState().placementDragMode
  const shouldStartHidden = useAbsoluteCursorPlacement

  const [visibility, setVisibility] = useState(() => ({
    nodeId: node.id,
    visible: !shouldStartHidden,
  }))
  const visibilityRef = useRef(visibility)
  const previewVisible = visibility.nodeId === node.id ? visibility.visible : !shouldStartHidden

  const setPreviewVisibleForNode = useCallback(
    (visible: boolean) => {
      const current = visibilityRef.current
      if (current.nodeId === node.id && current.visible === visible) return
      const next = { nodeId: node.id, visible }
      visibilityRef.current = next
      setVisibility(next)
    },
    [node.id],
  )

  useEffect(
    () => () => {
      if (isFreshPlacement) useScene.document.transient.clear(`fresh-visibility:${node.id}`)
    },
    [isFreshPlacement, node.id],
  )

  const revealFreshPlacement = useCallback(() => {
    if (!isFreshPlacement) return
    setPreviewVisibleForNode(true)

    const object = sceneRegistry.nodes.get(node.id)
    if (object) object.visible = true
    useScene.document.transient.publish(
      `fresh-visibility:${node.id}`,
      { overrides: { [node.id]: { visible: true } } },
      { transfer: true },
    )
  }, [isFreshPlacement, node.id, setPreviewVisibleForNode])

  return {
    isFreshPlacement,
    previewVisible,
    revealFreshPlacement,
    useAbsoluteCursorPlacement,
  }
}
