'use client'

import { type AnyNode, sceneRegistry, useScene } from '@pascal-app/core'
import { isolatedZoneHiddenIds } from '@pascal-app/core/agent-operations'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import type { Object3D } from 'three'
import { compiledRoots, syncCompiledFrames } from '../../lib/compiled-frame-sync'
import { getLayoutRevision, isLayoutObserved } from '../../lib/layer-pass'
import {
  effectiveHeldReasons,
  expandHiddenHostIds,
  heldReasons,
  hideFromScene,
  showInScene,
  syncIsolationBatches,
  temporarilyShowHeld,
  traverseSceneVisibility,
} from '../../lib/scene-visibility'
import useViewer from '../../store/use-viewer'

export type RoomIsolationController = {
  reconcile: (isolatedZoneId: string | null, nodes: Readonly<Record<string, AnyNode>>) => boolean
  restoreAll: () => void
}

export type RoomIsolationControllerOptions = {
  computeHiddenIds?: typeof isolatedZoneHiddenIds
}

function sceneRoot(object: Object3D): Object3D {
  let root = object
  while (root.parent) root = root.parent
  return root
}

/**
 * Imperative reconciler for interactive 3D room isolation (Blender `/` local view).
 *
 * Uses the `'room-isolated'` visibility reason in `scene-visibility.ts` so holds apply uniformly
 * across ordinary meshes, compiled `CompilerStandIn` nodes, and compiled storeys without mutating
 * authored `Object3D.visible` or colliding with solo/paint/capture holds.
 *
 * Semantic membership is cached by `(isolatedZoneId, nodes)` and reconciled separately from
 * mounted-object changes.
 */
export function createRoomIsolationController(
  options: RoomIsolationControllerOptions = {},
): RoomIsolationController {
  const computeHiddenIds = options.computeHiddenIds ?? isolatedZoneHiddenIds

  const heldObjects = new Set<Object3D>()
  const heldLevelIds = new Set<string>()

  let cachedZoneId: string | null = null
  let cachedNodesRef: Readonly<Record<string, AnyNode>> | null = null
  let cachedExpandedHiddenIds = new Set<string>()
  let cachedHiddenLevelIds = new Set<string>()

  let lastReconciledZoneId: string | null = null
  let lastReconciledNodesRef: Readonly<Record<string, AnyNode>> | null = null
  let lastRegistryRevision = -1
  let lastLayoutRevision = -1
  let lastLevelObj: Object3D | undefined
  let lastLevelChildCount = -1

  const clearCache = () => {
    cachedZoneId = null
    cachedNodesRef = null
    cachedExpandedHiddenIds = new Set()
    cachedHiddenLevelIds = new Set()
    lastReconciledZoneId = null
    lastReconciledNodesRef = null
    lastRegistryRevision = -1
    lastLayoutRevision = -1
    lastLevelObj = undefined
    lastLevelChildCount = -1
  }

  const restoreAll = () => {
    const hadLevels = heldLevelIds.size > 0
    const hadHidden = heldObjects.size > 0
    for (const obj of heldObjects) {
      showInScene(obj, 'room-isolated')
    }
    heldObjects.clear()
    heldLevelIds.clear()
    clearCache()
    if (hadHidden) syncIsolationBatches()
    if (hadLevels) syncCompiledFrames()
  }

  const reconcile = (
    isolatedZoneId: string | null,
    nodes: Readonly<Record<string, AnyNode>>,
  ): boolean => {
    if (!isolatedZoneId) {
      const hadHidden = heldObjects.size > 0
      if (hadHidden) restoreAll()
      else clearCache()
      return hadHidden
    }

    const zone = nodes[isolatedZoneId]
    const level = zone?.type === 'zone' && zone.parentId ? nodes[zone.parentId] : undefined
    if (zone?.type !== 'zone' || level?.type !== 'level' || zone.polygon.length < 3) {
      restoreAll()
      if (useViewer.getState().isolatedZoneId === isolatedZoneId) {
        useViewer.getState().setIsolatedZone(null)
      }
      return true
    }

    const semanticChanged = isolatedZoneId !== cachedZoneId || nodes !== cachedNodesRef
    if (semanticChanged) {
      cachedZoneId = isolatedZoneId
      cachedNodesRef = nodes
      const hiddenIds = computeHiddenIds(nodes, level.id, isolatedZoneId)
      cachedExpandedHiddenIds = expandHiddenHostIds(new Set(hiddenIds), nodes)
      cachedHiddenLevelIds = new Set<string>()
      for (const id of cachedExpandedHiddenIds) {
        if (nodes[id]?.type === 'level') cachedHiddenLevelIds.add(id)
      }
    }

    const levelObj = sceneRegistry.nodes.get(level.id)
    const registryRev = sceneRegistry.revision
    const layoutRev = getLayoutRevision()
    const levelChildCount = levelObj ? levelObj.children.length : -1
    const observed = levelObj ? isLayoutObserved(sceneRoot(levelObj)) : false
    const mountedChanged =
      semanticChanged ||
      isolatedZoneId !== lastReconciledZoneId ||
      nodes !== lastReconciledNodesRef ||
      registryRev !== lastRegistryRevision ||
      layoutRev !== lastLayoutRevision ||
      levelObj !== lastLevelObj ||
      levelChildCount !== lastLevelChildCount

    if (observed && !mountedChanged) return false

    lastReconciledZoneId = isolatedZoneId
    lastReconciledNodesRef = nodes
    lastRegistryRevision = registryRev
    lastLayoutRevision = layoutRev
    lastLevelObj = levelObj
    lastLevelChildCount = levelChildCount

    const nextHidden = new Set<Object3D>()
    for (const id of cachedExpandedHiddenIds) {
      const obj = sceneRegistry.nodes.get(id)
      if (!obj) continue
      traverseSceneVisibility(obj, (target) => {
        nextHidden.add(target)
      })
    }

    let changed = false

    for (const obj of [...heldObjects]) {
      if (!nextHidden.has(obj)) {
        showInScene(obj, 'room-isolated')
        heldObjects.delete(obj)
        changed = true
      }
    }

    for (const obj of nextHidden) {
      if (!heldObjects.has(obj) || !heldReasons(obj)?.has('room-isolated')) {
        hideFromScene(obj, 'room-isolated')
        heldObjects.add(obj)
        changed = true
      }
    }

    let levelsChanged = false
    for (const levelId of [...heldLevelIds]) {
      if (!cachedHiddenLevelIds.has(levelId)) {
        heldLevelIds.delete(levelId)
        levelsChanged = true
      }
    }
    for (const levelId of cachedHiddenLevelIds) {
      if (!heldLevelIds.has(levelId)) {
        heldLevelIds.add(levelId)
        levelsChanged = true
      }
    }

    // The copies a batch draws of these objects are not in their subtrees.
    if (changed) syncIsolationBatches()
    if (changed && (levelsChanged || heldLevelIds.size > 0)) {
      syncCompiledFrames()
    }

    return changed
  }

  return { reconcile, restoreAll }
}

