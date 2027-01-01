import {
  type AnyNode,
  type AnyNodeId,
  type BatchableConfig,
  getRegistryVersion,
  isElementNode,
  nodeRegistry,
  sceneRegistry,
  shownHosted,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import {
  BATCHED_LAYER,
  canFilterIsolationBatches,
  effectiveHeldReasons,
  getLegacyIntentFollowerPreviewIds,
  isLegacyIntentFollowerPreviewActive,
  linkedVisualSources,
  liveFrameNodes,
  modelLayerMask,
  notifyRoomMaterialsChanged,
  POOLED_LIGHT_LAYER,
  SCENE_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { type InstancedMesh, Matrix4, type Mesh, type Object3D } from 'three'
import { isSlotPaintPreviewActive } from '../slot-paint'
import { mountedStaticParts } from './part-provider'
import { isPrunedLeaf, packSource, pruneLeaf, unpackSource } from './released-registry'
import { isStaticBulb } from './static-meshes'
import type { BatchCandidate, BatchEntry } from './types'
import { watchedBatchable } from './watched'

/** Candidate collection + source hide/reveal for node batching: walks each node's mounted subtree. */

let batchKindsVersion = -1
let batchKinds: ReadonlyMap<string, BatchableConfig> = new Map()

/**
 * Kinds that declare `capabilities.batchable`, re-read when a plugin registers. A kind that does not
 * draws itself, a plugin's too. The compiler draws walls and openings.
 */
export function batchableKinds(): ReadonlyMap<string, BatchableConfig> {
  const version = getRegistryVersion()
  if (version !== batchKindsVersion) {
    const kinds = new Map<string, BatchableConfig>()
    for (const [kind, definition] of nodeRegistry.kindEntries()) {
      const batchable = definition.capabilities?.batchable
      if (batchable) kinds.set(kind, batchable.watched ? watchedBatchable(batchable) : batchable)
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

const harvested = new WeakMap<Mesh, () => void>()
/** Meshes held here: trees and rocks drawn from their own pools hold theirs for the same reason. */
const held = new WeakSet<Mesh>()
function holdSource({ nodeId, mesh, emitter }: BatchEntry) {
  // A harvested handle would otherwise revert to a private per-switch
  // material on seeing the batched hold. Take over until the source returns.
  const managed = RenderCompiler.managedEmitter(mesh)
  if (
    emitter &&
    !managed?.placement &&
    !harvested.has(mesh) &&
    batchableConfig(useScene.getState().nodes[nodeId as AnyNodeId])?.watched
  ) {
    harvested.set(mesh, RenderCompiler.retainLamp(mesh))
    notifyRoomMaterialsChanged(mesh)
  }
  packSource(mesh)
  held.add(mesh)
  // Only the item renderer owns these static leaves. Never hide a registered
  // host, an animated branch, or a plugin object whose visibility it controls.
  // Three raycasts still visit invisible objects on the surface pick layer.
  if (!mesh.visible || mesh.children.length || mesh.layers.mask !== 1 << BATCHED_LAYER) return
  const root = sceneRegistry.nodes.get(nodeId)
  if (root === mesh || root?.userData.itemHasAnimations || !mesh.userData.pascalItemMaterialCapture)
    return
  pruneLeaf(mesh)
}

function releaseSource(mesh: Mesh) {
  const release = harvested.get(mesh)
  if (release) {
    harvested.delete(mesh)
    release()
    notifyRoomMaterialsChanged(mesh)
  }
  held.delete(mesh)
  unpackSource(mesh)
}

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
  const reasons = effectiveHeldReasons(mesh)
  if (!reasons?.size || !(modelLayerMask(mesh) & (1 << SCENE_LAYER))) return false
  // A layer switch can reveal any part of an already packed node. Collect
  // the entire source even when some instances are currently masked out.
  for (const reason of reasons) {
    if (reason === 'batched' && ignoreBatchedHold) continue
    if (reason === 'isolated' && canFilterIsolationBatches()) continue
    // Room isolation has no ghosts: it always hides slice by slice.
    if (reason === 'room-isolated') continue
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
  // A part a capture leaves out is hidden for that picture alone: its batch copy would stay in it.
  if (
    (object.visible === false && !(ignoreBatchedHold && isPrunedLeaf(object))) ||
    hostedRoots.has(object) ||
    object.userData.pascalFenceGateLeaf ||
    object.userData.dynamicPart ||
    ('isGroup' in object && object.renderOrder !== 0) ||
    object.userData.excludeFromCapture ||
    'isLOD' in object ||
    'isClippingGroup' in object
  )
    return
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
 * chain does not reach a level, building or site root or a host is hidden — a hidden host hides its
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
    if (host.type === 'level' || host.type === 'site' || host.type === 'building')
      return { levelId: host.id as string, hosts }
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
  return nodes[chain.levelId]?.type === 'level' &&
    chain.hosts.length === 1 &&
    chain.hosts[0]!.type === 'wall'
    ? chain.levelId
    : null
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
    for (const child of shownHosted(nodeId as AnyNodeId))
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
  const nodes = liveFrameNodes()
  const node = nodes[nodeId as AnyNodeId]
  const batchable = batchableConfig(node)
  if (!node || !batchable || node.visible === false) return null

  const levelId = resolveLevelId(node, batchable, nodes)
  if (!levelId) return null
  const { watched } = batchable
  if (
    (node.type === 'procedural-item' || watched) &&
    useScene.document
      .byKind('level')
      .some((level) => level.type === 'level' && level.instanceOf?.prototypeLevelId === levelId)
  )
    return null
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
  const overrides = useDrawnOverrides.getState()
  const liveTransforms = useDrawnTransforms.getState()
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

  // The harvester moves real plugin lamps onto the pooled layer before the
  // room scan. The batch may publish first, so reserve the same switch path.
  let pooled: boolean | undefined
  const hasPooledLamp = (object: Object3D): boolean => {
    if (hostedRoots.has(object)) return false
    if (
      ('isSpotLight' in object || 'isPointLight' in object) &&
      object.layers.isEnabled(POOLED_LIGHT_LAYER)
    )
      return true
    return object.children.some(hasPooledLamp)
  }
  const entries: BatchEntry[] = []
  for (const [meshIndex, mesh] of meshes.entries()) {
    let linkedVisual: boolean | undefined
    if (node.type === 'item' && (node.source?.manifest.lods || node.asset?.visualLods)) {
      for (let obj = mesh.parent; obj && obj !== levelRoot; obj = obj.parent) {
        if (linkedVisualSources.has(obj)) {
          linkedVisual = true
          break
        }
      }
    }
    const parts = mountedStaticParts(mesh, node.type, watched)
    if (!parts.length) continue
    mesh.updateWorldMatrix(true, false)
    const inLevel = new Matrix4().multiplyMatrices(rootInverse, mesh.matrixWorld)
    if (!Number.isFinite(inLevel.determinant()) || inLevel.determinant() === 0) continue
    let emitter = !!RenderCompiler.managedEmitter(mesh)
    if (!emitter && watched && isStaticBulb(mesh)) {
      pooled ??= hasPooledLamp(group)
      emitter = pooled
    }
    const entry = (
      { geometry, material, partIndex }: (typeof parts)[number],
      matrixInLevel: Matrix4,
      subId = mesh.userData.subId as string | undefined,
    ): BatchEntry => ({
      subId,
      linkedVisual,
      sharedShape: node.type === 'item' && !group.userData.itemHasAnimations,
      emitter,
      partIndex,
      nodeId,
      levelId,
      allocationKey: batchable.batchKey?.(node, meshIndex),
      mesh,
      geometry,
      roomId:
        mesh.userData.roomId ??
        (typeof mesh.userData.slotId === 'string' && mesh.userData.slotId.startsWith('room:')
          ? mesh.userData.slotId
          : undefined),
      renderOrder: mesh.renderOrder,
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
        entries.push({
          ...entry(
            parts[0]!,
            new Matrix4().multiplyMatrices(inLevel, instanceMatrix),
            instanced.userData.instanceKeys?.[i],
          ),
          partIndex: i,
          instanceIndex: i,
        })
      }
      continue
    }
    for (const part of parts) entries.push(entry(part, inLevel))
  }
  if (entries.length === 0) return null

  return { nodeId, levelId, entries }
}

export function hideBatchedNode(candidate: BatchCandidate): void {
  // An instanced mesh contributes one entry per copy.
  const meshes = new Set<Mesh>()
  for (const entry of candidate.entries) {
    if (meshes.has(entry.mesh)) continue
    meshes.add(entry.mesh)
    holdSource(entry)
  }
  hiddenMeshesByNode.set(candidate.nodeId, [...meshes])
}

/** Updates 'batched' holds when an unchanged rebuild swapped source mesh objects. */
export function syncBatchedMeshHolds(candidate: BatchCandidate): void {
  const previous = hiddenMeshesByNode.get(candidate.nodeId)
  if (previous) {
    const next = new Set(candidate.entries.map((entry) => entry.mesh))
    for (const mesh of previous) if (!next.has(mesh)) releaseSource(mesh)
  }
  hideBatchedNode(candidate)
}

/**
 * Belt-and-braces reveal: drops the 'batched' hold this module took from EVERY
 * mesh under every level root. Per-node reveals track the meshes they hid, but a system
 * can rebuild a node's children while it is batched (swapping the tracked
 * refs), and a stale ref means a mesh stays off the scene layer — which the
 * GLB exporter prunes. `showInScene` is a no-op on unheld meshes, so the
 * sweep is safe; it runs only on the rare release-everything paths (capture,
 * appearance switches, isolation).
 */
export function revealAllBatchedHolds(): void {
  for (const levelId of batchRootIds()) {
    const root = sceneRegistry.nodes.get(levelId)
    root?.traverse((child) => {
      if (held.has(child as Mesh)) releaseSource(child as Mesh)
    })
  }
  hiddenMeshesByNode.clear()
}

export function revealBatchedNode(nodeId: string): void {
  const meshes = hiddenMeshesByNode.get(nodeId)
  if (!meshes) return
  for (const mesh of meshes) releaseSource(mesh)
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
  // First-person OutlinerSync renders hovered sources through the secondary outline mask.
  if (viewer.hoveredId) lit.add(viewer.hoveredId)
  for (const id of getLegacyIntentFollowerPreviewIds()) lit.add(id)
  const overrides = useDrawnOverrides.getState()
  const liveTransforms = useDrawnTransforms.getState()
  const tinted = new Set<string>()
  if (lit.size === 0 && overrides.overrides.size === 0 && liveTransforms.transforms.size === 0) {
    return tinted
  }
  const nodes = liveFrameNodes()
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

export function batchRootIds() {
  const ids = ['level', 'building', 'site'].flatMap((kind) => [
    ...(sceneRegistry.byType[kind] ?? []),
  ])
  const roots = new Set(ids.map((id) => sceneRegistry.nodes.get(id)))
  return ids.filter((id) => {
    for (let parent = sceneRegistry.nodes.get(id)?.parent; parent; parent = parent.parent) {
      if (roots.has(parent)) return false
    }
    return true
  })
}
