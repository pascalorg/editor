import {
  type AnyNode,
  type AnyNodeId,
  type BatchableConfig,
  getRegistryVersion,
  isElementNode,
  nodeRegistry,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  canFilterIsolationBatches,
  getLegacyIntentFollowerPreviewIds,
  getUnhighlightedMaterial,
  heldReasons,
  hideFromScene,
  isLegacyIntentFollowerPreviewActive,
  modelLayerMask,
  SCENE_LAYER,
  showInScene,
  useViewer,
} from '@pascal-app/viewer'
import {
  type InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  type Object3D,
  type SkinnedMesh,
} from 'three'
import { isSlotPaintPreviewActive } from '../slot-paint'
import { splitGroupedGeometry } from './grouped'
import type { BatchCandidate, BatchEntry } from './types'

/**
 * Candidate collection + source hide/reveal for node batching. Counterpart of
 * the wall batch's `toCandidate` (../../wall/wall-batch-system.tsx), walking
 * each node's mounted subtree instead of a single wall mesh.
 */

let batchKindsVersion = -1
let batchKinds: ReadonlyMap<string, BatchableConfig> = new Map()

/**
 * Kinds that declare `capabilities.batchable`, re-read when a plugin
 * registers. Walls keep their merged-geometry batch.
 */
export function batchableKinds(): ReadonlyMap<string, BatchableConfig> {
  const version = getRegistryVersion()
  if (version !== batchKindsVersion) {
    const kinds = new Map<string, BatchableConfig>()
    for (const [kind, definition] of nodeRegistry.kindEntries()) {
      const batchable = definition.capabilities?.batchable
      if (batchable) kinds.set(kind, batchable)
    }
    batchKinds = kinds
    batchKindsVersion = version
  }
  return batchKinds
}

export function batchableConfig(node: AnyNode | undefined): BatchableConfig | undefined {
  return node ? batchableKinds().get(node.type) : undefined
}

const rootInverse = new Matrix4()
const instanceMatrix = new Matrix4()

/** Source meshes currently draw-hidden per node, so reveal needs no candidate. */
const hiddenMeshesByNode = new Map<string, Mesh[]>()

/**
 * Batchable meshes of one subtree. Recurses manually and cuts at the first
 * invisible node — `traverse` would descend into hidden branches (a toggled-off
 * variant, a cutout group) — and at any HOSTED child node's registered group:
 * an item can host other items (a shelf's books), whose groups mount inside
 * the host's. Packing those would freeze the child at the host's join pose
 * with no release of its own (it is not a store member). A ceiling's cap draws
 * itself: it shows and hides with a viewer flag that rebuilds nothing, so a
 * batched copy would stay drawn after it hides.
 */
function isMeshOnSceneLayer(mesh: Mesh, ignoreBatchedHold: boolean): boolean {
  if (mesh.layers.isEnabled(SCENE_LAYER)) return true
  const reasons = heldReasons(mesh)
  if (!reasons?.size || !(modelLayerMask(mesh) & (1 << SCENE_LAYER))) return false
  // A layer switch can reveal any part of an already packed node. Collect
  // the entire source even when some instances are currently masked out.
  for (const reason of reasons) {
    if (reason === 'batched' && ignoreBatchedHold) continue
    if (reason === 'isolated' && canFilterIsolationBatches()) continue
    return false
  }
  return true
}

function collectMeshes(
  object: Object3D,
  out: Mesh[],
  hostedRoots: ReadonlySet<Object3D>,
  ignoreBatchedHold = false,
): void {
  if (object.visible === false || hostedRoots.has(object)) return
  const mesh = object as Mesh
  if (
    mesh.isMesh &&
    mesh.name !== 'cutout' &&
    mesh.name !== 'ceiling-grid' &&
    mesh.name !== 'ceiling-cap' &&
    isMeshOnSceneLayer(mesh, ignoreBatchedHold)
  ) {
    out.push(mesh)
  }
  for (const child of object.children) collectMeshes(child, out, hostedRoots, ignoreBatchedHold)
}

/**
 * The node's hosts between it and its level, nearest first, or null when the
 * chain does not reach a level or a host is hidden — a hidden host hides its
 * children through group visibility, while batch instances hang off the level
 * root and would keep drawing them — or a host draws itself because it moves
 * (an animating item, a door mid-swing): what it carries moves with it. A host's edits, gestures and tint release
 * the nodes it carries ({@link hostsBusy}), so a batched copy never stays
 * behind when the host moves.
 */
