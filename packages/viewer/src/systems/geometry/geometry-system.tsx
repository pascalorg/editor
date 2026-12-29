'use client'

import {
  type AnyNode,
  type AnyNodeId,
  dirtyNodeIdsForKind,
  type ElementShapeSource,
  type ElementTypeNode,
  findLevelAncestorId,
  type GeometryContext,
  getDrawnNode,
  getEffectiveCutterNode,
  getSceneMaterialIdFromRef,
  isElementNode,
  levelBaseElevationAt,
  nodeGeometryChanged,
  nodeRegistry,
  noteLevelBaseConsumer,
  queryNodes,
  type SurfaceRole,
  sceneRegistry,
  shownHosted,
  shownNode,
  useDrawnOverrides,
  useDrawnTerrain,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useContext, useEffect, useRef } from 'react'
import { FrontSide, Group, type Material, type Mesh, type Object3D } from 'three'
import { DocumentSupportContext, useViewerEngine } from '../../components/viewer/viewer-island'
import { geometryBytes } from '../../engine/frame-work-budget'
import type { FrameWorkBudget } from '../../engine/stream-contracts'
import { canCompileNode, rendersCompiled } from '../../lib/compiler-ownership'
import { forEachDirtyMount } from '../../lib/dirty-mounts'
import { disposeObject3DResources } from '../../lib/dispose-object3d'
import { applyElementGroupTransform, liveFrameNodes } from '../../lib/element-group-transform'
import { sameGeometryShape } from '../../lib/geometry-shape-hash'
import { readPlainWorkerGeometry } from '../../lib/geometry-workers'
import {
  type ColorPreset,
  createSurfaceRoleMaterial,
  materialCastsShadow,
  type RenderShading,
  registerMaterialCacheCleanup,
} from '../../lib/materials'
import { createNodeTopSurfaceHeightSampler } from '../../lib/node-top-surface-height'
import { timeSpan } from '../../lib/perf-tracks'
import { plainGeometryToObject3D } from '../../lib/plain-geometry'
import { createSceneSupportHeightSampler } from '../../lib/scene-support-height'
import useViewer from '../../store/use-viewer'
import {
  bumpLegacyGeometryRevision,
  notifyNodeGeometryRebuilt,
} from './geometry-rebuild-notifications'

/**
 * Generic geometry system.
 *
 * For every node in `dirtyNodes` whose definition exposes `def.geometry`,
 * this system:
 *  1. Looks up the registered `Group` from `sceneRegistry` (mounted by the
 *     framework's `<ParametricNodeRenderer>`, or a custom renderer that
 *     opts into the same mount contract).
 *  2. Builds a `GeometryContext` from the current scene snapshot.
 *  3. Calls `def.geometry(node, ctx)` to get the new `Object3D`.
 *  4. Disposes the registered group's existing children + their geometries
 *     and materials.
 *  5. Reparents the returned object's children onto the registered group.
 *  6. Clears the dirty flag.
 *
 * This is the "no per-kind system needed" path documented in
 * `wiki/architecture/node-definitions.md`. A kind that only rebuilds on
 * dirty (shelf, item, fence segment, etc.) ships nothing more than a pure
 * `geometry` function — no `renderer.tsx`, no `system.tsx`.
 *
 * Kinds with `def.system` declared run their own systems *in addition* to
 * this one — animation + cascade + named-mesh material poking stay
 * kind-specific.
 *
 * Frame priority 2 mirrors the per-kind shelf system it replaces. Door
 * animation systems run at priority 2 today too, marking dirty so the
 * geometry rebuild lands at priority 3-4 next frame. Door/window/wall
 * still have their own systems (they need cross-cutting work this system
 * doesn't cover) — they coexist; this system only acts on kinds that
 * declare `def.geometry`.
 */
