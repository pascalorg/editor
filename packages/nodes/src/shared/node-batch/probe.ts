import { emitter, sceneRegistry } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import type { Mesh } from 'three'
import { batchRootIds, getBatchableNodeIds } from './candidates'
import { batchDrawCounts, type NodeBatchStore } from './store'

/** What scripted probes read through `__itemBatch`, in `?perf` sessions only. */
export function createBatchProbe({
  store,
  staleNodes,
  waveDebug,
  lastChangeAtMs,
  releaseAllNow,
}: {
  store: NodeBatchStore
  staleNodes: Set<string>
  waveDebug: object
  lastChangeAtMs: () => number
  releaseAllNow: () => void
}) {
  const census = () => {
    let batchMeshes = 0
    const heldNames: string[] = []
    for (const id of batchRootIds()) {
      sceneRegistry.nodes.get(id)?.traverse((child) => {
        if (child.name === 'item-batch') batchMeshes++
        else if ((child as Mesh).isMesh && !child.layers.isEnabled(0))
          heldNames.push(child.name || '?')
      })
    }
    return { batchMeshes, heldNames }
  }
  return {
    stats: () => store.stats(),
    staleCount: () => staleNodes.size,
    lastChangeAgoMs: () => performance.now() - lastChangeAtMs(),
    has: (nodeId: string) => store.has(nodeId),
    ids: () => [...store.nodeIds()],
    hovered: () => useViewer.getState().hoveredId ?? null,
    wave: () => ({ ...waveDebug }),
    releaseAllNow,
    staleAllNow: () => {
      for (const nodeId of getBatchableNodeIds()) staleNodes.add(nodeId)
    },
    batchRender: () => {
      const out: Array<{
        segments: number
        merged: number
        mergedDrawCount: number
        visibleChain: boolean
        instances: number
      }> = []
      for (const levelId of batchRootIds()) {
        const root = sceneRegistry.nodes.get(levelId)
        root?.traverse((child) => {
          if (child.name !== 'item-batch') return
          let chain = true
          let walker: typeof child | null = child
          let top: typeof child = child
          while (walker) {
            if (walker.visible === false) chain = false
            top = walker
            walker = walker.parent as typeof child | null
          }
          const b = child as unknown as {
            instanceCount?: number
          }
          out.push({
            ...batchDrawCounts(child),
            visibleChain: chain && (top as { isScene?: boolean }).isScene === true,
            instances: b.instanceCount ?? -1,
          })
        })
      }
      return out
    },
    // Emits the real capture event and reports what is still draw-hidden
    // afterwards — a nonzero heldSources here is exactly what the GLB
    // exporter would prune.
    simulateCapture: () => {
      try {
        emitter.emit('thumbnail:before-capture', undefined)
        const { batchMeshes, heldNames } = census()
        return { batchMeshes, held: heldNames.length, heldNames: heldNames.slice(0, 20) }
      } finally {
        emitter.emit('thumbnail:after-capture', undefined)
      }
    },
    sceneCensus: () => {
      const { batchMeshes, heldNames } = census()
      return { batchMeshes, heldSources: heldNames.length }
    },
  }
}
