'use client'

import {
  type AnyNode,
  isNodeKindEnabled,
  nodeRegistry,
  onRegistryChange,
  type RendererSource,
  useScene,
  useShownNode,
} from '@pascal-app/core'
import { type ComponentType, lazy, memo, Suspense, useCallback, useSyncExternalStore } from 'react'
import { useRevealPending } from '../../systems/construction-reveal/construction-reveal'
import { canCompileNode, rendersCompiled } from '../viewer/compiler-bridge'
import { useViewerEngine } from '../viewer/viewer-island'
import { EmptyCompiledNode, NodeChildren } from './node-children'
import { ParametricNodeRenderer } from './parametric-node-renderer'

// Cache lazy components by their RendererSource so React.lazy isn't re-invoked
// on every render — that would create a new Suspense boundary each time.
const lazyCache = new WeakMap<RendererSource<AnyNode>, ComponentType<{ node: AnyNode }>>()

export function getRegistryRenderer(
  source: RendererSource<AnyNode>,
): ComponentType<{ node: AnyNode }> | null {
  const cached = lazyCache.get(source)
  if (cached) return cached
  // GLB / instanced-GLB sources lower onto built-in renderers landed in
  // Phase 5 — for now only parametric (lazy module) sources are honored.
  if (source.kind !== 'parametric') return null
  const Comp = lazy(source.module) as unknown as ComponentType<{ node: AnyNode }>
  lazyCache.set(source, Comp)
  return Comp
}

export const NodeRenderer = memo(function NodeRenderer({ nodeId }: { nodeId: AnyNode['id'] }) {
  const engine = useViewerEngine()
  const node = useShownNode(nodeId)
  // Who draws this node. Others change hands all through a load, and leave it alone.
  const readOwner = () => {
    if (!engine || !node) return 'react'
    if (rendersCompiled(node, engine)) return 'compiler'
    return engine.compiler.emptyNodes.has(node.id) && canCompileNode(node, engine)
      ? 'frame'
      : 'react'
  }
  const owner = useSyncExternalStore(
    engine?.compiler.subscribeOwnership ?? (() => () => {}),
    readOwner,
    readOwner,
  )
  const installedPlugins = useScene((state) => state.installedPlugins)
  // Plugins register after the first mount (async discovery). Subscribe to this
  // node's own kind only: a registration re-renders the nodes of that kind and
  // leaves every other mounted node alone.
  const readDefinition = useCallback(() => (node ? nodeRegistry.forNode(node) : undefined), [node])
  const def = useSyncExternalStore(onRegistryChange, readDefinition, readDefinition)
  // A node an agent just built mounts on its construction-reveal turn.
  const revealPending = useRevealPending(nodeId)
  if (!node || node.type === 'element-type' || revealPending) return null
  if (!isNodeKindEnabled(node.type, installedPlugins)) return null
  if (!def) return null
  if (owner === 'compiler')
    return 'children' in node && node.children?.length ? <NodeChildren ids={[node.id]} /> : null
  if (owner === 'frame') return <EmptyCompiledNode node={node} />
  // Two-checkbox dispatch (see wiki/architecture/node-definitions.md):
  //  1. Custom renderer — JSX-side composition for kinds that need GLB,
  //     drei, <Html>, instancing, shader materials.
  //  2. Else, if the kind ships `def.geometry`, the generic empty-group
  //     <ParametricNodeRenderer> is filled by <GeometrySystem> from the
  //     pure builder.
  if (def.renderer) {
    const Renderer = getRegistryRenderer(def.renderer as RendererSource<AnyNode>)
    if (!Renderer) return null
    return (
      <Suspense fallback={null}>
        <Renderer node={node} />
      </Suspense>
    )
  }
  if (def.geometry) {
    return <ParametricNodeRenderer node={node} />
  }
  return null
})