export const GeometrySystem = () => {
  const engine = useViewerEngine()
  const support = useContext(DocumentSupportContext)
  const clearDirty = useScene((s) => s.clearDirty)
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const bumpGeometryRevision = useViewer((s) => s.bumpGeometryRevision)
  // The shared scene-material library, threaded into each builder's ctx so
  // pure geometry builders can resolve `scene:<id>` slot refs without
  // importing `useScene`.
  const sceneMaterials = useScene((s) => s.materials)
  // Per-node cache of the last-built geometry key (for kinds that declare
  // `def.geometryKey`). Lets us skip a dispose+rebuild when a node is dirty
  // but its geometry inputs are unchanged — e.g. an item reparenting onto a
  // shelf dirties the shelf without altering its boards.
  const builtGeometryKeyRef = useRef<Map<string, GeometryBuildCacheEntry>>(new Map())
  const levelDataCache = useRef(
    new Map<
      string,
      {
        nodes: object
        siblings: AnyNode[]
        compute: unknown
        value: unknown
      }
    >(),
  )
  useEffect(
    () =>
      useScene.document.subscribe((commit) => {
        if (commit.kind === 'load') levelDataCache.current.clear()
      }),
    [],
  )
  const roomNodes = useRef(new WeakMap<Object3D, AnyNode>())
  const liveBuildIds = useRef<Set<AnyNodeId>>(new Set())
  const initialQueue = useRef<{ scene: object | null; pending: boolean }>({
    scene: null,
    pending: false,
  })
  /** What had its turn since all that waits was last gone through. */
  const offered = useRef(new Set<AnyNodeId>())

  useEffect(() => {
    const invalidate = (id: AnyNodeId, seen = new Set<AnyNodeId>()) => {
      if (seen.has(id)) return
      seen.add(id)
      const node = shownNode(id)
      if (node && nodeRegistry.forNode(node)?.geometry) liveBuildIds.current.add(id)
      if (node?.type === 'element-type')
        for (const user of useScene.document.byType(id)) invalidate(user.id, seen)
      if (isElementNode(node)) {
        if (node.hostedBy) invalidate(node.hostedBy.hostId, seen)
        for (const child of shownHosted(id)) invalidate(child.id, seen)
      }
    }
    const unsubscribeTransforms = useDrawnTransforms.subscribe((state, previous) => {
      if (!useScene.document.hasElements()) return
      for (const id of new Set([...state.transforms.keys(), ...previous.transforms.keys()])) {
        if (
          state.transforms.get(id) !== previous.transforms.get(id) &&
          isElementNode(useScene.document.get(id as AnyNodeId))
        )
          invalidate(id as AnyNodeId)
      }
    })
    const unsubscribe = useDrawnOverrides.subscribe((state, previous) => {
      for (const id of new Set([...state.overrides.keys(), ...previous.overrides.keys()])) {
        if (state.overrides.get(id) === previous.overrides.get(id)) continue
        invalidate(id as AnyNodeId)
      }
    })
    return () => {
      unsubscribe()
      unsubscribeTransforms()
      liveBuildIds.current.clear()
    }
  }, [])

  useEffect(
    () =>
      registerMaterialCacheCleanup(() => {
        builtGeometryKeyRef.current.clear()
        for (const [kind, definition] of nodeRegistry.kindEntries()) {
          if (!definition.geometry) continue
          for (const node of useScene.document.byKind(kind)) useScene.getState().markDirty(node.id)
        }
      }),
    [],
  )

  // Re-mark every geometry-backed node dirty whenever a viewer appearance
  // value changes, so `def.geometry` builders re-run and pick up the new
  // shading / texture / preset / theme. These four are deliberate re-run
  // TRIGGERS, not values read in the body — the effect re-fires on any
  // change. They're primitives (stable by value), so listing them is safe;
  // biome flags them as "unnecessary" because the body doesn't reference
  // them, but dropping them silently breaks appearance-mode switching.
  // biome-ignore lint/correctness/useExhaustiveDependencies: shading/textures/colorPreset/sceneTheme are intentional re-run triggers; removing them stops geometry from rebuilding on appearance change.
  useEffect(() => {
    for (const [kind, definition] of nodeRegistry.kindEntries()) {
      if (!definition.geometry) continue
      for (const node of useScene.document.byKind(kind)) useScene.getState().markDirty(node.id)
    }
  }, [shading, textures, colorPreset, sceneTheme])

  // Editing a scene material must re-colour every geometry node that
  // references it through a `scene:<id>` slot ref. Such a node's
  // `geometryKey` is unchanged (only the referenced material's contents
  // moved), so clear its cached key to defeat the skip in the rebuild loop,
  // then mark it dirty. Scoped to the materials that actually changed: painting
  // one wall otherwise rebuilt every node holding any scene material.
  const builtSceneMaterials = useRef(sceneMaterials)
  useEffect(() => {
    const changed = changedSceneMaterialIds(builtSceneMaterials.current, sceneMaterials)
    builtSceneMaterials.current = sceneMaterials
    if (changed.size === 0) return
    for (const [kind, definition] of nodeRegistry.kindEntries()) {
      if (!definition.geometry) continue
      for (const id of sceneMaterialDependents(useScene.document.byKind(kind), changed)) {
        builtGeometryKeyRef.current.delete(id)
        useScene.getState().markDirty(id)
      }
    }
  }, [sceneMaterials])

  useFrame(() => {
    const { dirtyNodes, hydrationId, hydrationToken } = useScene.getState()
    // Keep the final small worker wave on the same initial document budget.
    if (initialQueue.current.scene !== hydrationId)
      initialQueue.current = { scene: hydrationId, pending: !!hydrationId }
    if (!dirtyNodes.size || liveBuildIds.current.size) initialQueue.current.pending = false
    if (dirtyNodes.size === 0 && liveBuildIds.current.size === 0) return
    const nodes = liveFrameNodes()
    let rebuiltGeometry = false

    // Share per-level precomputation across siblings in this slice.
    type BatchKey = string // `${kind}::${parentId ?? ''}`
    const batches = new Map<BatchKey, { kind: string; parentId: AnyNodeId | null }>()
    const budget = engine?.frameBudget
    const initial = !!hydrationToken && initialQueue.current.pending
    const cold = initial && budget?.borrowColdSlice(useScene.getState)
    const dirtyIds: AnyNodeId[] = []
    // Unmounted ids remain dirty. A compiler frame cannot consume a local build.
    const waiting: AnyNodeId[] = []
    for (const [kind, def] of nodeRegistry.kindEntries()) {
      if (def.geometry)
        forEachDirtyMount(dirtyNodeIdsForKind(dirtyNodes, kind, nodes), (id) => {
          const node = nodes[id]
          if (liveBuildIds.current.has(id) || !node) return
          if (engine && (rendersCompiled(node, engine) || canCompileNode(node, engine))) return
          waiting.push(id)
        })
    }
    function* candidates() {
      yield* liveBuildIds.current
      let count = 0
      for (const id of waiting) {
        if (budget && offered.current.has(id)) continue
        if (
          budget &&
          (count === (cold ? 512 : 64) || (count % 32 === 0 && !budget.tryStart('geometry')))
        )
          return
        count++
        offered.current.add(id)
        yield id
      }
      offered.current.clear()
    }
    for (const id of candidates()) {
      const node = nodes[id]
      if (
        !node ||
        !nodeRegistry.forNode(node)?.geometry ||
        (engine && (rendersCompiled(node, engine) || canCompileNode(node, engine)))
      ) {
        liveBuildIds.current.delete(id as AnyNodeId)
        continue
      }
      const def = nodeRegistry.forNode(node)!
      dirtyIds.push(id as AnyNodeId)
      if (!def.computeLevelData) continue
      const parentId = (node.parentId ?? null) as AnyNodeId | null
      const key: BatchKey = `${node.type}::${parentId ?? ''}`
      if (!batches.has(key)) batches.set(key, { kind: node.type, parentId })
    }

    if (!initial && !liveBuildIds.current.size && waiting.length >= 16) budget?.allowColdBuild()

    // Phase 2 — for each batch whose kind declares `computeLevelData`,
    // collect every sibling in the level + run the precompute once.
    const levelDataByBatch = new Map<BatchKey, unknown>()
    for (const [key, batch] of batches) {
      const def = nodeRegistry.get(batch.kind)
      if (!def?.computeLevelData) continue
      const cached = levelDataCache.current.get(key)
      if (cached?.nodes === nodes && cached.compute === def.computeLevelData) {
        levelDataByBatch.set(key, cached.value)
        continue
      }
      if (budget && !budget.tryStart('geometry')) break
      const siblings: AnyNode[] = []
      if (batch.parentId) {
        const parent = nodes[batch.parentId]
        const childIds = (parent as unknown as { children?: AnyNodeId[] })?.children
        if (Array.isArray(childIds)) {
          for (const cid of childIds) {
            const child = nodes[cid]
            if (child?.type === batch.kind) siblings.push(child)
          }
        }
      } else {
        for (const node of useScene.document.byKind(batch.kind)) {
          if (!node.parentId) siblings.push(node)
        }
      }
      const sameInputs =
        cached?.compute === def.computeLevelData &&
        cached.siblings.length === siblings.length &&
        siblings.every((node, i) => cached.siblings[i] === node)
      const value = sameInputs
        ? cached.value
        : timeSpan(
            'geometry',
            () => (def.computeLevelData as (s: ReadonlyArray<AnyNode>) => unknown)(siblings),
            { name: 'geometry:levelData' },
          )
      levelDataCache.current.set(key, { nodes, siblings, compute: def.computeLevelData, value })
      levelDataByBatch.set(key, value)
    }

    const buildStarted = performance.now()
    for (const id of dirtyIds) {
      if (budget ? !budget.tryStart('geometry') : performance.now() - buildStarted >= 6) break
      const node = nodes[id]
      if (!node) continue

      const def = nodeRegistry.forNode(node)
      const builder = def?.geometry
      if (!builder) continue

      const group = sceneRegistry.nodes.get(id) as Group | undefined
      if (!group) continue // mount hasn't run — keep dirty for next frame

      // Merge any live drag override into the node so resize arrows /
      // 2D affordances see their in-flight patch on every pointer move
      // — zustand only learns about the final value on commit. Mirrors
      // the WallSystem / DoorSystem / WindowSystem hook-up; any kind
      // that drives its mesh through `def.geometry` (fence, shelf, item)
      // now smooths drags through this single line.
      const effectiveNode = getDrawnNode(node)
      if (def.compiledGeometry) applyElementGroupTransform(group, effectiveNode.id, support)

      // Skip the rebuild when the geometry inputs are unchanged (kinds that
      // opt in via `def.geometryKey`). Fold in the global rendering inputs so
      // a theme / shading change — which re-dirties every geometry node — is
      // never skipped. This kills the board remount + pointer enter/leave
      // churn when an item reparents onto a shelf.
      if (def.geometryKey) {
        const childLiveOverrideKey = liveChildOverrideKey(node)
        const builtKey = `${shading}|${textures}|${colorPreset}|${sceneTheme}|${def.geometryKey(effectiveNode)}|${childLiveOverrideKey}`
        if (shouldReuseGeometryBuild(builtGeometryKeyRef.current, id, group, builtKey)) {
          liveBuildIds.current.delete(id as AnyNodeId)
          if (dirtyNodes.has(id)) clearDirty(id as AnyNodeId)
          if (['slab', 'ceiling', 'roof', 'roof-segment'].includes(node.type))
            notifyNodeGeometryRebuilt(id, false)
          continue
        }
      }

      const key = def.computeLevelData ? `${node.type}::${node.parentId ?? ''}` : null
      if (key && !levelDataByBatch.has(key)) continue

      // The builder is typed against the kind's specific node — at the
      // generic system level we lose that refinement, so the cast lands
      // here. Builders are responsible for trusting their schema. Isolate
      // per-node failures so one throwing builder never aborts the rest of
      // the dirty queue or crash-loops the viewer every frame.
      const workerResult =
        def.geometryWorker &&
        !def.compiledGeometry &&
        effectiveNode === node &&
        !useDrawnOverrides.getState().overrides.size &&
        !useDrawnTransforms.getState().transforms.size &&
        !useDrawnTerrain.getState().strokes.size &&
        !useDrawnTerrain.getState().remoteStrokes.size
          ? readPlainWorkerGeometry(node.id, def.geometryWorker)
          : undefined
      if (workerResult === 'pending') {
        builtGeometryKeyRef.current.delete(id)
        continue
      }
      try {
        if (workerResult) noteLevelBaseConsumer(node.type)
        const built = workerResult
          ? (plainGeometryToObject3D(workerResult, node.id, {
              materials: sceneMaterials,
              shading,
              textures,
              colorPreset,
              sceneTheme,
            }) as Group)
          : timeSpan(
              'geometry',
              () =>
                (
                  builder as (
                    n: AnyNode,
                    c: GeometryContext,
                    shading: RenderShading,
                    textures: boolean,
                    colorPreset: ColorPreset,
                    sceneTheme: string,
                  ) => { children: unknown[] }
                )(
                  effectiveNode,
                  buildGeometryContext(
                    effectiveNode,
                    nodes,
                    key ? levelDataByBatch.get(key) : undefined,
                    sceneMaterials,
                  ),
                  shading,
                  textures,
                  colorPreset,
                  sceneTheme,
                ) as unknown as Group,
              { name: `geometry:${node.type}`, properties: [['node', id]] },
            )

        if (!textures && def.surfaceRole) {
          applyDefaultSurfaceRole(built, def.surfaceRole, colorPreset, sceneTheme)
        }

        const cover = ['slab', 'ceiling', 'roof', 'roof-segment'].includes(node.type)
        const roomShape =
          cover &&
          (nodeGeometryChanged(effectiveNode, roomNodes.current.get(group)) ||
            !sameChildShapes(group, built))
        disposeChildren(group)
        for (const child of [...built.children]) {
          markGeometryBuildOutput(child, budget)
          group.add(child)
        }
        rebuiltGeometry = true
        if (cover) {
          roomNodes.current.set(group, effectiveNode)
          notifyNodeGeometryRebuilt(id, roomShape)
        }
      } catch (error) {
        console.error(`[GeometrySystem] failed to build ${node.type} (${id}):`, error)
      } finally {
        // Leave group transforms to the JSX owner, including any live preview pose.
        liveBuildIds.current.delete(id as AnyNodeId)
        if (dirtyNodes.has(id)) clearDirty(id as AnyNodeId)
      }
    }
    // What had no turn still needs one. A tail of compiled nodes belongs to the compiler.
    if (cold && waiting.some((id) => dirtyNodes.has(id))) budget?.allowColdBuild(true)
    if (rebuiltGeometry) {
      bumpLegacyGeometryRevision()
      bumpGeometryRevision()
    }
  }, 2)

  return null
}

