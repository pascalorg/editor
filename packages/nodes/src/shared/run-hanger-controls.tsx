'use client'

import { type AnyNode, type AnyNodeId, useScene } from '@pascal-app/core'
import { EDITOR_LAYER } from '@pascal-app/editor'
import { disposeObject3DResources } from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import { Mesh, MeshBasicMaterial } from 'three'
import { buildRunHangers, type SupportedRun } from './run-hangers'

export function RunHangerPreview({ run, levelId }: { run: SupportedRun; levelId: AnyNodeId }) {
  const nodes = useScene.getState().nodes
  const geometry = useMemo(() => {
    const group = buildRunHangers(
      { ...run, parentId: levelId },
      {
        resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
        children: [],
        siblings: [],
        parent: nodes[levelId] ?? null,
        sceneNodes: nodes,
      },
    )
    const material = new MeshBasicMaterial({
      color: '#818cf8',
      transparent: true,
      opacity: 0.55,
      depthTest: false,
    })
    const disposed = new Set<object>()
    group.traverse((child) => {
      if (!(child instanceof Mesh)) return
      for (const previous of Array.isArray(child.material) ? child.material : [child.material]) {
        if (!disposed.has(previous)) {
          if (!previous.userData.__pascalCachedMaterial) previous.dispose()
          disposed.add(previous)
        }
      }
      child.material = material
      child.layers.set(EDITOR_LAYER)
    })
    if (!group.children.length) material.dispose()
    return group
  }, [run, levelId, nodes])
  useEffect(() => () => disposeObject3DResources(geometry), [geometry])
  return <primitive object={geometry} />
}
