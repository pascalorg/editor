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
import {
  type ComponentType,
  memo,
  Suspense,
  useCallback,
  useMemo,
  useSyncExternalStore,
} from 'react'
import { useRevealPending } from '../../systems/construction-reveal/construction-reveal'
import { canCompileNode, rendersCompiled } from '../viewer/compiler-bridge'
import { useViewerEngine } from '../viewer/viewer-island'
import { EmptyCompiledNode, NodeChildren } from './node-children'
import { ParametricNodeRenderer } from './parametric-node-renderer'

type Source = Extract<RendererSource<AnyNode>, { kind: 'parametric' }>
type Renderer = ComponentType<{ node: AnyNode }>
const resolvedCache = new WeakMap<Source, Renderer>()
const loading = new WeakMap<Source, Promise<void>>()
const emptySnapshot = () => null
const subscribeNone = () => () => {}

function preload(source: Source) {
  let request = loading.get(source)
  if (!request) {
    request = (async () => {
      try {
        resolvedCache.set(source, (await source.module()).default)
      } catch (error) {
        // Only a mounted consumer should report a failed plugin to its error boundary.
        resolvedCache.set(source, () => {
          throw error
        })
      }
    })()
    loading.set(source, request)
  }
  return request
}

export function preloadRegistryRenderers() {
  const scan = () => {
    for (const [, { renderer }] of nodeRegistry.entries())
      if (renderer?.kind === 'parametric') void preload(renderer as Source)
  }
  scan()
  return onRegistryChange(scan)
}

// A server importing the viewer must not execute browser-only plugin modules.
if (typeof window !== 'undefined') preloadRegistryRenderers()

// Only a renderer requested before its import completes needs a subscription.
const pendingViews = new WeakMap<Source, Renderer>()

export function getRegistryRenderer(source: RendererSource<AnyNode>): Renderer | null {
  if (source.kind !== 'parametric') return null
  const cached = resolvedCache.get(source) ?? pendingViews.get(source)
  if (cached) return cached
  const read = () => resolvedCache.get(source) ?? null
  const subscribe = (notify: () => void) => {
    let mounted = true
    void preload(source).then(() => {
      if (mounted) notify()
    })
    return () => {
      mounted = false
    }
  }
  function PendingRenderer({ node }: { node: AnyNode }) {
    const Renderer = useSyncExternalStore(subscribe, read, emptySnapshot)
    return Renderer ? <Renderer node={node} /> : null
  }
  pendingViews.set(source, PendingRenderer)
  return PendingRenderer
}

export const NodeRenderer = memo(function NodeRenderer({ nodeId }: { nodeId: AnyNode['id'] }) {
  const engine = useViewerEngine()
  const node = useShownNode(nodeId)
  const installedPlugins = useScene((state) => state.installedPlugins)
  // Plugins register after the first mount (async discovery). Subscribe to this
  // node's own kind only: a registration re-renders the nodes of that kind and
  // leaves every other mounted node alone.
  const readDefinition = useCallback(() => (node ? nodeRegistry.forNode(node) : undefined), [node])
  const def = useSyncExternalStore(onRegistryChange, readDefinition, readDefinition)
  // A page publication changes ownership for only a subset of the scene.
  // Read this node's dispatch decision so other pages don't rerender its subtree.
  const readOwnership = useCallback(() => {
    if (!engine || !node) return null
    if (rendersCompiled(node, engine)) return 'compiled'
    return engine.compiler.emptyNodes.has(node.id) && canCompileNode(node, engine) ? 'empty' : null
  }, [engine, node])
  const ownership = useSyncExternalStore(
    engine?.compiler.subscribeOwnership ?? subscribeNone,
    readOwnership,
    emptySnapshot,
  )
  // Keep the component type stable for nodes that mounted before their import resolved.
  const source = def?.renderer as RendererSource<AnyNode> | undefined
  const Renderer = useMemo(() => (source ? getRegistryRenderer(source) : null), [source])
  // A node an agent just built mounts on its construction-reveal turn.
  const revealPending = useRevealPending(nodeId)
  if (!node || node.type === 'element-type' || revealPending) return null
  if (!isNodeKindEnabled(node.type, installedPlugins)) return null
  if (!def) return null
  if (ownership === 'compiled')
    return 'children' in node && node.children?.length ? <NodeChildren ids={[node.id]} /> : null
  if (ownership === 'empty') return <EmptyCompiledNode node={node} />
  // A boundary per node: a renderer that suspends on its own model hides only itself.
  if (source)
    return Renderer ? (
      <Suspense fallback={null}>
        <Renderer node={node} />
      </Suspense>
    ) : null
  if (def.geometry) {
    return <ParametricNodeRenderer node={node} />
  }
  return null
})
