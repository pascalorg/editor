import {
  type AnyNodeId,
  nodeRegistry,
  type Revision,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import * as THREE from 'three'
import { isOpening, openingIds } from '../../../lib/opening-nodes'
import { installedContribution } from '../../../lib/viewer-contribution'
import { createEmptyColliderMesh, disposeColliderMesh, fillColliderMesh } from './collider-geometry'
import { colliderSourceRevision } from './collider-invalidation'
import {
  affectsFirstPersonColliderWorld,
  hasDedicatedCollider,
  isColliderVisible,
  isGenericColliderNode,
  type SceneNodes,
} from './collider-nodes'
import { walkColliderRaycast } from './collision-index'
import {
  collectLevelFallbackFloorGeometries,
  collectSiteGroundColliderGeometries,
  collectSiteObstacleGeometries,
} from './ground-colliders'
import { linkedLevelColliderSources } from './linked-level-colliders'
import { collectColliderGeometriesFromNode } from './node-collider-parts'
import { collectOpeningColliderGeometries, hasNoSolid } from './opening-colliders'
import type { WalkWorld } from './walk-world'

export { createColliderMesh } from './collider-geometry'
export { createColliderStream } from './collider-stream'
export {
  buildDoorColliderMeshes,
  buildWindowColliderMesh,
  type DoorColliders,
  isFirstPersonDoorColliderEligible,
  isFirstPersonWindowColliderEligible,
  syncDoorColliderMeshes,
} from './opening-colliders'
export {
  deriveFirstPersonSpawn,
  FIRST_PERSON_SPAWN_EYE_HEIGHT,
  type FirstPersonSpawn,
  type WalkWorld,
  withinWalkCoverage,
} from './walk-world'

/** The whole scene at once, for a host that has no frames to stream cells in. */
export type FirstPersonColliderWorld = WalkWorld & {
  /** The document it was read from. */
  revision: Revision
  /** The house and the ground. A ray cast at it meets the openings too. */
  mesh: THREE.Mesh
  /** The doors and windows, as they stood when they were last read. */
  openings: THREE.Mesh
  /** Reads the doors and windows again, after one of them moved. The rest of the house stands. */
  refreshOpenings: () => void
}

function staticColliderNodeIds(nodes: SceneNodes) {
  const nodeIds = new Set<string>()

  for (const nodeId of sceneRegistry.nodes.keys()) {
    const node = nodes[nodeId as AnyNodeId]
    if (!node || !isGenericColliderNode(node) || isOpening(node)) continue
    if (hasNoSolid(node)) continue
    nodeIds.add(nodeId)
  }

  return nodeIds
}

function collectHouseGeometries(nodes: SceneNodes) {
  const geometries: THREE.BufferGeometry[] = []
  const visitedMeshes = new WeakSet<THREE.Object3D>()
  const nodeIds = staticColliderNodeIds(nodes)
  const registeredRoots = new Set(sceneRegistry.nodes.values())
  const boundaries = new Set<THREE.Object3D>()
  const openings = new Set(openingIds)
  for (const [id, root] of sceneRegistry.nodes) {
    const node = nodes[id as AnyNodeId]
    if (
      nodeIds.has(id) ||
      openings.has(id) ||
      (node && (node.visible === false || hasDedicatedCollider(node)))
    ) {
      boundaries.add(root)
    }
  }

  for (const nodeId of nodeIds) {
    const node = nodes[nodeId as AnyNodeId]
    if (!node) continue

    const root = sceneRegistry.nodes.get(nodeId)
    if (!root) continue

    if (!isColliderVisible(node, nodes)) continue
    // Legacy standalone parts can have an anonymous edit wrapper and no document parent.
    if (!node.parentId && root.parent && !registeredRoots.has(root.parent) && !root.parent.visible)
      continue

    root.updateWorldMatrix(true, true)
    const furnish = nodeRegistry.forNode(node)?.category === 'furnish'
    const excluded = installedContribution(node)?.excludedColliderMeshes
    geometries.push(
      ...collectColliderGeometriesFromNode(root, furnish, visitedMeshes, boundaries, excluded),
    )
  }

  for (const source of linkedLevelColliderSources(nodes, boundaries)) {
    geometries.push(...source.build())
  }
  geometries.push(...collectLevelFallbackFloorGeometries(nodes))
  geometries.push(...collectSiteGroundColliderGeometries(nodes))
  geometries.push(...collectSiteObstacleGeometries(nodes))
  return geometries
}

export function buildFirstPersonColliderWorldFromRegistry(): FirstPersonColliderWorld | null {
  const revision = useScene.document.revision()
  const { nodes } = useScene.getState()
  const mesh = createEmptyColliderMesh()
  const openings = createEmptyColliderMesh()
  const readOpenings = () => fillColliderMesh(openings, collectOpeningColliderGeometries())
  fillColliderMesh(mesh, collectHouseGeometries(nodes))
  readOpenings()
  if (!mesh.visible && !openings.visible) return null

  mesh.raycast = (raycaster, hits) => {
    if (mesh.visible) walkColliderRaycast.call(mesh, raycaster, hits)
    if (openings.visible) openings.raycast(raycaster, hits)
  }

  const bounds = new THREE.Box3()
  for (const { geometry } of [mesh, openings])
    if (geometry.boundingBox) bounds.union(geometry.boundingBox)

  return {
    revision,
    mesh,
    openings,
    bounds,
    refreshOpenings: readOpenings,
    dispose: () => {
      disposeColliderMesh(mesh)
      disposeColliderMesh(openings)
    },
  }
}

type CachedWorld = {
  nodes: SceneNodes
  sourceRevision: number
  registryRevision: number
  dirtySet: Set<AnyNodeId>
  dirtySnapshot: Set<AnyNodeId>
  world: FirstPersonColliderWorld | null
  users: number
  disposal?: ReturnType<typeof setTimeout>
}

let cachedWorld: CachedWorld | undefined
export function acquireFirstPersonColliderWorld() {
  const { nodes, dirtyNodes } = useScene.getState()
  const sourceRevision = colliderSourceRevision
  const colliderDirty = new Set<AnyNodeId>()
  for (const id of dirtyNodes) {
    const node = nodes[id]
    if (node && affectsFirstPersonColliderWorld(node)) colliderDirty.add(id)
  }
  let entry = cachedWorld
  if (
    !entry ||
    entry.nodes !== nodes ||
    entry.sourceRevision !== sourceRevision ||
    entry.registryRevision !== sceneRegistry.revision ||
    entry.dirtySnapshot.size !== colliderDirty.size ||
    Array.from(entry.dirtySnapshot).some((id) => !colliderDirty.has(id))
  ) {
    entry = {
      nodes,
      sourceRevision,
      registryRevision: sceneRegistry.revision,
      dirtySet: dirtyNodes,
      dirtySnapshot: colliderDirty,
      world: buildFirstPersonColliderWorldFromRegistry(),
      users: 0,
    }
    cachedWorld = entry
  } else entry.world?.refreshOpenings() // nothing above tells of a door that has moved
  clearTimeout(entry.disposal)
  entry.users++
  const retained = entry
  let released = false
  return {
    world: retained.world,
    release() {
      if (released) return
      released = true
      if (--retained.users > 0) return
      retained.disposal = setTimeout(() => {
        if (cachedWorld === retained) cachedWorld = undefined
        retained.world?.dispose()
      }, 150)
    },
  }
}