function liveChildOverrideKey(node: AnyNode): string {
  const childIds = (node as unknown as { children?: AnyNodeId[] }).children
  if (!Array.isArray(childIds) || childIds.length === 0) return ''

  const overrides = useDrawnOverrides.getState().overrides
  if (!overrides.size) return ''
  const entries: Array<[AnyNodeId, unknown]> = []
  const childTypes = nodeRegistry.forNode(node)?.geometryChildTypes
  const nodes = liveFrameNodes()
  for (const childId of childIds) {
    if (childTypes && !childTypes.includes(nodes[childId]?.type ?? '')) continue
    const override = overrides.get(childId)
    if (override) entries.push([childId, override])
  }
  return entries.length === 0 ? '' : JSON.stringify(entries)
}

type SceneMaterialRecord = Readonly<Record<string, unknown>>

/** Scene materials whose record differs between two snapshots: edited, added or removed. */
export function changedSceneMaterialIds(
  previous: SceneMaterialRecord | undefined,
  next: SceneMaterialRecord | undefined,
): Set<string> {
  const changed = new Set<string>()
  if (previous === next) return changed
  for (const id of new Set([...Object.keys(previous ?? {}), ...Object.keys(next ?? {})])) {
    if (previous?.[id] !== next?.[id]) changed.add(id)
  }
  return changed
}

