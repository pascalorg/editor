import type { ResolvedLinkedLevelPrototype } from '@pascal-app/core'
import * as THREE from 'three'
import { LinkedVisual } from '../../../lib/linked-visual-group'
import { applyShadowOnly } from '../../../lib/shadow-only'
import { linkedCullGates } from '../interior-cull/suspension'
import { bumpManagedLinkedProxy, clearManagedLinkedProxy } from '../linked-proxy-versions'
import { removeStoreySource } from '../linked-shadow-casters'
import { shadowOnlyLevels } from '../shadow-only-levels'
import { borrowedSubsets, cloneLightweightMesh, disposeProxyOwnedResources } from './proxy-mesh'
import type {
  CollectedDrawable,
  DetailGate,
  LinkedLevelSyncState,
  PrototypeSnapshot,
} from './types'

const LINKED_PROXY_NAME = 'linked-level-proxy'
const STRUCTURE_GROUP_NAME = 'linked-level-structure'
const FURNITURE_GROUP_NAME = 'linked-level-furniture'

export const structureDetails = new WeakMap<THREE.Group, DetailGate[]>()
export const localDetails = new WeakMap<THREE.Group, (DetailGate & { mesh: THREE.Mesh })[]>()

// Keep the single-cluster path free of extra scene nodes.
export const clusterGroups = new WeakMap<THREE.Group, Map<string, THREE.Group>>()

export function furnitureBranch(root: THREE.Group, key: string) {
  return clusterGroups.get(root)?.get(key) ?? root
}

export function populateProxyGroups(
  drawables: readonly CollectedDrawable[],
  structureGroup: THREE.Group,
  furnitureGroup: THREE.Group,
): void {
  for (const item of drawables) {
    const wrapper = cloneLightweightMesh(item.source, item.baseMask)
    const subset = item.subset
    if (subset) {
      // Share one immutable filtered geometry across the physical copies. Keep
      // bounds, group order, palette and face indices for sorting and picking.
      if (!subset.geometry) {
        const geometry = item.source.geometry.clone()
        geometry.groups = geometry.groups.filter((group) =>
          subset.indices.has(group.materialIndex ?? 0),
        )
        subset.geometry = geometry
      }
      wrapper.geometry = subset.geometry
      subset.users++
      borrowedSubsets.set(wrapper, subset)
    }
    wrapper.matrixAutoUpdate = false
    wrapper.matrix.fromArray(item.matrixElements)
    wrapper.matrix.decompose(wrapper.position, wrapper.quaternion, wrapper.scale)
    if (item.furnitureKey) {
      wrapper.userData.linkedFurnitureProxy = true
      furnitureBranch(furnitureGroup, item.furnitureKey).add(wrapper)
    } else {
      structureGroup.add(wrapper)
      if (item.detail) {
        const details = localDetails.get(structureGroup) ?? []
        details.push({ visible: true, detail: item.detail, mesh: wrapper })
        localDetails.set(structureGroup, details)
      }
    }
  }
}

function findProxyRoot(levelObj: THREE.Object3D): THREE.Group | null {
  for (const child of levelObj.children) {
    if (child.name === LINKED_PROXY_NAME && child.userData?.linkedLevelProxy) {
      return child as THREE.Group
    }
  }
  return null
}

/** The proxy subtree one physical floor holds now, whole or in part. */
export function findProxyTree(levelObj: THREE.Object3D) {
  const proxyRoot = findProxyRoot(levelObj)
  const structureGroup = proxyRoot?.children.find((child) => child.name === STRUCTURE_GROUP_NAME) as
    | THREE.Group
    | undefined
  const furnitureGroup = proxyRoot?.children.find((child) => child.name === FURNITURE_GROUP_NAME) as
    | THREE.Group
    | undefined
  return { proxyRoot, structureGroup, furnitureGroup }
}

function clearGroupChildren(group: THREE.Group): void {
  // Never dispose shared BufferGeometry / Material / BatchedMesh matrix textures owned by the prototype.
  disposeProxyOwnedResources(group)
  for (const child of [...group.children]) {
    child.removeFromParent()
  }
}