/**
 * Lifts manual `/` room isolation across ordinary meshes, compiled stand-ins, registered nodes and
 * the batches that draw them, for one synchronous capture, without mutating
 * `useViewer.isolatedZoneId` or moving the person's camera. The returned function puts it back.
 */
export function temporarilyLiftManualRoomIsolation(scene?: Object3D): () => void {
  const restores: (() => void)[] = []
  const lift = (root: Object3D) => restores.push(temporarilyShowHeld(root, ['room-isolated']))
  if (scene) lift(scene)
  for (const compiledRoot of compiledRoots()) lift(compiledRoot)
  for (const object of sceneRegistry.nodes.values())
    if (effectiveHeldReasons(object)?.has('room-isolated')) lift(object)
  if (restores.length) syncIsolationBatches()
  return () => {
    for (const restore of restores.reverse()) restore()
    syncIsolationBatches()
    syncCompiledFrames()
  }
}

const NO_NODES: Readonly<Record<string, AnyNode>> = {}

export const RoomIsolationSystem = () => {
  const isolatedZoneId = useViewer((state) => state.isolatedZoneId)
  // With no room isolated, an edit of the scene is nothing to this system.
  const nodes = useScene((state) => (isolatedZoneId ? state.nodes : NO_NODES))
  const invalidate = useThree((state) => state.invalidate)
  const controllerRef = useRef<RoomIsolationController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createRoomIsolationController()
  }

  useEffect(() => {
    const changed = controllerRef.current!.reconcile(isolatedZoneId, nodes)
    if (changed) invalidate()
  }, [isolatedZoneId, nodes, invalidate])

  // Priority 6: runs after LevelSystem (5) and ZoneSystem (0).
  useFrame(() => {
    const activeZoneId = useViewer.getState().isolatedZoneId
    if (!activeZoneId) return
    controllerRef.current!.reconcile(activeZoneId, useScene.getState().nodes)
  }, 6)

  useEffect(() => {
    const controller = controllerRef.current!
    return () => {
      controller.restoreAll()
      invalidate()
    }
  }, [invalidate])

  return null
}