export function hostChain(
  node: AnyNode,
  nodes: Record<string, AnyNode | undefined>,
): { levelId: string; hosts: AnyNode[] } | null {
  const hosts: AnyNode[] = []
  for (let id = node.parentId; id; ) {
    const host = nodes[id]
    if (!host) return null
    if (host.type === 'level') return { levelId: host.id as string, hosts }
    if (host.visible === false) return null
    const batchable = batchableConfig(host)
    if (batchable?.excluded?.(host)) return null
    if (batchable?.settled) {
      const group = sceneRegistry.nodes.get(host.id as string)
      if (!group || !batchable.settled(group.userData)) return null
    }
    hosts.push(host)
    id = host.parentId
  }
  return null
}

/**
 * The level this node's batches live under, or null when the node is not in
 * batchable scope. Level-scoped kinds qualify anywhere under a level; doors
 * and windows through a wall that is itself parented to a level.
 */
function resolveLevelId(
  node: AnyNode,
  batchable: BatchableConfig,
  nodes: Record<string, AnyNode | undefined>,
): string | null {
  const chain = hostChain(node, nodes)
  if (!chain) return null
  if (batchable.scope === 'level') return chain.levelId
  return chain.hosts.length === 1 && chain.hosts[0]!.type === 'wall' ? chain.levelId : null
}

/** Whether any host of `nodeId` (not the node itself) satisfies `busy`. */
export function hostsBusy(
  nodeId: string,
  nodes: Record<string, AnyNode | undefined>,
  busy: (hostId: string) => boolean,
): boolean {
  const self = nodes[nodeId]
  if (self && 'links' in self && self.links?.some((l) => l.port === 'top' && busy(l.target)))
    return true
  for (let id = self?.parentId; id; id = nodes[id]?.parentId) {
    const host = nodes[id]
    if (!host || host.type === 'level') return false
    if (busy(id)) return true
  }
  return false
}

/**
 * Composite-shell hosts whose own merged/cut geometry is built from their
 * descendants (`roof` ← `roof-segment` ← cutting accessories; `stair` ←
 * `stair-segment`). An edit, gesture or selection on a descendant must release
 * the host from its batch so the stale packed shell never draws over the edit.
 */
const COMPOSITE_HOSTS = new Set(['roof', 'roof-segment', 'stair', 'dormer', 'fence'])
const ROOT_CONTAINERS = new Set(['level', 'building', 'site'])

function hostIdOf(node: AnyNode | undefined): string | null {
  if (!node) return null
  if (isElementNode(node) && node.hostedBy) return node.hostedBy.hostId
  return node.parentId ?? (node as { roofSegmentId?: string }).roofSegmentId ?? null
}

/** Adds composite-shell ancestors of `nodeId` whose geometry depends on it. */
export function addCompositeAncestors(
  nodeId: string,
  nodes: Record<string, AnyNode | undefined>,
  out: Set<string>,
): void {
  if (nodes[nodeId]?.type === 'element-type') {
    for (const node of Object.values(nodes))
      if (isElementNode(node) && node.typeId === nodeId) {
        out.add(node.id)
        addCompositeAncestors(node.id, nodes, out)
      }
    return
  }
  let id = hostIdOf(nodes[nodeId])
  if (!id || id === nodeId) return
  let host = nodes[id]
  if (!host || ROOT_CONTAINERS.has(host.type)) return
  // A wall sits directly under a level, never inside a roof or stair.
  if (host.type === 'wall') {
    const wallParent = host.parentId ? nodes[host.parentId] : undefined
    if (!wallParent || ROOT_CONTAINERS.has(wallParent.type)) return
  }
  let hops = 0
  let seen: Set<string> | null = null
  while (id) {
    host = nodes[id]
    if (!host || ROOT_CONTAINERS.has(host.type)) return
    if ((isElementNode(host) || COMPOSITE_HOSTS.has(host.type)) && batchableConfig(host))
      out.add(id)
    const next = hostIdOf(host)
    if (!next || next === id || next === nodeId) return
    if (++hops > 4) {
      seen ??= new Set<string>([nodeId, id])
      if (seen.has(next)) return
      seen.add(next)
    }
    id = next
  }
}

