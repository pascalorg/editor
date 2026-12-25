'use client'

import { useScene } from '@pascal-app/core'
import { useEffect } from 'react'

const structural = new Set([
  'wall',
  'ceiling',
  'slab',
  'level',
  'building',
  'site',
  'door',
  'window',
])

function useHangerDependencies(kind: 'duct-segment' | 'pipe-segment') {
  useEffect(() => {
    const document = useScene.document
    let previous = document.retainedView().nodes
    return document.subscribe(({ changedIds }) => {
      const before = previous
      previous = document.retainedView().nodes
      if (!document.hasKind(kind)) return
      for (const id of changedIds) {
        const a = before[id]
        const b = previous[id]
        if (a === b || !(structural.has(a?.type ?? '') || structural.has(b?.type ?? ''))) continue
        for (const node of document.byKind(kind)) {
          if (node.type === kind && 'autoHangers' in node && node.autoHangers)
            useScene.getState().markDirty(node.id)
        }
        break
      }
    })
  }, [kind])
}

export function DuctHangerSystem() {
  useHangerDependencies('duct-segment')
  return null
}
export function PipeHangerSystem() {
  useHangerDependencies('pipe-segment')
  return null
}
