'use client'

import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  getDrawnNode,
  isElementNode,
  nodeRegistry,
  sceneRegistry,
  shownNode,
  useDrawnOverrides,
  useDrawnTransforms,
  useRegistry,
  useRegistryVersion,
  useScene,
  verticalLevelIndexes,
} from '@pascal-app/core'
import { createPortal } from '@react-three/fiber'
import { type ReactNode, useContext, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { Box3, type Group } from 'three'
import { useNodeEvents } from '../../hooks/use-node-events'
import { hostedSliceStorey } from '../../lib/compiled-level-slices'
import {
  applyElementGroupTransform,
  documentMatrix,
  liveFrameNodes,
} from '../../lib/element-group-transform'
import { sceneMaskIgnoring } from '../../lib/scene-visibility'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import { worldBounds } from '../../lib/world-bounds'
import useViewer from '../../store/use-viewer'
import { rendersCompiled } from '../viewer/compiler-bridge'
import { DocumentSupportContext, useViewerEngine } from '../viewer/viewer-island'
import { NodeRenderer } from './node-renderer'

const subscribeNone = () => () => {}
const zero = () => 0
const subscribeScene = (notify: () => void) => useScene.document.subscribe(notify)

function useCompiledFrame(nodeId: AnyNodeId, childId?: AnyNodeId, detached = false) {
  const group = useRef<Group>(null!)
  const support = useContext(DocumentSupportContext)
  const engine = useViewerEngine()
  useLayoutEffect(() => {
    const update = () => {
      if (group.current) {
        if (detached && childId) {
          const node = shownNode(nodeId)
          const childNode = shownNode(childId)
          if (!node || !childNode) {
            group.current.visible = false
            return
          }
          const world = documentMatrix(nodeId, true, false, true, support)
          group.current.matrixAutoUpdate = false
          group.current.matrix.copy(world)
          group.current.updateWorldMatrix(true, true)
          const bounds = new Box3()
          const child = sceneRegistry.nodes.get(childId)
          if (child) worldBounds(child, bounds)
          const centre = bounds.isEmpty() ? world.elements[13]! : (bounds.min.y + bounds.max.y) / 2
          const storeyId =
            hostedSliceStorey(childNode, liveFrameNodes(), useViewer.getState(), centre) ??
            (isElementNode(node)
              ? node.containedIn
              : findLevelAncestorId(node.id, liveFrameNodes()))
          const source = storeyId ? sceneRegistry.nodes.get(storeyId) : undefined
          if (source) {
            const base = documentMatrix(storeyId as AnyNodeId)
            source.updateWorldMatrix(true, false)
            group.current.matrix.premultiply(source.matrixWorld.clone().multiply(base.invert()))
            let visible = true
            for (let ancestor: typeof source | null = source; ancestor; ancestor = ancestor.parent)
              if (!ancestor.visible) visible = false
            group.current.visible = visible && getDrawnNode(node).visible !== false
            if (sceneMaskIgnoring(source, ['isolated', 'xray']) & 1) clearShadowOnly(group.current)
            else applyShadowOnly(group.current)
          }
          group.current.matrixWorldNeedsUpdate = true
          return
        }
        applyElementGroupTransform(group.current, nodeId, support)
        const node = useScene.document.transient.standing(nodeId)
        group.current.visible = !!node && getDrawnNode(node).visible !== false
      }
    }
    const watched = new Set<AnyNodeId>()
    const watch = () => {
      watched.clear()
      for (const start of [nodeId, childId]) {
        let id = start
        while (id && !watched.has(id)) {
          watched.add(id)
          if (!detached) break
          id = shownNode(id)?.parentId as AnyNodeId | undefined
        }
      }
      if (detached)
        for (const level of verticalLevelIndexes(
          useScene.document.retainedView().nodes,
        ).members.get(nodeId)?.crossed ?? [])
          watched.add(level as AnyNodeId)
    }
    watch()
    update()
    const stopDocument = useScene.document.subscribe(({ changedIds }) => {
      for (const id of watched)
        if (changedIds.has(id)) {
          watch()
          update()
          break
        }
    })
    const check = (next: ReadonlyMap<string, unknown>, before: ReadonlyMap<string, unknown>) => {
      for (const id of watched)
        if (next.get(id) !== before.get(id)) {
          update()
          break
        }
    }
    const stopPose = useDrawnTransforms.subscribe((next, before) =>
      check(next.transforms, before.transforms),
    )
    const stopOverrides = useDrawnOverrides.subscribe((next, before) =>
      check(next.overrides, before.overrides),
    )
    const stopFrames = engine?.compiler.onFrameChange(nodeId, update)
    const stopChild = childId ? engine?.compiler.onFrameChange(childId, update) : undefined
    const stopMount = detached
      ? sceneRegistry.onMountChange((id) => {
          if (watched.has(id as AnyNodeId)) update()
        })
      : undefined
    const stopLevel = detached
      ? useViewer.subscribe((next, before) => {
          if (
            next.levelMode !== before.levelMode ||
            next.selection.levelId !== before.selection.levelId ||
            next.hideLevelsAboveSelection !== before.hideLevelsAboveSelection
          )
            update()
        })
      : undefined
    return () => {
      stopDocument()
      stopPose()
      stopOverrides()
      stopFrames?.()
      stopChild?.()
      stopMount?.()
      stopLevel?.()
    }
  }, [nodeId, childId, detached, engine, support])
  return group
}

/** Only mixed subtrees need a frame: their legacy children still inherit the compiled parent's pose. */
export function CompiledChildFrame({
  nodeId,
  childId,
  children,
}: {
  nodeId: AnyNodeId
  childId?: AnyNodeId
  children: ReactNode
}) {
  const engine = useViewerEngine()
  const crossing = useSyncExternalStore(
    subscribeScene,
    () =>
      !!verticalLevelIndexes(useScene.document.retainedView().nodes).members.get(nodeId)?.crossed
        .length,
    () => false,
  )
  const detached = !!childId && !!engine && crossing
  const group = useCompiledFrame(nodeId, childId, detached)
  const content = (
    <group ref={group} userData={{ compiledParentId: nodeId }}>
      {children}
    </group>
  )
  return detached ? createPortal(content, engine.compiledRoot) : content
}

/** No stand-in exists for an empty build; React retains its semantic frame without scheduling geometry. */
export function EmptyCompiledNode({ node }: { node: AnyNode }) {
  const group = useCompiledFrame(node.id)
  useRegistry(node.id, node.type, group)
  const handlers = useNodeEvents(node, node.type)
  return (
    <group ref={group} {...handlers}>
      {nodeRegistry.forNode(node)?.rendersChildren !== false &&
      'children' in node &&
      node.children?.length ? (
        <NodeChildren ids={node.children} />
      ) : null}
    </group>
  )
}

let hosts = ''
let hostsOf: object | undefined
const listIds = new WeakMap<object, number>()
let lists = 0
/** Which hosts a preview gives other children, and which. */
const readHosts = () => {
  const { overrides } = useDrawnOverrides.getState()
  if (hostsOf === overrides) return hosts
  hostsOf = overrides
  hosts = ''
  for (const [id, { children }] of overrides) {
    if (!children) continue
    if (!listIds.has(children)) listIds.set(children, ++lists)
    hosts += `${id}:${listIds.get(children)},`
  }
  return hosts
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
  // A compiled host has no renderer of its own to hear that its children changed.
  useSyncExternalStore(useDrawnOverrides.subscribe, readHosts, readHosts)
  const visit = (id: string): ReactNode => {
    const node = shownNode(id)
    if (engine && node && rendersCompiled(node, engine)) {
      const children =
        nodeRegistry.forNode(node)?.rendersChildren !== false && 'children' in node
          ? (node.children ?? [])
              .map((childId) => {
                const child = visit(childId)
                return child ? (
                  <CompiledChildFrame key={childId} nodeId={node.id} childId={childId}>
                    {child}
                  </CompiledChildFrame>
                ) : null
              })
              .filter(Boolean)
          : []
      return children.length ? children : null
    }
    return <NodeRenderer key={id} nodeId={id as AnyNodeId} />
  }
  return ids.map(visit)
}
