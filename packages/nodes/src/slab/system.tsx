'use client'
import { isDeckSlab, isNativeSlab, queryNodes, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import { createSlabDependencyTracker } from './dependency-tracker'

const SlabSystems = () => {
  useEffect(() => {
    const changedSlabs = createSlabDependencyTracker(useScene.document.retainedView().nodes)
    return useScene.subscribeChanges((state, _previous, ids) => {
      for (const id of changedSlabs(state.nodes, ids)) state.markDirty(id)
    })
  }, [])

  // "Framing only" hides the shell, a deck's boards and frame with it, and draws the frame on its
  // own: a deck rebuilds when it flips, so no batched copy of it stays drawn over the frame.
  useEffect(
    () =>
      useViewer.subscribe((state, previous) => {
        if (state.framingOnly === previous.framingOnly) return
        const scene = useScene.getState()
        const nodes = useScene.document.retainedView().nodes
        for (const node of queryNodes(nodes, { type: 'slab' }).filter(isNativeSlab))
          if (isDeckSlab(node, (id) => nodes[id])) scene.markDirty(node.id)
      }),
    [],
  )

  return null
}

export default SlabSystems
