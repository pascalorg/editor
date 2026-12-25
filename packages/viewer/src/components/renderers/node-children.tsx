'use client'

import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  getEffectiveNode,
  isElementNode,
  nodeRegistry,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useRegistry,
  useRegistryVersion,
  useScene,
  verticalLevelIndexes,
} from '@pascal-app/core'
import { createPortal } from '@react-three/fiber'
import { type ReactNode, useContext, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { Box3, type Group } from 'three'
import { worldBounds } from '../../engine/compiler/stand-in'
import { useNodeEvents } from '../../hooks/use-node-events'
import { hostedSliceStorey } from '../../lib/compiled-level-slices'
import { applyElementGroupTransform, documentMatrix } from '../../lib/element-group-transform'
import { sceneMaskIgnoring } from '../../lib/scene-visibility'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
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
          const document = useScene.document
          const node = document.get(nodeId)
          const childNode = document.get(childId)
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
            hostedSliceStorey(
              childNode,
              document.retainedView().nodes,
              useViewer.getState(),
              centre,
            ) ??
            (isElementNode(node)
              ? node.containedIn
              : findLevelAncestorId(node.id, document.retainedView().nodes))
          const source = storeyId ? sceneRegistry.nodes.get(storeyId) : undefined
          if (source) {
            const base = documentMatrix(storeyId as AnyNodeId)
            source.updateWorldMatrix(true, false)
            group.current.matrix.premultiply(source.matrixWorld.clone().multiply(base.invert()))
            let visible = true
            for (let ancestor: typeof source | null = source; ancestor; ancestor = ancestor.parent)
              if (!ancestor.visible) visible = false
            group.current.visible = visible && getEffectiveNode(node).visible !== false
            if (sceneMaskIgnoring(source, ['isolated', 'xray']) & 1) clearShadowOnly(group.current)
            else applyShadowOnly(group.current)
          }
          group.current.matrixWorldNeedsUpdate = true
          return
        }
        applyElementGroupTransform(group.current, nodeId, support)
        const node = useScene.document.get(nodeId)
        group.current.visible = !!node && getEffectiveNode(node).visible !== false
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
          id = useScene.document.get(id)?.parentId as AnyNodeId | undefined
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
    const stopPose = useLiveTransforms.subscribe((next, before) =>
      check(next.transforms, before.transforms),
    )
    const stopOverrides = useLiveNodeOverrides.subscribe((next, before) =>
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
