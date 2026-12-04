'use client'

import { type AnyNodeId, getEffectiveNode, useRegistryVersion, useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { type ReactNode, useRef, useSyncExternalStore } from 'react'
import type { Group } from 'three'
import { applyElementGroupTransform } from '../../lib/element-group-transform'
import { ownsCompiledNode } from '../viewer/compiler-bridge'
import { useViewerEngine } from '../viewer/viewer-island'
import { NodeRenderer } from './node-renderer'

const subscribeNone = () => () => {}
const zero = () => 0

/** Only mixed subtrees need a frame: their legacy children still inherit the compiled parent's pose. */
export function CompiledChildFrame({
  nodeId,
  children,
}: {
  nodeId: AnyNodeId
  children: ReactNode
}) {
  const group = useRef<Group>(null)
  useFrame(() => {
    if (group.current) {
      applyElementGroupTransform(group.current, nodeId)
      const node = useScene.document.get(nodeId)
      group.current.visible = !node || getEffectiveNode(node).visible !== false
    }
  })
  return (
    <group ref={group} visible={useScene.document.get(nodeId)?.visible !== false}>
      {children}
    </group>
  )
}

/** Filter compiler-owned nodes before creating React elements, including large flat tables. */
export function NodeChildren({ ids }: { ids: readonly string[] }) {
  const engine = useViewerEngine()
  useRegistryVersion()
  useSyncExternalStore(
    engine?.compiler.subscribeOwnership ?? subscribeNone,
    engine?.compiler.readOwnership ?? zero,
    zero,
  )
  const visit = (id: string): ReactNode => {
    const node = useScene.document.get(id as AnyNodeId)
    if (engine && node && ownsCompiledNode(node, engine)) {
      const children = 'children' in node ? (node.children ?? []).map(visit).filter(Boolean) : []
      return children.length ? (
        <CompiledChildFrame key={id} nodeId={node.id}>
          {children}
        </CompiledChildFrame>
      ) : null
    }
    return <NodeRenderer key={id} nodeId={id as AnyNodeId} />
  }
  return ids.map(visit)
}