/**
 * The nodes among `nodes` holding a `scene:<id>` ref to one of the `changed` materials. Element
 * types are read from `nodes` first, so a detached record answers without the active document.
 */
export function sceneMaterialDependents(
  nodes: Iterable<AnyNode>,
  changed: ReadonlySet<string>,
): AnyNodeId[] {
  const dependents: AnyNodeId[] = []
  if (changed.size === 0) return dependents
  const candidates = [...nodes]
  const types = new Map<string, AnyNode>()
  for (const node of candidates) if (node.type === 'element-type') types.set(node.id, node)
  const typeOf = (id: string | undefined) => {
    const type = id ? (types.get(id) ?? useScene.document.get(id as AnyNodeId)) : undefined
    return type?.type === 'element-type' ? type : undefined
  }
  for (const node of candidates) {
    if (nodeReferencesSceneMaterial(node, changed, typeOf)) dependents.push(node.id as AnyNodeId)
  }
  return dependents
}

function nodeReferencesSceneMaterial(
  node: AnyNode,
  ids: ReadonlySet<string>,
  typeOf: (id: string | undefined) => ElementTypeNode | undefined,
): boolean {
  const isChanged = (ref: string | undefined) => {
    const id = getSceneMaterialIdFromRef(ref)
    return id !== null && ids.has(id)
  }
  const hasSceneRef = (slots?: Record<string, string>) =>
    slots ? Object.values(slots).some(isChanged) : false
  // A stored mesh keeps its own refs per material slot; a node slot only overrides `materialRef`.
  const shapeHasSceneRef = (shape: ElementShapeSource | { kind: 'native' } | undefined) =>
    shape !== undefined &&
    'plainGeometry' in shape &&
    shape.plainGeometry.materialSlots.some(
      (slot) => isChanged(slot.materialRef) || isChanged(slot.fallbackRef),
    )
  if (hasSceneRef((node as { slots?: Record<string, string> }).slots)) return true
  if (!isElementNode(node)) return false
  if (shapeHasSceneRef(node.shapeSource)) return true
  const type = typeOf(node.typeId)
  if (type) {
    if (hasSceneRef(type.slots) || shapeHasSceneRef(type.shapeSource)) return true
    for (const part of type.parts ?? []) {
      if (shapeHasSceneRef(part.shape)) return true
      const partType = typeOf(part.typeId)
      if (partType && (hasSceneRef(partType.slots) || shapeHasSceneRef(partType.shapeSource)))
        return true
    }
  }
  return (
    node.placements?.rows.some(
      (row) =>
        hasSceneRef(row.slotOverrides) ||
        Object.values(row.partOverrides ?? {}).some((part) => hasSceneRef(part.slotOverrides)),
    ) ?? false
  )
}