/** Whether a composite-shell host has any descendant satisfying `busy`. */
export function compositeDescendantsBusy(
  nodeId: string,
  nodes: Record<string, AnyNode | undefined>,
  busy: (descendantId: string) => boolean,
): boolean {
  const node = nodes[nodeId]
  if (!node || !(isElementNode(node) || COMPOSITE_HOSTS.has(node.type))) return false
  if (isElementNode(node)) {
    // The document's host index, not a scan of `nodes`: every element is a composite host, so a
    // scan per candidate made a batch wave quadratic in the scene (seconds at 50k elements).
    for (const child of useScene.document.byHost(nodeId as AnyNodeId))
      if (
        isElementNode(child) &&
        child.hostedBy?.hostId === nodeId &&
        (busy(child.id) || (child.typeId && busy(child.typeId)))
      )
        return true
  }
  const seen = new Set<string>([nodeId])
  const walk = (id: string): boolean => {
    const children = (nodes[id] as { children?: unknown } | undefined)?.children
    if (!Array.isArray(children)) return false
    for (const childId of children) {
      const next = String(childId)
      if (seen.has(next)) continue
      seen.add(next)
      if (busy(next) || walk(next)) return true
    }
    return false
  }
  return walk(nodeId)
}

/** Adds every descendant node's registered Object3D (including grandchildren mounted inside a host's group). */
function addHostedRoots(
  nodeId: string,
  nodes: Record<string, AnyNode | undefined>,
  out: Set<Object3D>,
  seen = new Set<string>(),
): void {
  if (seen.has(nodeId)) return
  seen.add(nodeId)
  const children = (nodes[nodeId] as { children?: unknown } | undefined)?.children
  if (!Array.isArray(children)) return
  for (const childId of children) {
    const id = String(childId)
    const childGroup = sceneRegistry.nodes.get(id)
    if (childGroup) out.add(childGroup)
    addHostedRoots(id, nodes, out, seen)
  }
}

/** Adds every batchable node carried by `nodeId` (its descendants, at any depth) to `out`. */
export function addBatchableDescendants(
  nodeId: string,
  nodes: Record<string, AnyNode | undefined>,
  out: Set<string>,
): void {
  const children = (nodes[nodeId] as { children?: unknown } | undefined)?.children
  if (!Array.isArray(children)) return
  for (const childId of children) {
    const id = String(childId)
    if (batchableConfig(nodes[id])) out.add(id)
    addBatchableDescendants(id, nodes, out)
  }
}

