'use client'

import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  type GeometryContext,
  getEffectiveNode,
  isElementNode,
  levelBaseElevationAt,
  nodeGeometryChanged,
  nodeRegistry,
  noteLevelBaseConsumer,
  type SurfaceRole,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTerrain,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import { FrontSide, type Group, type Material, type Mesh, type Object3D } from 'three'
import { useViewerEngine } from '../../components/viewer/viewer-island'
import { disposeObject3DResources } from '../../lib/dispose-object3d'
import { applyElementGroupTransform } from '../../lib/element-group-transform'
import { sameGeometryShape } from '../../lib/geometry-shape-hash'
import { readKindWorkerGeometry, readPlainWorkerGeometry } from '../../lib/geometry-workers'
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
import { notifyNodeGeometryRebuilt } from './geometry-rebuild-notifications'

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
  const roomNodes = useRef(new WeakMap<Object3D, AnyNode>())
  const liveBuildIds = useRef<Set<AnyNodeId>>(new Set())

  useEffect(() => {
    const invalidate = (id: AnyNodeId, seen = new Set<AnyNodeId>()) => {
      if (seen.has(id)) return
      seen.add(id)
      const node = useScene.document.get(id)
      if (node && nodeRegistry.get(node.type)?.geometry) liveBuildIds.current.add(id)
      if (node?.type === 'element-type')
        for (const user of useScene.document.byType(id)) invalidate(user.id, seen)
      if (isElementNode(node)) {
        if (node.hostedBy) invalidate(node.hostedBy.hostId, seen)
        for (const child of useScene.document.byHost(id)) invalidate(child.id, seen)
      }
    }
    const unsubscribeTransforms = useLiveTransforms.subscribe((state, previous) => {
      if (!useScene.document.hasElements()) return
      for (const id of new Set([...state.transforms.keys(), ...previous.transforms.keys()])) {
        if (
          state.transforms.get(id) !== previous.transforms.get(id) &&
          isElementNode(useScene.document.get(id as AnyNodeId))
        )
          invalidate(id as AnyNodeId)
      }
    })
    const unsubscribe = useLiveNodeOverrides.subscribe((state, previous) => {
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
  // then mark it dirty. Scoped to nodes carrying a `scene:` ref so an
  // unrelated material edit doesn't churn the whole scene.
  useEffect(() => {
    void sceneMaterials
    for (const [kind, definition] of nodeRegistry.kindEntries()) {
      if (!definition.geometry) continue
      for (const node of useScene.document.byKind(kind)) {
        if (!nodeReferencesSceneMaterial(node)) continue
        builtGeometryKeyRef.current.delete(node.id)
        useScene.getState().markDirty(node.id)
      }
    }
  }, [sceneMaterials])

  useFrame(() => {
    const dirtyNodes = useScene.getState().dirtyNodes
    if (dirtyNodes.size === 0 && liveBuildIds.current.size === 0) return
    const nodes = useScene.document.view().nodes
    let rebuiltGeometry = false

    // Phase 1 — group dirty nodes by (kind, parentId). Kinds that
    // declare `def.computeLevelData` get one batch precompute per
    // group; the result lands in `ctx.levelData` for every node in
    // the same batch. Avoids O(N²) recomputation when many siblings
    // of the same kind are dirty in one frame (wall mitering is the
    // motivating case).
    type BatchKey = string // `${kind}::${parentId ?? ''}`
    const batches = new Map<
      BatchKey,
      { kind: string; parentId: AnyNodeId | null; ids: AnyNodeId[] }
    >()
    const dirtyIds: AnyNodeId[] = []
    for (const id of new Set([...dirtyNodes, ...liveBuildIds.current])) {
      const node = nodes[id]
      if (!node) {
        liveBuildIds.current.delete(id as AnyNodeId)
        continue
      }
      const def = nodeRegistry.get(node.type)
      if (engine && def?.compiledGeometry && !engine.compiler.islandNodes.has(id)) {
        liveBuildIds.current.delete(id as AnyNodeId)
        continue
      }
      if (!def?.geometry) {
        liveBuildIds.current.delete(id as AnyNodeId)
        continue
      }
      dirtyIds.push(id as AnyNodeId)
      const parentId = (node.parentId ?? null) as AnyNodeId | null
      const key: BatchKey = `${node.type}::${parentId ?? ''}`
      const existing = batches.get(key)
      if (existing) existing.ids.push(id as AnyNodeId)
      else batches.set(key, { kind: node.type, parentId, ids: [id as AnyNodeId] })
    }

    // Phase 2 — for each batch whose kind declares `computeLevelData`,
    // collect every sibling in the level + run the precompute once.
    const levelDataByBatch = new Map<BatchKey, unknown>()
    for (const [key, batch] of batches) {
      const def = nodeRegistry.get(batch.kind)
      if (!def?.computeLevelData) continue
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
      levelDataByBatch.set(
        key,
        timeSpan(
          'geometry',
          () => (def.computeLevelData as (s: ReadonlyArray<AnyNode>) => unknown)(siblings),
          { name: 'geometry:levelData' },
        ),
      )
    }

    // Phase 3 — per-node rebuild. Each node receives its batch's
    // precomputed `levelData` in ctx.
    const buildStarted = performance.now()
    for (const id of dirtyIds) {
      if (performance.now() - buildStarted >= 6) break
      const node = nodes[id]
      if (!node) continue

      const def = nodeRegistry.get(node.type)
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
      const effectiveNode = getEffectiveNode(node)
      if (isElementNode(effectiveNode)) applyElementGroupTransform(group, effectiveNode.id)

      // Skip the rebuild when the geometry inputs are unchanged (kinds that
      // opt in via `def.geometryKey`). Fold in the global rendering inputs so
      // a theme / shading change — which re-dirties every geometry node — is
      // never skipped. This kills the board remount + pointer enter/leave
      // churn when an item reparents onto a shelf.
      const parentId = (node.parentId ?? null) as AnyNodeId | null
      const key: BatchKey = `${node.type}::${parentId ?? ''}`
      const levelData = levelDataByBatch.get(key)
      const ctx = buildGeometryContext(effectiveNode, nodes, levelData, sceneMaterials)
      if (def.geometryKey) {
        const childLiveOverrideKey = liveChildOverrideKey(node)
        const builtKey = `${shading}|${textures}|${colorPreset}|${sceneTheme}|${def.geometryKey(effectiveNode, ctx)}|${childLiveOverrideKey}`
        if (shouldReuseGeometryBuild(builtGeometryKeyRef.current, id, group, builtKey)) {
          liveBuildIds.current.delete(id as AnyNodeId)
          if (dirtyNodes.has(id)) clearDirty(id as AnyNodeId)
          if (['slab', 'ceiling', 'roof', 'roof-segment'].includes(node.type))
            notifyNodeGeometryRebuilt(id, false)
          continue
        }
      }

      // The builder is typed against the kind's specific node — at the
      // generic system level we lose that refinement, so the cast lands
      // here. Builders are responsible for trusting their schema.
      const workerResult =
        def.geometryWorker &&
        effectiveNode === node &&
        !useLiveNodeOverrides.getState().overrides.size &&
        !useLiveTransforms.getState().transforms.size &&
        !useLiveTerrain.getState().strokes.size &&
        !useLiveTerrain.getState().remoteStrokes.size
          ? readPlainWorkerGeometry(node.id, def.geometryWorker)
          : undefined
      if (workerResult === 'pending') {
        builtGeometryKeyRef.current.delete(id)
        continue
      }
      if (workerResult) noteLevelBaseConsumer(node.type)
      // A kind that builds on its own worker: the replica answers for the committed scene, and for
      // a live edit of this node alone, sent along; any other live edit is built here.
      const offThread =
        def.geometryOffThread && !workerResult && onlyOwnLiveEdit(id)
          ? readKindWorkerGeometry(
              id,
              effectiveNode === node ? '' : JSON.stringify(effectiveNode),
              def.geometryOffThread.worker,
              { nodeId: id, override: effectiveNode === node ? undefined : effectiveNode },
            )
          : undefined
      if (offThread === 'pending') {
        builtGeometryKeyRef.current.delete(id)
        continue
      }
      const built = offThread
        ? (timeSpan(
            'geometry',
            () =>
              def.geometryOffThread!.assemble(
                offThread.output,
                (offThread.input as { override?: AnyNode }).override ?? node,
                ctx,
                shading,
                textures,
              ),
            { name: `geometry:${node.type}:assemble`, properties: [['node', id]] },
          ) as unknown as Group)
        : workerResult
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
                  ctx,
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
        markGeometryBuildOutput(child)
        group.add(child)
      }
      rebuiltGeometry = true
      // NOTE: we intentionally do NOT reset `group.position` / `group.rotation`
      // here. The `ParametricNodeRenderer` binds them via JSX (`position={...}`
      // / `rotation={...}`) driven by `useLiveTransforms` during drag and
      // `node.position` / `node.rotation` after commit. Zeroing them out
      // during a rebuild would clobber the React-applied transform — and
      // because the renderer doesn't necessarily re-render on the rebuild
      // tick, R3F wouldn't re-apply the props, leaving the group stuck at
      // origin. Geometry builders are expected to emit local-space children.

      // An answer to inputs since moved on: shown meanwhile, and the node stays dirty for its own.
      if (offThread && !offThread.current) {
        builtGeometryKeyRef.current.delete(id)
        continue
      }
      liveBuildIds.current.delete(id as AnyNodeId)
      if (dirtyNodes.has(id)) clearDirty(id as AnyNodeId)
      if (cover) {
        roomNodes.current.set(group, effectiveNode)
        notifyNodeGeometryRebuilt(id, roomShape)
      }
    }
    if (rebuiltGeometry) bumpGeometryRevision()
  }, 2)

  return null
}

/** No live edit is under way but this node's own, so a worker's replica sees the rest as it is. */
function onlyOwnLiveEdit(id: string): boolean {
  const { overrides } = useLiveNodeOverrides.getState()
  return (
    (overrides.size === 0 || (overrides.size === 1 && overrides.has(id as AnyNodeId))) &&
    !useLiveTransforms.getState().transforms.size &&
    !useLiveTerrain.getState().strokes.size &&
    !useLiveTerrain.getState().remoteStrokes.size
  )
}

function liveChildOverrideKey(node: AnyNode): string {
  const childIds = (node as unknown as { children?: AnyNodeId[] }).children
  if (!Array.isArray(childIds) || childIds.length === 0) return ''

  const overrides = useLiveNodeOverrides.getState().overrides
  const entries: Array<[AnyNodeId, unknown]> = []
  const childTypes = nodeRegistry.get(node.type)?.geometryChildTypes
  const nodes = useScene.document.view().nodes
  for (const childId of childIds) {
    if (childTypes && !childTypes.includes(nodes[childId]?.type ?? '')) continue
    const override = overrides.get(childId)
    if (override) entries.push([childId, override])
  }
  return entries.length === 0 ? '' : JSON.stringify(entries)
}

function nodeReferencesSceneMaterial(node: AnyNode): boolean {
  const hasSceneRef = (slots?: Record<string, string>) =>
    slots ? Object.values(slots).some((ref) => ref.startsWith('scene:')) : false
  if (hasSceneRef((node as { slots?: Record<string, string> }).slots)) return true
  if (!isElementNode(node)) return false
  const type = node.typeId ? useScene.document.get(node.typeId) : undefined
  if (type?.type === 'element-type') {
    if (hasSceneRef(type.slots)) return true
    for (const part of type.parts ?? []) {
      const partType = part.typeId ? useScene.document.get(part.typeId) : undefined
      if (partType?.type === 'element-type' && hasSceneRef(partType.slots)) return true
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

function buildGeometryContext(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
  levelData: unknown,
  materials: GeometryContext['materials'],
): GeometryContext {
  const resolve = <N = AnyNode>(id: AnyNodeId): N | undefined => {
    const resolved = nodes[id]
    return resolved ? (getEffectiveNode(resolved) as N) : undefined
  }

  const childIds = (node as unknown as { children?: AnyNodeId[] }).children
  const children: AnyNode[] = Array.isArray(childIds)
    ? childIds.map((cid) => resolve<AnyNode>(cid)).filter((n): n is AnyNode => n !== undefined)
    : []

  const parentId = node.parentId as AnyNodeId | null
  const parent: AnyNode | null = parentId ? (resolve<AnyNode>(parentId) ?? null) : null

  // Siblings = same kind, same parent, excluding self. Walks the parent's
  // children array; falls back to scanning the whole scene if the parent
  // doesn't carry a `children` list (rare — most parents do).
  let siblings: AnyNode[] = []
  if (parent) {
    const parentChildIds = (parent as unknown as { children?: AnyNodeId[] }).children
    if (Array.isArray(parentChildIds)) {
      for (const sid of parentChildIds) {
        if (sid === node.id) continue
        const s = resolve<AnyNode>(sid)
        if (s && s.type === node.type) siblings.push(s)
      }
    } else {
      siblings = useScene.document
        .byKind(node.type)
        .filter((n) => n !== node && n.parentId === parentId)
        .map((n) => getEffectiveNode(n))
    }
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
    sceneNodes: nodes,
    resolve,
    hosted: (id) => useScene.document.byHost(id).map((child) => getEffectiveNode(child)),
    children,
    siblings,
    parent,
    levelBaseAt,
    surfaceHeightAt,
    supportHeightAt,
    levelData,
    materials,
  }
}

export function disposeGeometryChildren(group: Group): void {
  // Only dispose meshes the geometry builder produced on the previous
  // rebuild (marked via `userData.__fromGeometry`). React-managed
  // children (hosted node renderers) get left in place — they have
  // their own React-driven lifecycle and would lose their meshes /
  // materials if we disposed them here.
  for (const child of [...group.children]) {
    const fromGeometry = (child as { userData?: { __fromGeometry?: boolean } }).userData
      ?.__fromGeometry
    if (!fromGeometry) continue
    group.remove(child)
    disposeObject3DResources(child)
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

export function markGeometryBuildOutput(child: Object3D): void {
  // Tag the builder subtree so paint previews can reach nested meshes (for
  // example a cabinet sink faucet handle), while disposal still removes only
  // top-level builder children from the registered group.
  child.traverse((object) => {
    const mesh = object as Mesh
    if (mesh.isMesh) mesh.castShadow = mesh.castShadow && materialCastsShadow(mesh.material)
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
