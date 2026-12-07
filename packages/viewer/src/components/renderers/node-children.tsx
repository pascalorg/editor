'use client'

import {
  type AnyNode,
  type AnyNodeId,
  getEffectiveNode,
  useRegistry,
  useRegistryVersion,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { type ReactNode, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { Group } from 'three'
import { useNodeEvents } from '../../hooks/use-node-events'
import { applyElementGroupTransform } from '../../lib/element-group-transform'
import { rendersCompiled } from '../viewer/compiler-bridge'
import { useViewerEngine } from '../viewer/viewer-island'
import { NodeRenderer } from './node-renderer'

const subscribeNone = () => () => {}
const zero = () => 0

function useCompiledFrame(nodeId: AnyNodeId) {
  const group = useRef<Group>(null!)
  const update = () => {
    if (group.current) {
      applyElementGroupTransform(group.current, nodeId)
      const node = useScene.document.get(nodeId)
      group.current.visible = !node || getEffectiveNode(node).visible !== false
    }
  }
  useLayoutEffect(update)
  useFrame(update)
  return group
}

/** Only mixed subtrees need a frame: their legacy children still inherit the compiled parent's pose. */
export function CompiledChildFrame({
  nodeId,
  children,
}: {
  nodeId: AnyNodeId
  children: ReactNode
}) {
  const group = useCompiledFrame(nodeId)
  return <group ref={group}>{children}</group>
}

/** No stand-in exists for an empty build; React retains its semantic frame without scheduling geometry. */
export function EmptyCompiledNode({ node }: { node: AnyNode }) {
  const group = useCompiledFrame(node.id)
  useRegistry(node.id, node.type, group)
  const handlers = useNodeEvents(node, node.type)
  return (
    <group ref={group} {...handlers}>
      {'children' in node && node.children?.length ? <NodeChildren ids={node.children} /> : null}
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
    if (engine && node && rendersCompiled(node, engine)) {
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
