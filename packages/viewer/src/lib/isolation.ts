'use client'

import type { AnyNodeId } from '@pascal-app/core'
import { sceneRegistry, useScene } from '@pascal-app/core'
import { type Material, type Mesh, MeshBasicMaterial, type Object3D, type Scene } from 'three'
import { CompilerStandIn, traverseCompiled } from '../engine/compiler/stand-in'
import { requestViewerFrame } from './frame-demand'
import { getLayoutRevision, isLayoutObserved } from './layer-pass'
import {
  hideFromScene,
  isIsolationBatch,
  showInScene,
  syncIsolationBatches,
} from './scene-visibility'

let isolatedIds: ReadonlyArray<AnyNodeId> | null = null
let exactMembership = false
let heldObjects = new Set<Object3D>()
let liveScene: Object3D | undefined
let lastLayout = -1
let lastRegistry = -1
let lastDocument: object | undefined
// Snapshot scenes may have no layer pass to report nested insertions.
const watched = new Set<Object3D>()
let lastObserved = false
function invalidateLayout() {
  lastLayout = -1
}
function stopWatching() {
  for (const object of watched) {
    object.removeEventListener('childadded', invalidateLayout)
    object.removeEventListener('childremoved', invalidateLayout)
  }
  watched.clear()
}
let ghostIds: readonly AnyNodeId[] | undefined
let ghosts = new Set<Object3D>()
let ghostMaterial: MeshBasicMaterial | undefined

export function isInspectionContext(object: Object3D) {
  if (ghosts.has(object)) return true
  if (!object.userData.compilerProxy) return false
  const frame = sceneRegistry.nodes.get(object.userData.nodeId)
  return !!frame && ghosts.has(frame)
}
const noop = () => {}

/** True while a subtree is isolated, including before its lazy meshes mount. */
export function isIsolationActive(): boolean {
  return isolatedIds !== null
}

// Ghost materials and subtree presets still require native draws.
export function canFilterIsolationBatches(): boolean {
  return isolatedIds !== null && exactMembership && !ghostIds?.length
}

/** Include synthesized meshes below a selected native root, including hosted openings. */
export function collectIsolationSubtree(ids: ReadonlyArray<string>, exact = false): Set<Object3D> {
  const keep = new Set<Object3D>()
  if (exact) {
    const roots = new Set(sceneRegistry.nodes.values())
    const visit = (object: Object3D) => {
      if (object.userData.compilerProxy) return
      keep.add(object)
      for (const child of object.children) if (!roots.has(child)) visit(child)
    }
    for (const id of ids) {
      const root = sceneRegistry.nodes.get(id)
      if (root) visit(root)
    }
    return keep
  }
  const selected = new Set(ids)
  for (const id of ids) {
    const root = sceneRegistry.nodes.get(id)
    if (root)
      traverseCompiled(
        root,
        (child) => keep.add(child),
        (frame) => keep.add(frame),
      )
  }
  // Compiled frames need not share the island's physical parent tree.
  for (const [id, object] of sceneRegistry.nodes) {
    if (!object.userData.compilerStandIn) continue
    let node = useScene.document.get(id as AnyNodeId)
    while (node) {
      if (selected.has(node.id)) {
        traverseCompiled(
          object,
          (child) => keep.add(child),
          (frame) => keep.add(frame),
        )
        break
      }
      node = node.parentId ? useScene.document.get(node.parentId as AnyNodeId) : undefined
    }
  }
  return keep
}

/**
 * Select native subtrees without mutating the saved scene or cascading visibility
 * through their hosts. The next draw also filters unregistered presentation geometry.
 */
export function applyIsolation(
  ids: ReadonlyArray<AnyNodeId> | null,
  exact = false,
  context?: readonly AnyNodeId[],
): void {
  // An exact filter can have zero matches. Only a null filter restores the scene.
  if (ids == null || (!exact && ids.length === 0)) {
    clearIsolation()
    return
  }
  lastLayout = -1
  ghostIds = context
  exactMembership = exact
  isolatedIds = [...ids]
  lastRegistry = -1
  refreshIsolation()
  requestViewerFrame('isolation')
}

/**
 * Reconcile immediately before viewport or snapshot rendering. Environment, sky,
 * ground and instance batches can live outside sceneRegistry or mount asynchronously.
 * Lights/cameras remain usable; masks do not cascade, so an isolated door can still
 * render under its hidden wall. Only registered batches can filter exact layers per instance.
 * The returned cleanup restores fog after the synchronous draw, before atmosphere
 * owners can change it again. Do not hold this cleanup across async GPU readback.
 */
