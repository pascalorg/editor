import type { DocumentPatch } from '../document/types'
import { equal, nodeFields } from '../document/values'
import type { CollectionId } from '../schema/collections'
import type { SceneMaterialId } from '../schema/scene-material'
import type { AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from './history-control'

export const snapshotPatchDiagnostics = { fullDiffs: 0 }

/** A bounded projection when candidates are known; full diff only at a compatibility boundary. */
export function snapshotPatch(
  before: SceneSnapshot,
  after: SceneSnapshot,
  changedIds?: Iterable<AnyNodeId>,
): DocumentPatch {
  if (!changedIds) snapshotPatchDiagnostics.fullDiffs++
  const patch: DocumentPatch = {
    nodeCreates: [],
    nodeDeletes: [],
    nodeUpdates: [],
    materialChanges: [],
  }
  const orders: NonNullable<DocumentPatch['childOrders']>[number][] = []
  for (const id of changedIds ??
    (new Set([...Object.keys(before.nodes), ...Object.keys(after.nodes)]) as Set<AnyNodeId>)) {
    const a = before.nodes[id],
      b = after.nodes[id]
    if (a === b) continue
    if (!b) {
      if (a) patch.nodeDeletes.push({ node: a, position: -1 })
      continue
    }
    if (!a)
      patch.nodeCreates.push({
        node: { ...b, ...('children' in b ? { children: [] } : {}) },
        position: -1,
      })
    else {
      const change = nodeFields(a, b)
      delete (change.data as Record<string, unknown>).children
      if (Object.keys(change.data).length || change.removeFields.length)
        patch.nodeUpdates.push(change)
    }
    if (
      'children' in b &&
      Array.isArray(b.children) &&
      !equal(a && 'children' in a ? a.children : undefined, b.children)
    )
      orders.push({ id, children: b.children as AnyNodeId[] })
  }
  if (
    !equal(before.familyVersions, after.familyVersions) ||
    !equal(before.quarantine, after.quarantine)
  )
    patch.versions = { familyVersions: after.familyVersions, quarantine: after.quarantine }
  if (orders.length) patch.childOrders = orders
  if (!equal(before.rootNodeIds, after.rootNodeIds)) patch.rootNodeIds = after.rootNodeIds
  for (const key of new Set([...Object.keys(before.materials), ...Object.keys(after.materials)])) {
    const id = key as SceneMaterialId
    if (!equal(before.materials[id], after.materials[id]))
      patch.materialChanges.push({ id, material: after.materials[id] ?? null })
  }
  const collections = [
    ...new Set([...Object.keys(before.collections), ...Object.keys(after.collections)]),
  ].flatMap((key) => {
    const id = key as CollectionId
    return equal(before.collections[id], after.collections[id])
      ? []
      : [{ id, collection: after.collections[id] ?? null }]
  })
  if (collections.length) patch.collectionChanges = collections
  if (
    !equal(before.installedPlugins, after.installedPlugins) ||
    before.hasExplicitPluginInstallState !== after.hasExplicitPluginInstallState
  )
    patch.pluginInstallState = {
      installedPlugins: after.installedPlugins,
      explicit: after.hasExplicitPluginInstallState ?? false,
    }
  return patch
}
export function patchIsEmpty(patch: DocumentPatch) {
  return (
    !patch.nodeCreates.length &&
    !patch.nodeDeletes.length &&
    !patch.nodeUpdates.length &&
    !patch.materialChanges.length &&
    !patch.collectionChanges?.length &&
    !patch.pluginChanges?.length &&
    !patch.versions &&
    !patch.pluginInstallState &&
    !patch.orderChanges?.length &&
    !patch.childOrders?.length &&
    !patch.rootNodeIds
  )
}