export function buildGeometryContext(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  levelData: unknown,
  materials: GeometryContext['materials'],
): GeometryContext {
  const resolve = <N = AnyNode>(id: AnyNodeId): N | undefined => {
    const resolved = nodes[id]
    return resolved ? (getEffectiveCutterNode(resolved) as N) : undefined
  }

  const childIds = (node as unknown as { children?: AnyNodeId[] }).children
  const children: AnyNode[] = Array.isArray(childIds)
    ? childIds.map((cid) => resolve<AnyNode>(cid)).filter((n): n is AnyNode => n !== undefined)
    : []

  const parentId = node.parentId as AnyNodeId | null
  const parent: AnyNode | null = parentId ? (resolve<AnyNode>(parentId) ?? null) : null

  // Site builders can share a parent with hundreds of other nodes. Resolve
  // same-kind peers (including live overrides) only if a builder asks for them.
  let siblings: AnyNode[] | undefined
  function resolveSiblings(): AnyNode[] {
    if (!parent) return []
    const ids = (parent as { children?: AnyNodeId[] }).children
    if (!Array.isArray(ids)) {
      return useScene.document
        .byKind(node.type)
        .filter((n) => n.id !== node.id && n.parentId === parentId)
        .map((n) => getDrawnNode(n))
    }
    const peers: AnyNode[] = []
    for (const id of ids) {
      if (id === node.id) continue
      const peer = resolve(id)
      if (peer?.type === node.type) peers.push(peer)
    }
    return peers
  }

  // The ground under this node, for builders that bake their own vertical
  // origin (`ctx.levelBaseAt`). A closure rather than a scalar because the
  // sample point is the builder's business: a fence samples its own start,
  // and a kind that wanted to drape a span could sample along it. Resolved
  // against the node's level ancestor, so a builder never has to know how
  // the level graph is walked — and gets `0` when it has no level, which is
  // the flat-ground answer those nodes already assumed.
  //
  // Calling it also enrolls the kind in terrain invalidation
  // (`noteLevelBaseConsumer`) — see `terrain-support.ts` for why asking is
  // the registration.
  const levelId = findLevelAncestorId(node.id as AnyNodeId, nodes)
  const levelBaseAt = (x: number, z: number) => {
    noteLevelBaseConsumer(node.type)
    return levelId ? levelBaseElevationAt(nodes, levelId, x, z) : 0
  }

  const surfaceSamplers = new Map<AnyNodeId, ReturnType<typeof createNodeTopSurfaceHeightSampler>>()
  const surfaceHeightAt = (hostId: AnyNodeId, x: number, z: number) => {
    if (!levelId) return null
    if (!surfaceSamplers.has(hostId)) {
      surfaceSamplers.set(hostId, createNodeTopSurfaceHeightSampler(hostId, levelId as AnyNodeId))
    }
    return surfaceSamplers.get(hostId)?.(x, z) ?? null
  }

  const supportSamplers = new Map<string, ReturnType<typeof createSceneSupportHeightSampler>>()
  const supportHeightAt = (x: number, z: number, selectedHostId?: AnyNodeId) => {
    if (!levelId) return levelBaseAt(x, z)
    const key = selectedHostId ?? 'auto'
    let sampler = supportSamplers.get(key)
    if (!sampler) {
      sampler = createSceneSupportHeightSampler(nodes, levelId as AnyNodeId, selectedHostId)
      supportSamplers.set(key, sampler)
    }
    return sampler(x, z)
  }
  return {
    resolve,
    sceneNodes: nodes,
    hosted: shownHosted,
    byKind: (kind) => queryNodes(nodes, { type: kind as AnyNode['type'] }),
    children,
    get siblings() {
      siblings ??= resolveSiblings()
      return siblings
    },
    parent,
    // With an override or a transform in flight `resolve` no longer agrees with the record, and a
    // builder that read the record would lose the drag: offer it only when the two are one scene.
    frameNodes:
      useDrawnOverrides.getState().overrides.size || useDrawnTransforms.getState().transforms.size
        ? undefined
        : nodes,
    levelBaseAt,
    surfaceHeightAt,
    supportHeightAt,
    levelData,
    materials,
  }
}

