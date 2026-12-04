'use client'

import {
  type AnyNode,
  type AnyNodeId,
  createElementTransformResolver,
  findLevelAncestorId,
  getEffectiveNode,
  isNodeKindEnabled,
  nodeRegistry,
  onRegistryChange,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { geometryBufferHash, type JsonValue } from '@pascal-app/core/geometry'
import type { EventHandlers, ThreeEvent } from '@react-three/fiber'
import { useLayoutEffect, useMemo } from 'react'
import { Matrix4 } from 'three'
import type { ViewerEngine } from '../../engine'
import type { CompilerPrimitive } from '../../engine/compiler/types'
import { createNodeEventHandlers } from '../../hooks/use-node-events'
import { compileAssetPrimitives, compiledAssetMatrix } from '../../lib/compiled-asset'
import { registerMaterialCacheCleanup } from '../../lib/materials'
import { materialForGeometrySlot } from '../../lib/plain-geometry'
import { markPureRaycast } from '../../lib/pure-raycast'
import useViewer from '../../store/use-viewer'
import { SectionGroup } from './section-group'

export function ownsCompiledNode(node: AnyNode, engine?: ViewerEngine): boolean {
  const definition = nodeRegistry.get(node.type)
  return (
    !!(
      definition?.compiledGeometry ||
      (definition?.compiledAsset?.eligible(node) && !engine?.compiler.islandNodes.has(node.id))
    ) && isNodeKindEnabled(node.type, useScene.document.installedPlugins())
  )
}

function nodeMatrix(node: AnyNode, live = false): Matrix4 {
  const document = useScene.document
  const reader = {
    get: (id: AnyNodeId) => {
      const stored = document.get(id)
      if (!stored || !live) return stored
      const effective = getEffectiveNode(stored)
      const pose = useLiveTransforms.getState().get(id)
      return pose && effective.type === 'element'
        ? {
            ...effective,
            position: pose.position,
            rotation: [effective.rotation[0], pose.rotation, effective.rotation[2]] as [
              number,
              number,
              number,
            ],
          }
        : effective
    },
    query: () => document.query({}),
    view: () => document.view(),
  }
  return new Matrix4().fromArray(
    createElementTransformResolver(reader).resolve({ nodeId: node.id as `element_${string}` }),
  )
}

/** The island supplies registry/material policy; the engine owns document compilation and GPU state. */
export function CompilerBridge({ engine }: { engine: ViewerEngine }) {
  useLayoutEffect(() => {
    markPureRaycast(engine.compiledRoot.raycast)
    const document = useScene.document
    let disposed = false
    let appearanceVersion = 0
    const assets = new Map<
      string,
      {
        node: AnyNode
        version: number
        primitives: CompilerPrimitive[]
        world: Matrix4
        materials: unknown
      }
    >()
    const pendingAssets = new Set<string>()
    const context = (node: AnyNode) => ({
      resolve: <N = AnyNode>(id: AnyNodeId) => document.get(id) as N | undefined,
      children: [...document.byParent(node.id)],
      siblings: [],
      parent: node.parentId ? (document.get(node.parentId as AnyNodeId) ?? null) : null,
      hosted: (id: AnyNodeId) => document.byHost(id),
      sceneNodes: document.view().nodes,
      materials: document.view().materials,
      extensions: { 'pascal:viewer': { ...useViewer.getState(), renderer: engine.renderer } },
    })
    const detach = engine.compileDocument(document, {
      owns: (node) => ownsCompiledNode(node, engine),
      build: (stored, rows) => {
        let node = getEffectiveNode(stored)
        if (rows && node.type === 'element' && node.placements)
          node = {
            ...node,
            placements: {
              ...node.placements,
              rows: rows.flatMap((index) =>
                node.type === 'element' && node.placements?.rows[index]
                  ? [node.placements.rows[index]!]
                  : [],
              ),
            },
          }
        const definition = nodeRegistry.get(node.type)!.compiledGeometry
        if (!definition) {
          const cached = assets.get(node.id)
          const dependencies: string[] = []
          let parent = node.parentId
          while (parent) {
            dependencies.push(parent)
            parent = document.get(parent as AnyNodeId)?.parentId ?? null
          }
          for (const ref of Object.values('slots' in node ? (node.slots ?? {}) : {}))
            if (ref.startsWith('scene:')) dependencies.push(`material:${ref.slice(6)}`)
          if (
            cached?.node === node &&
            cached.version === appearanceVersion &&
            cached.materials === document.view().materials
          ) {
            const world = compiledAssetMatrix(node, context(node))
            if (!world.equals(cached.world)) {
              const delta = world.clone().multiply(cached.world.clone().invert())
              cached.primitives = cached.primitives.map((entry) => ({
                ...entry,
                matrix: entry.matrix.clone().premultiply(delta),
              }))
              cached.world = world
            }
            return { primitives: cached.primitives, dependencies }
          }
          if (!pendingAssets.has(node.id)) {
            const version = appearanceVersion
            const revision = document.revision()
            const current = node
            pendingAssets.add(node.id)
            nodeRegistry
              .get(node.type)!
              .compiledAsset!.load(node, context(node))
              .then((root) => {
                if (disposed) return
                pendingAssets.delete(current.id)
                if (document.revision() !== revision || version !== appearanceVersion) {
                  engine.documentCompiler?.invalidateNode(current.id)
                  engine.requestFrame('compiler-asset')
                  return
                }
                if (!root) engine.compiler.setIslandNode(current.id)
                else
                  assets.set(current.id, {
                    node: current,
                    version,
                    world: compiledAssetMatrix(current, context(current)),
                    materials: document.view().materials,
                    primitives: compileAssetPrimitives(
                      root,
                      current,
                      findLevelAncestorId(current.id, document.view().nodes) ?? '',
                      compiledAssetMatrix(current, context(current)),
                    ),
                  })
                engine.documentCompiler?.invalidateNode(current.id)
                engine.requestFrame('compiler-asset')
              })
              .catch(() => {
                if (disposed) return
                pendingAssets.delete(current.id)
                engine.compiler.setIslandNode(current.id)
                engine.documentCompiler?.invalidateNode(current.id)
                engine.requestFrame('compiler-asset')
              })
          }
          return { primitives: [], dependencies }
        }
        const deps = definition.dependencies(node, {
          resolve: <N = AnyNode>(id: AnyNodeId) => document.get(id) as N | undefined,
          children: [...document.byParent(node.id)],
          siblings: [],
          parent: node.parentId ? (document.get(node.parentId as AnyNodeId) ?? null) : null,
          hosted: (id) => document.byHost(id),
        })
        const result = definition.build({
          node,
          deps,
          // i18n-ignore: Geometry detail is a builder enum, not UI text.
          detail: 'high',
          depsVersion: String(document.revision().sequence),
        })
        const state = useViewer.getState()
        const slots = new Map(result.materialSlots.map((slot) => [slot.slotId, slot]))
        const world = nodeMatrix(stored)
        const storeyId = findLevelAncestorId(node.id, document.view().nodes) ?? ''
        const primitives: CompilerPrimitive[] = []
        for (const part of result.parts) {
          const material = materialForGeometrySlot(slots.get(part.materialSlot)!, part.side, {
            ...state,
            materials: document.view().materials,
          })
          const hash = part.bufferHash ?? geometryBufferHash(part)
          for (
            let index = 0;
            index < (part.instanceMatrices ? part.instanceMatrices.length / 16 : 1);
            index++
          ) {
            const address = part.instanceKeys?.[index] ?? node.id
            const matrix = part.instanceMatrices
              ? new Matrix4().fromArray(part.instanceMatrices, index * 16)
              : new Matrix4()
            if (part.localMatrix) matrix.multiply(new Matrix4().fromArray(part.localMatrix))
            matrix.premultiply(world)
            primitives.push({
              key: `${address}\0${part.geometryMetadata?.sourcePartId ?? part.partId}\0${part.materialSlot}`,
              address,
              nodeId: node.id,
              storeyId,
              part: { ...part, visible: node.visible !== false && part.visible !== false },
              geometryHash: hash,
              material,
              matrix,
            })
          }
        }
        const dependencies = new Set(
          Object.keys((deps as { nodes?: Record<string, JsonValue> }).nodes ?? {}),
        )
        for (const slot of result.materialSlots) {
          for (const ref of [slot.materialRef, slot.fallbackRef])
            if (ref?.startsWith('scene:')) dependencies.add(`material:${ref.slice(6)}`)
        }
        let ancestor = node.parentId
        while (ancestor) {
          dependencies.add(ancestor)
          ancestor = document.get(ancestor as AnyNodeId)?.parentId ?? null
        }
        if (node.type === 'element' && node.hostedBy) dependencies.add(node.hostedBy.hostId)
        return { primitives, dependencies: [...dependencies] }
      },
      preview: (node) => {
        if (node.type !== 'element') {
          const effective = getEffectiveNode(node)
          const pose = useLiveTransforms.getState().get(node.id)
          const live = pose
            ? ({
                ...effective,
                position: pose.position,
                rotation: [0, pose.rotation, 0],
              } as AnyNode)
            : effective
          return compiledAssetMatrix(live, context(live)).multiply(
            compiledAssetMatrix(node, context(node)).invert(),
          )
        }
        const effective = getEffectiveNode(node)
        if (
          effective !== node &&
          Object.keys(effective).some(
            (key) =>
              key !== 'position' &&
              key !== 'rotation' &&
              effective[key as keyof AnyNode] !== node[key as keyof AnyNode],
          )
        )
          return null
        return nodeMatrix(node, true).multiply(nodeMatrix(node).invert())
      },
      changed: () => {
        const scene = useScene.getState()
        for (const id of scene.dirtyNodes) {
          const node = document.get(id)
          if (
            node &&
            ownsCompiledNode(node, engine) &&
            (!nodeRegistry.get(node.type)?.compiledAsset || assets.has(id))
          )
            scene.clearDirty(id)
        }
        engine.invalidateShadows()
        useViewer.getState().bumpGeometryRevision()
      },
    })
    const invalidate = () => {
      appearanceVersion++
      assets.clear()
      engine.documentCompiler?.invalidateAll()
      engine.requestFrame('compiler')
    }
    const registry = onRegistryChange(invalidate)
    const appearance = useViewer.subscribe((state, previous) => {
      if (
        state.shading !== previous.shading ||
        state.textures !== previous.textures ||
        state.colorPreset !== previous.colorPreset ||
        state.sceneTheme !== previous.sceneTheme
      )
        invalidate()
    })
    const materials = registerMaterialCacheCleanup(() => {
      invalidate()
    })
    // The legacy level system owns animated floor display. Carry its presentation delta
    // onto compiled storeys without changing semantic placement matrices or page membership.
    const sync = engine.onFrame('compile', () => {
      for (const [id, group] of engine.compiler.storeys) {
        const source = sceneRegistry.nodes.get(id)
        if (!source) continue
        source.updateWorldMatrix(true, false)
        const level = document.get(id as AnyNodeId)
        if (!level) continue
        const synthetic = {
          id: '__compiler_frame__',
          type: 'element',
          parentId: id,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
        } as unknown as AnyNode
        const base = createElementTransformResolver({
          get: (nodeId) => (nodeId === synthetic.id ? synthetic : document.get(nodeId)),
          query: () => document.query({}),
          view: () => document.view(),
        }).resolve({ nodeId: synthetic.id as `element_${string}` })
        group.matrixAutoUpdate = false
        group.matrix.copy(source.matrixWorld).multiply(new Matrix4().fromArray(base).invert())
        group.matrixWorldNeedsUpdate = true
        group.visible = true
        for (let parent: typeof source | null = source; parent; parent = parent.parent)
          if (!parent.visible) group.visible = false
      }
    })
    return () => {
      disposed = true
      assets.clear()
      sync()
      registry()
      appearance()
      materials()
      detach()
    }
  }, [engine])

  const handlers = useMemo(() => {
    const handlers: EventHandlers = {}
    for (const name of [
      'onPointerDown',
      'onPointerUp',
      'onClick',
      'onPointerEnter',
      'onPointerLeave',
      'onPointerMove',
      'onDoubleClick',
      'onContextMenu',
    ] as const) {
      handlers[name] = (event) => {
        let node = useScene.document.get(event.object.userData.nodeId)
        while (node) {
          createNodeEventHandlers(node, node.type)[name](event as ThreeEvent<PointerEvent>)
          if (event.stopped) break
          node = node.parentId ? useScene.document.get(node.parentId as AnyNodeId) : undefined
        }
      }
    }
    return handlers
  }, [])
  return (
    <SectionGroup name="compiled-model">
      <primitive object={engine.compiledRoot} {...handlers} />
    </SectionGroup>
  )
}