/** Refills the proxy subtree of one physical floor. Visuals whose source is still there stay mounted. */
export function rebuildProxyTree({
  levelId,
  levelObj,
  resolved,
  prototypeBaseY,
  snapshot,
  drawables,
  wake,
}: {
  levelId: string
  levelObj: THREE.Object3D
  resolved: ResolvedLinkedLevelPrototype
  prototypeBaseY: number
  snapshot: PrototypeSnapshot
  drawables: readonly CollectedDrawable[]
  wake?: () => void
}) {
  const { prototype, rotationDeg, mirrorAxis } = resolved
  let { proxyRoot, structureGroup, furnitureGroup } = findProxyTree(levelObj)
  const visuals = new Map<string, LinkedVisual>()
  if (!proxyRoot) {
    proxyRoot = new THREE.Group()
    proxyRoot.name = LINKED_PROXY_NAME
    proxyRoot.userData.linkedLevelProxy = true
    structureGroup = new THREE.Group()
    structureGroup.name = STRUCTURE_GROUP_NAME
    furnitureGroup = new THREE.Group()
    furnitureGroup.name = FURNITURE_GROUP_NAME
    furnitureGroup.userData.linkedFurnitureProxy = true
    proxyRoot.add(structureGroup)
    proxyRoot.add(furnitureGroup)
    levelObj.add(proxyRoot)
  } else {
    if (!structureGroup) {
      structureGroup = new THREE.Group()
      structureGroup.name = STRUCTURE_GROUP_NAME
      proxyRoot.add(structureGroup)
    }
    if (!furnitureGroup) {
      furnitureGroup = new THREE.Group()
      furnitureGroup.name = FURNITURE_GROUP_NAME
      furnitureGroup.userData.linkedFurnitureProxy = true
      proxyRoot.add(furnitureGroup)
    }
    const branches = clusterGroups.get(furnitureGroup)?.values() ?? [furnitureGroup]
    for (const branch of [structureGroup, ...branches])
      for (const child of [...branch.children]) {
        if (child instanceof LinkedVisual) {
          visuals.set(child.userData.sourceKey, child)
          child.removeFromParent()
        }
      }
    localDetails.delete(structureGroup)
    structureDetails.delete(structureGroup)
    removeStoreySource(structureGroup)
    clearGroupChildren(structureGroup)
    clearGroupChildren(furnitureGroup)
  }

  proxyRoot.position.set(0, 0, 0)
  proxyRoot.rotation.set(0, THREE.MathUtils.degToRad(rotationDeg), 0)
  proxyRoot.scale.set(mirrorAxis === 'x' ? -1 : 1, 1, mirrorAxis === 'z' ? -1 : 1)
  proxyRoot.userData.prototypeLevelId = prototype.id
  proxyRoot.userData.prototypeBaseY = prototypeBaseY
  proxyRoot.updateMatrix()

  clusterGroups.delete(furnitureGroup)
  if (snapshot.furniture.size > 1) {
    const clusters = new Map<string, THREE.Group>()
    for (const key of snapshot.furniture.keys()) {
      const cluster = new THREE.Group()
      furnitureGroup.add(cluster)
      clusters.set(key, cluster)
    }
    clusterGroups.set(furnitureGroup, clusters)
  }
  furnitureGroup.visible = true
  populateProxyGroups(drawables, structureGroup, furnitureGroup)
  for (const { key, source, matrix, furnitureKey } of snapshot.sources) {
    const targetProxy = proxyRoot
    const copy =
      visuals.get(key) ??
      new LinkedVisual(source, (root) => {
        if (shadowOnlyLevels.has(levelObj)) applyShadowOnly(root)
        if (targetProxy) bumpManagedLinkedProxy(targetProxy)
        // A camera-driven sidecar swap keeps the same caster owner.
        wake?.()
      })
    visuals.delete(key)
    copy.setSource(source)
    copy.userData.sourceKey = key
    copy.userData.physicalLevelId = levelId
    copy.userData.templateNodeId = source.templateNodeId
    matrix.decompose(copy.position, copy.quaternion, copy.scale)
    const destination = furnitureKey
      ? furnitureBranch(furnitureGroup, furnitureKey)
      : structureGroup
    destination.add(copy)
  }

  for (const removed of visuals.values()) removed.dispose()
  if (shadowOnlyLevels.has(levelObj)) {
    applyShadowOnly(proxyRoot)
  }

  proxyRoot.updateWorldMatrix(true, true)
  return { proxyRoot, structureGroup, furnitureGroup }
}

export function releaseTrackedProxy(
  syncState: LinkedLevelSyncState,
  levelId: string,
  levelObj?: THREE.Object3D | null,
): boolean {
  const tracked = syncState.proxyRoots.get(levelId) ?? (levelObj ? findProxyRoot(levelObj) : null)
  syncState.proxyRoots.delete(levelId)
  syncState.signatures.delete(levelId)
  syncState.levels.delete(levelId)
  if (!tracked) return false
  if (tracked.parent) linkedCullGates.delete(tracked.parent)
  clearManagedLinkedProxy(tracked)
  disposeProxyOwnedResources(tracked)
  tracked.removeFromParent()
  return true
}