/** Dispose only imperative geometry-builder children while leaving React-managed children intact. */
export function disposeGeometryChildren(group: Group) {
  // Only dispose meshes the geometry builder produced on the previous
  // rebuild (marked via `userData.__fromGeometry`). React-managed
  // children (hosted node renderers) get left in place — they have
  // their own React-driven lifecycle and would lose their meshes /
  // materials if we disposed them here.
  // Transfer matching siblings to a scratch root so `disposeObject3DResources`
  // deduplicates shared geometries/materials (e.g. LOD + shadow meshes) once.
  const scratch = new Group()
  for (const child of [...group.children]) {
    const fromGeometry = (child as { userData?: { __fromGeometry?: boolean } }).userData
      ?.__fromGeometry
    if (!fromGeometry) continue
    scratch.add(child)
  }
  if (scratch.children.length > 0) {
    disposeObject3DResources(scratch)
    // Leave nothing parented: a builder that frees a lease once its output is detached (a tree's
    // shared geometry) would otherwise wait for ever on a child the scratch root still holds.
    scratch.clear()
  }
  group.userData.__geometryDisposed = true
}

function disposeChildren(group: Group) {
  disposeGeometryChildren(group)
  delete group.userData.__geometryDisposed
}

function isInvisibleHitboxMaterial(material: Material | Material[]): boolean {
  const materials = Array.isArray(material) ? material : [material]
  return (
    materials.length > 0 &&
    materials.every((entry) => entry.visible === false || entry.colorWrite === false)
  )
}