export function collectBatchCandidate(
  nodeId: string,
  options?: { ignoreBatchedHold?: boolean },
): BatchCandidate | null {
  const nodes = useScene.getState().nodes
  const node = nodes[nodeId as AnyNodeId]
  const batchable = batchableConfig(node)
  if (!node || !batchable || node.visible === false) return null

  const levelId = resolveLevelId(node, batchable, nodes)
  if (!levelId) return null
  if (
    batchable.excluded?.(node) ||
    isSlotPaintPreviewActive(nodeId) ||
    isLegacyIntentFollowerPreviewActive(nodeId)
  )
    return null

  const group = sceneRegistry.nodes.get(nodeId)
  if (!group) return null
  if (batchable.settled && !batchable.settled(group.userData)) return null

  // A live override on the node (or, for hosted openings, on the host wall)
  // means an in-flight gesture: transforms are moving under our feet and the
  // commit's dirty mark has not landed yet.
  const overrides = useLiveNodeOverrides.getState()
  const liveTransforms = useLiveTransforms.getState()
  const hasLiveEdit = (id: string) =>
    overrides.get(id as AnyNodeId) !== undefined || liveTransforms.get(id) !== undefined
  if (hasLiveEdit(nodeId)) return null
  if (hostsBusy(nodeId, nodes, hasLiveEdit)) return null
  if (compositeDescendantsBusy(nodeId, nodes, hasLiveEdit)) return null

  const levelRoot = sceneRegistry.nodes.get(levelId)
  if (!levelRoot) return null

  // A node hidden through an intermediate wrapper (e.g. `segments-wrapper` on a
  // deselected stair or roof) must never batch into level space over the merged shell.
  for (let obj: Object3D | null = group; obj && obj !== levelRoot; obj = obj.parent) {
    if (obj.visible === false) return null
  }

  const hostedRoots = new Set<Object3D>()
  addHostedRoots(nodeId, nodes, hostedRoots)

  const meshes: Mesh[] = []
  collectMeshes(group, meshes, hostedRoots, options?.ignoreBatchedHold ?? false)
  if (meshes.length === 0) return null

  levelRoot.updateWorldMatrix(true, false)
  rootInverse.copy(levelRoot.matrixWorld).invert()

  const entries: BatchEntry[] = []
  for (const [meshIndex, mesh] of meshes.entries()) {
    if (mesh.geometry?.userData?.placeholder) continue
    const source = mesh.material as Material | Material[]
    const material = Array.isArray(source)
      ? source.map(getUnhighlightedMaterial)
      : getUnhighlightedMaterial(source)
    // Array materials draw per geometry group — a shape BatchedMesh cannot
    // hold; transparent ones depend on per-object blend ordering (door/window
    // glass keeps its own draw); `material.visible === false` is the
    // selection-hitbox idiom — hitboxes must stay pickable sources, never
    // batch geometry.
    if (Array.isArray(material)) {
      if (!mesh.geometry.userData.plainGroups) continue
      if ((mesh as InstancedMesh).isInstancedMesh) continue
      // A source is hidden as a whole; translucent and invisible slots keep their own draw.
      if (material.some((value) => !value || value.transparent || !value.visible)) continue
      mesh.updateWorldMatrix(true, false)
      const matrixInLevel = new Matrix4().multiplyMatrices(rootInverse, mesh.matrixWorld)
      for (const [index, geometry] of splitGroupedGeometry(mesh.geometry)) {
        if (!material[index]) continue
        entries.push({
          nodeId,
          subId: mesh.userData.subId,
          levelId,
          mesh,
          geometry,
          material: material[index]!,
          castShadow: mesh.castShadow,
          receiveShadow: mesh.receiveShadow,
          matrixInLevel,
        })
      }
      continue
    }
    if (!material || material.transparent === true || material.visible === false) continue
    if (!mesh.geometry?.getAttribute('position')) continue
    // A rigid batch matrix cannot preserve skinning or morph targets.
    if (
      (mesh as SkinnedMesh).isSkinnedMesh ||
      Object.keys(mesh.geometry.morphAttributes).length > 0
    )
      continue

    mesh.updateWorldMatrix(true, false)
    const inLevel = new Matrix4().multiplyMatrices(rootInverse, mesh.matrixWorld)
    const entry = (
      matrixInLevel: Matrix4,
      subId = mesh.userData.subId as string | undefined,
    ): BatchEntry => ({
      subId,
      nodeId,
      levelId,
      allocationKey: batchable.batchKey?.(node, meshIndex),
      mesh,
      geometry: mesh.geometry,
      material,
      castShadow: mesh.castShadow,
      receiveShadow: mesh.receiveShadow,
      matrixInLevel,
    })
    const instanced = mesh as InstancedMesh
    if (instanced.isInstancedMesh) {
      // Per-copy colours have no place in a batch: such a mesh draws itself.
      if (instanced.instanceColor) continue
      // Each copy joins as its own instance of the one packed geometry.
      for (let i = 0; i < instanced.count; i++) {
        instanced.getMatrixAt(i, instanceMatrix)
        entries.push(
          entry(
            new Matrix4().multiplyMatrices(inLevel, instanceMatrix),
            instanced.userData.instanceKeys?.[i],
          ),
        )
      }
      continue
    }
    entries.push(entry(inLevel))
  }
  if (entries.length === 0) return null

  return { nodeId, levelId, entries }
}

export function hideBatchedNode(candidate: BatchCandidate): void {
  // An instanced mesh contributes one entry per copy.
  const meshes = [...new Set(candidate.entries.map((entry) => entry.mesh))]
  for (const mesh of meshes) hideFromScene(mesh, 'batched')
  hiddenMeshesByNode.set(candidate.nodeId, meshes)
}