export function refreshIsolation(scene?: Object3D): () => void {
  if (!isolatedIds) return noop
  const changedScene = scene && scene !== liveScene
  if (scene) liveScene = scene
  const revision = useScene.document.revision()
  // A live layer index observes inserts, removals and mask writes. Registry changes
  // can also reassign ownership without an Object3D moving.
  const observed = !!liveScene && isLayoutObserved(liveScene)
  if (
    changedScene ||
    observed !== lastObserved ||
    lastLayout !== getLayoutRevision() ||
    lastRegistry !== sceneRegistry.revision ||
    lastDocument !== revision
  ) {
    stopWatching()
    lastObserved = observed
    reconcile()
    lastLayout = getLayoutRevision()
    lastRegistry = sceneRegistry.revision
    lastDocument = revision
  }
  const atmosphere = scene as Scene | undefined
  if (!atmosphere?.isScene) return noop
  const { fog, fogNode } = atmosphere
  atmosphere.fog = null
  atmosphere.fogNode = null
  // Use a draw-only override. Never tint an authored material shared with another part.
  const originals = new Map<Mesh, Material | Material[]>()
  if (ghosts.size) {
    for (const o of ghosts) {
      const mesh = o as Mesh
      if (
        !mesh.isMesh ||
        !mesh.visible ||
        !mesh.material ||
        (!Array.isArray(mesh.material) && !mesh.material.visible)
      )
        continue
      originals.set(mesh, mesh.material)
      mesh.material = ghostMaterial!
    }
  }
  return () => {
    for (const [mesh, m] of originals) if (mesh.material === ghostMaterial) mesh.material = m
    atmosphere.fog = fog
    atmosphere.fogNode = fogNode
  }
}

function reconcile() {
  if (!isolatedIds) return
  const keep = collectIsolationSubtree(isolatedIds, exactMembership)
  const nextGhosts = ghostIds?.length
    ? collectIsolationSubtree(ghostIds, true)
    : new Set<Object3D>()
  for (const o of keep) nextGhosts.delete(o)
  for (const o of ghosts) {
    if (o instanceof CompilerStandIn && !nextGhosts.has(o))
      o.compiler.setInspectionMaterial(o.nodeId, null)
  }
  ghosts = nextGhosts
  if (ghosts.size) {
    ghostMaterial ??= new MeshBasicMaterial({
      color: 0x91a6bb,
      transparent: true,
      opacity: 0.115,
      depthWrite: false,
      toneMapped: false,
    })
    for (const o of ghosts) {
      if (o instanceof CompilerStandIn) o.compiler.setInspectionMaterial(o.nodeId, ghostMaterial)
    }
  }
  const filterBatches = canFilterIsolationBatches()
  const visited = new Set<Object3D>()
  const hidden = new Set<Object3D>()
  const visit = (object: Object3D) => {
    if (
      object.userData.compilerRoot ||
      object.userData.compilerPage ||
      object.userData.compilerProxy
    )
      return
    if (visited.has(object)) return
    visited.add(object)
    if (!lastObserved && liveScene && !object.userData.compilerStandIn) {
      watched.add(object)
      object.addEventListener('childadded', invalidateLayout)
      object.addEventListener('childremoved', invalidateLayout)
    }
    const flags = object as Object3D & { isLight?: boolean; isCamera?: boolean }
    if (
      (filterBatches && isIsolationBatch(object)) ||
      keep.has(object) ||
      ghosts.has(object) ||
      flags.isLight ||
      flags.isCamera ||
      (object as { isClippingGroup?: boolean }).isClippingGroup
    )
      return
    hideFromScene(object, 'isolated')
    hidden.add(object)
  }
  if (liveScene) traverseCompiled(liveScene, visit, visit)
  // Also covers not-yet-attached registered roots and imperative callers without a scene.
  for (const object of sceneRegistry.nodes.values())
    if (!visited.has(object)) traverseCompiled(object, visit, visit)
  for (const object of heldObjects) if (!hidden.has(object)) showInScene(object, 'isolated')
  heldObjects = hidden
  if (filterBatches) syncIsolationBatches()
}

/** Restore even detached/unregistered meshes, without undoing solo or batching holds. */
export function clearIsolation(): void {
  stopWatching()
  const wasActive = isolatedIds !== null
  for (const object of heldObjects) showInScene(object, 'isolated')
  heldObjects.clear()
  isolatedIds = null
  liveScene = undefined
  lastDocument = undefined
  for (const o of ghosts) {
    if (o instanceof CompilerStandIn) o.compiler.setInspectionMaterial(o.nodeId, null)
  }
  ghosts.clear()
  ghostIds = undefined
  ghostMaterial?.dispose()
  ghostMaterial = undefined
  if (wasActive) {
    syncIsolationBatches()
    requestViewerFrame('isolation')
  }
}
