'use client'

import {
  type AnyNode,
  type AnyNodeId,
  createElementTransformResolver,
  getEffectiveNode,
  isElementNode,
  sceneRegistry,
  useRegistry,
  useRegistryVersion,
  useScene,
  verticalLevelIndexes,
} from '@pascal-app/core'
import { createPortal, useFrame } from '@react-three/fiber'
import { type ReactNode, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { Box3, type Group, Matrix4 } from 'three'
import { useNodeEvents } from '../../hooks/use-node-events'
import { hostedSliceStorey } from '../../lib/compiled-level-slices'
import { applyElementGroupTransform } from '../../lib/element-group-transform'
import { sceneMaskIgnoring } from '../../lib/scene-visibility'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import useViewer from '../../store/use-viewer'
import { rendersCompiled } from '../viewer/compiler-bridge'
import { useViewerEngine } from '../viewer/viewer-island'
import { NodeRenderer } from './node-renderer'

const subscribeNone = () => () => {}
const zero = () => 0
const subscribeScene = (notify: () => void) => useScene.document.subscribe(notify)

function useCompiledFrame(nodeId: AnyNodeId, childId?: AnyNodeId, detached = false) {
  const group = useRef<Group>(null!)
  const engine = useViewerEngine()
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
        const world = new Matrix4().fromArray(
          createElementTransformResolver(document).resolve({ nodeId }),
        )
        group.current.matrixAutoUpdate = false
        group.current.matrix.copy(world)
        group.current.updateWorldMatrix(true, true)
        const bounds = new Box3()
        const slots = engine?.compiler.identity.nodes.get(childId)
        if (slots?.size) {
          for (const key of slots) {
            const primitive = engine!.compiler.identity.slots.get(key)!.primitive
            const [x0, y0, z0, x1, y1, z1] = primitive.part.bounds
            const partBounds = new Box3()
            partBounds.min.set(x0, y0, z0)
            partBounds.max.set(x1, y1, z1)
            bounds.union(partBounds.applyMatrix4(primitive.matrix))
          }
        } else {
          const child = sceneRegistry.nodes.get(childId)
          if (child) bounds.setFromObject(child)
        }
        const centre = bounds.isEmpty() ? world.elements[13]! : (bounds.min.y + bounds.max.y) / 2
        const storeyId =
          hostedSliceStorey(
            childNode,
            document.retainedView().nodes,
            useViewer.getState(),
            centre,
          ) ?? (isElementNode(node) ? node.containedIn : undefined)
        const source = storeyId ? sceneRegistry.nodes.get(storeyId) : undefined
        if (source) {
          const synthetic = {
            ...node,
            id: '__child_frame__',
            parentId: storeyId,
            containedIn: storeyId,
            hostedBy: undefined,
            partOf: undefined,
            position: [0, 0, 0],
            rotation: [0, 0, 0],
          } as AnyNode
          const base = createElementTransformResolver({
            get: (id) => (id === synthetic.id ? synthetic : document.get(id)),
            query: () => document.query({}),
            view: () => document.view(),
          }).resolve({ nodeId: synthetic.id })
          source.updateWorldMatrix(true, false)
          group.current.matrix.premultiply(
            source.matrixWorld.clone().multiply(new Matrix4().fromArray(base).invert()),
          )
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
      applyElementGroupTransform(group.current, nodeId)
      const node = useScene.document.get(nodeId)
      group.current.visible = !!node && getEffectiveNode(node).visible !== false
    }
  }
  useLayoutEffect(update)
  useFrame(update, detached ? 6 : 0)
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
  const content = <group ref={group}>{children}</group>
  return detached ? createPortal(content, engine.compiledRoot) : content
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
      const children =
        'children' in node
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