function applyDefaultSurfaceRole(
  root: Group,
  defaultRole: SurfaceRole,
  colorPreset: ColorPreset,
  sceneTheme?: string,
) {
  root.traverse((child) => {
    const mesh = child as Partial<Mesh> & {
      material?: Material | Material[]
      userData: Record<string, unknown>
    }
    if (!('material' in mesh) || !mesh.material) return
    if (isInvisibleHitboxMaterial(mesh.material)) return

    const role = getMeshSurfaceRole(mesh.userData.surfaceRole, defaultRole)
    mesh.userData.surfaceRole = role
    mesh.material = createSurfaceRoleMaterial(
      role,
      colorPreset,
      getMaterialSide(mesh.material),
      sceneTheme,
    )
  })
}

function getMeshSurfaceRole(value: unknown, fallback: SurfaceRole): SurfaceRole {
  return typeof value === 'string' && isSurfaceRole(value) ? value : fallback
}

function isSurfaceRole(value: string): value is SurfaceRole {
  return (
    value === 'wall' ||
    value === 'floor' ||
    value === 'ceiling' ||
    value === 'roof' ||
    value === 'joinery' ||
    value === 'glazing' ||
    value === 'furnishing'
  )
}

function getMaterialSide(material: Material | Material[]): Material['side'] {
  const source = Array.isArray(material) ? material[0] : material
  return source?.side ?? FrontSide
}