/** Updates `'batched'` holds when an unchanged rebuild swapped source mesh objects. */
export function syncBatchedMeshHolds(candidate: BatchCandidate): void {
  const nextMeshes = [...new Set(candidate.entries.map((entry) => entry.mesh))]
  const nextSet = new Set(nextMeshes)
  const previous = hiddenMeshesByNode.get(candidate.nodeId)
  if (previous) {
    for (const mesh of previous) {
      if (!nextSet.has(mesh)) showInScene(mesh, 'batched')
    }
  }
  for (const mesh of nextMeshes) hideFromScene(mesh, 'batched')
  hiddenMeshesByNode.set(candidate.nodeId, nextMeshes)
}

/**
 * Belt-and-braces reveal: drops the 'batched' hold from EVERY mesh under
 * every level root. Per-node reveals track the meshes they hid, but a system
 * can rebuild a node's children while it is batched (swapping the tracked
 * refs), and a stale ref means a mesh stays off the scene layer — which the
 * GLB exporter prunes. `showInScene` is a no-op on unheld meshes, so the
 * sweep is safe; it runs only on the rare release-everything paths (capture,
 * appearance switches, isolation).
 */
export function revealAllBatchedHolds(): void {
  for (const levelId of sceneRegistry.byType.level ?? []) {
    const root = sceneRegistry.nodes.get(levelId)
    root?.traverse((child) => {
      if ((child as Mesh).isMesh) showInScene(child, 'batched')
    })
  }
  hiddenMeshesByNode.clear()
}

export function revealBatchedNode(nodeId: string): void {
  const meshes = hiddenMeshesByNode.get(nodeId)
  if (!meshes) return
  for (const mesh of meshes) showInScene(mesh, 'batched')
  hiddenMeshesByNode.delete(nodeId)
}

/**
 * Nodes the viewer is lighting up — plus nodes whose host is lit or
 * mid-gesture: a dragged wall carries its doors, a moved cabinet run its
 * modules, through live overrides and transforms, and a batched copy would
 * stay behind until commit.
 */
export function collectTintedNodes(nodeIds: ReadonlySet<string>): Set<string> {
  const viewer = useViewer.getState()
  const lit = new Set<string>()
  for (const id of viewer.selection.selectedIds) lit.add(id)
  for (const id of viewer.previewSelectedIds) lit.add(id)
  for (const id of viewer.externalSelectedIds) lit.add(id)
  if (viewer.hoveredId) lit.add(viewer.hoveredId)
  for (const id of getLegacyIntentFollowerPreviewIds()) lit.add(id)
  const overrides = useLiveNodeOverrides.getState()
  const liveTransforms = useLiveTransforms.getState()
  const tinted = new Set<string>()
  if (lit.size === 0 && overrides.overrides.size === 0 && liveTransforms.transforms.size === 0) {
    return tinted
  }
  const nodes = useScene.getState().nodes
  // Selecting, hovering or dragging a segment or hosted roof accessory keeps
  // its composite parent (`roof`, `roof-segment`, `stair`) out of the batch.
  if (lit.size > 0) {
    for (const id of [...lit]) addCompositeAncestors(id, nodes, lit)
  }
  for (const id of overrides.overrides.keys()) addCompositeAncestors(id, nodes, lit)
  for (const id of liveTransforms.transforms.keys()) addCompositeAncestors(id, nodes, lit)

  for (const id of lit) if (nodeIds.has(id)) tinted.add(id)

  const busy = (hostId: string) =>
    lit.has(hostId) ||
    overrides.get(hostId as AnyNodeId) !== undefined ||
    liveTransforms.get(hostId) !== undefined
  for (const id of nodeIds) {
    if (!tinted.has(id) && hostsBusy(id, nodes, busy)) tinted.add(id)
  }
  return tinted
}

const mountedBatches = new WeakMap<
  object,
  {
    revision: number
    kinds: ReadonlyMap<string, BatchableConfig>
    ids: ReadonlySet<string>
  }
>()

export function getBatchableNodeIds(): ReadonlySet<string> {
  const nodes = useScene.document.retainedView().nodes
  const kinds = batchableKinds()
  const revision = sceneRegistry.revision
  const previous = mountedBatches.get(nodes)
  if (previous?.revision === revision && previous.kinds === kinds) return previous.ids
  const out = new Set<string>()
  for (const id of sceneRegistry.mounted.keys()) {
    const node = nodes[id as AnyNodeId]
    if (node && kinds.has(node.type)) out.add(id)
  }
  mountedBatches.set(nodes, { revision, kinds, ids: out })
  return out
}