export default GeometrySystem

export type GeometryBuildCacheEntry = {
  group: Group
  key: string
}

export function markGeometryBuildOutput(child: Object3D, budget?: FrameWorkBudget): void {
  // Tag the builder subtree so paint previews can reach nested meshes (for
  // example a cabinet sink faucet handle), while disposal still removes only
  // top-level builder children from the registered group.
  child.traverse((object) => {
    const mesh = object as Mesh
    if (mesh.isMesh) {
      mesh.castShadow = mesh.castShadow && materialCastsShadow(mesh.material)
      budget?.chargeBytes(geometryBytes(mesh.geometry))
    }
    object.userData = {
      ...object.userData,
      __fromGeometry: true,
    }
  })
}

export function shouldReuseGeometryBuild(
  cache: Map<string, GeometryBuildCacheEntry>,
  id: string,
  group: Group,
  key: string,
): boolean {
  const cached = cache.get(id)
  if (cached?.group === group && cached.key === key && !group.userData.__geometryDisposed) {
    return true
  }
  delete group.userData.__geometryDisposed
  cache.set(id, { group, key })
  return false
}

/** Compare before disposal so dependency-driven reshapes count, but material rebuilds do not. */
function sameChildShapes(a: Object3D, b: Object3D): boolean {
  const children = a.children.filter((child) => child.userData.__fromGeometry)
  return (
    children.length === b.children.length &&
    children.every((child, index) => {
      const other = b.children[index]!
      return (
        child.position.equals(other.position) &&
        child.quaternion.equals(other.quaternion) &&
        child.scale.equals(other.scale) &&
        sameGeometryShape((child as Mesh).geometry, (other as Mesh).geometry) &&
        sameChildShapes(child, other)
      )
    })
  )
}
