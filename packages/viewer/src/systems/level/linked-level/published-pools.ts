import type * as THREE from 'three'
import {
  createTemplateBatch,
  geometryUploadBytes,
  rebindTemplateBatch,
} from '../../../engine/compiler/template-batch'
import {
  buildDrawLists,
  compileTemplateParts,
  createTemplateDrawGate,
  templateBucketKey,
} from '../../../engine/compiler/template-pool'
import type { TemplatePool } from '../../../engine/compiler/types'
import { willDrawMoving } from '../../../engine/view-motion'
import { EMITTER_ATTRIBUTE } from '../../../lib/daylight/emitter-table'
import { withSuppressedLayoutRevision } from '../../../lib/layer-pass'
import { applyShadowOnly } from '../../../lib/shadow-only'
import { LinkedShadowCasters, removeStoreySource } from '../linked-shadow-casters'
import { bufferVersion } from '../linked-snapshot-watch'
import { mountTemplateBatches } from '../linked-template-uploads'
import { shadowOnlyLevels } from '../shadow-only-levels'
import { consolidatedTemplate, templateFor } from './prototype-template'
import { furnitureBranch, populateProxyGroups, structureDetails } from './proxy-tree'
import { resourceId } from './resource-ids'
import type {
  DetailGate,
  LinkedGroup,
  LinkedLevelSyncState,
  PublishedGroup,
  TemplateBinding,
} from './types'

export function disposePublished(group: PublishedGroup, successor?: PublishedGroup) {
  const kept = new Set(successor?.batches)
  for (const batch of group.batches) {
    if (kept.has(batch)) continue
    batch.removeFromParent()
    batch.dispose()
  }
  group.casters.retain(kept)
}

// Include attribute identity: a replacement buffer can have the same version
// and even the same cached shape hash. Slot identities and poses are rebound.
function residentKey(pool: TemplatePool, geometry: THREE.BufferGeometry, parent: THREE.Object3D) {
  const first = pool.slots[0]!
  return JSON.stringify([
    templateBucketKey(first),
    parent.matrixWorld.elements,
    first.levelId,
    first.part.key,
    pool.slots.length,
    resourceId(geometry),
    resourceId(geometry.index),
    geometry.index?.version,
    geometry.drawRange,
    Object.entries(geometry.attributes).map(([name, a]) => [
      resourceId(a),
      name === EMITTER_ATTRIBUTE ? 0 : bufferVersion(a),
    ]),
  ])
}

// Compare with the last published matrices in place. Serializing every
// occurrence's sixteen elements made even camera-only frames allocate.
function samePlacements(previous: PublishedGroup, group: LinkedGroup) {
  if (
    previous.version !== group.snapshot.version ||
    previous.placements.length !== group.placements.length
  )
    return false
  for (let i = 0; i < group.placements.length; i++) {
    const { levelId, root, detached } = group.placements[i]!
    const prior = previous.placements[i]!
    if (
      prior.root !== root ||
      prior.levelId !== levelId ||
      !prior.world.equals(root.matrixWorld) ||
      prior.detached?.length !== detached?.length ||
      detached?.some((key, j) => key !== prior.detached?.[j])
    )
      return false
  }
  return true
}

function publishGroup(
  group: LinkedGroup,
  epoch: number,
  previous?: PublishedGroup,
): PublishedGroup {
  const { parent, prototypeId, buildingId, snapshot, placements } = group
  // Private overrides address the uncombined source keys.
  const { parts, bindings } = placements.some((p) => p.detached?.length)
    ? templateFor(snapshot)
    : consolidatedTemplate(snapshot)
  const levels = new Map(placements.map((placement) => [placement.levelId, placement]))
  const patch = compileTemplateParts(
    {
      prototypeId,
      buildingId,
      parts,
      occurrences: placements.map(({ levelId, root, detached }) => ({
        levelId,
        overrides: detached && Object.fromEntries(detached.map((key) => [key, null])),
        worldMatrix: root.matrixWorld.elements,
      })),
    },
    epoch,
  )
  // The resident list is pass-independent. Three tests the physical instances
  // against the current camera at submission, including reflection and shadow passes.
  const draws = buildDrawLists(
    { key: 'resident', passMask: -1 },
    { epoch, viewKey: 'resident' },
    patch,
  )
  const batches: THREE.BatchedMesh[] = []
  const casters = previous?.casters ?? new LinkedShadowCasters(parent)
  const resident = new Map<string, THREE.BatchedMesh>()
  const reused = new Map<THREE.BatchedMesh, TemplatePool>()
  const repeated = new Set<THREE.BufferGeometry>()
  const seen = new Set<THREE.BufferGeometry>()
  for (const pool of draws.pools) {
    const { geometry } = bindings.get(pool.slots[0]!.part.key)!
    if (seen.has(geometry) || pool.slots.length > placements.length) repeated.add(geometry)
    seen.add(geometry)
  }
  // One check per physical branch and one per compiler source slot. Only
  // changed gates fan out to their affected copies, even on a large template.
  type Target = {
    setSlot: ReturnType<typeof createTemplateDrawGate>
    id: number
    branch: Gate
    source?: Gate
  }
  type Gate = { read: () => boolean; visible?: boolean; targets: Target[] }
  const details = new Map<THREE.Group, DetailGate[]>()
  const gates = new Map<THREE.Group | TemplateBinding | DetailGate, Gate>()
  const sources: Gate[] = []
  let sourceCursor = -1
  const gate = (key: THREE.Group | TemplateBinding | DetailGate, read: () => boolean) => {
    let value = gates.get(key)
    if (!value) {
      value = { read, targets: [] }
      gates.set(key, value)
      if ('source' in key && key.source) sources.push(value)
    }
    return value
  }
  try {
    for (const pool of draws.pools) {
      const binding = bindings.get(pool.slots[0]!.part.key)!
      const key = residentKey(pool, binding.geometry, parent)
      const prior = previous?.resident.get(key)
      const batch =
        prior ??
        createTemplateBatch(
          pool,
          binding.geometry,
          binding.material,
          parent.matrixWorld,
          // A cutaway otherwise uploads the pool copy, then uploads the same
          // prototype buffer again when the original floor first comes into view.
          binding.borrow &&
            (binding.shared ||
              repeated.has(binding.geometry) ||
              geometryUploadBytes(binding.geometry) >= 64 * 1024),
        )
      if (prior) reused.set(batch, pool)
      resident.set(key, batch)
      batches.push(batch)
      casters.bind(batch, pool, (slot) => {
        const { source, sourceSlot } = bindings.get(pool.slots[slot]!.part.key)!
        return !source || source.getVisibleAt(sourceSlot!)
      })
      const furniture = pool.slots[0]!.part.furniture
      if (furniture) batch.userData.linkedFurnitureProxy = true
      const setSlot = createTemplateDrawGate(
        batch,
        furniture
          ? (visible) => {
              if (batch.visible !== visible)
                withSuppressedLayoutRevision(() => {
                  batch.visible = visible
                })
            }
          : undefined,
      )
      for (const [id, slot] of pool.slots.entries()) {
        const placement = levels.get(slot.levelId)!
        const binding = bindings.get(slot.part.key)!
        const group = binding.furnitureKey
          ? furnitureBranch(placement.furniture, binding.furnitureKey)
          : placement.structure
        const detail = binding.detail && { visible: true, detail: binding.detail }
        if (detail) {
          const list = details.get(group) ?? []
          list.push(detail)
          details.set(group, list)
        }
        const branch = gate(
          detail ?? group,
          () =>
            !!placement.root.parent?.visible &&
            !shadowOnlyLevels.has(placement.root.parent) &&
            placement.root.visible &&
            group.visible &&
            detail?.visible !== false,
        )
        const source =
          binding.source && gate(binding, () => binding.source!.getVisibleAt(binding.sourceSlot!))
        const target = { setSlot, id, branch, source }
        branch.targets.push(target)
        source?.targets.push(target)
      }
    }
    const updateVisibility = (distanceChanges?: ReadonlySet<THREE.Group | DetailGate>) => {
      let changed = false
      let recast = false
      for (const [key, gate] of gates) {
        const value = gate.read()
        if (value === gate.visible) continue
        gate.visible = value
        recast ||= 'source' in key
        for (const { setSlot, id, branch, source } of gate.targets) {
          const visible = branch.visible === true && source?.visible !== false
          if (!setSlot(id, visible)) continue
          if (!('visible' in key && distanceChanges?.has(key))) changed = true
        }
      }
      casters.sync(recast)
      return changed
    }
    for (const [batch, pool] of reused) rebindTemplateBatch(batch, pool, parent.matrixWorld)
    casters.setStoreys(placements)
    updateVisibility()
    mountTemplateBatches(parent, batches)
    for (const { structure } of placements) {
      const list = details.get(structure)
      if (list) structureDetails.set(structure, list)
      else structureDetails.delete(structure)
    }
    return {
      version: snapshot.version,
      registryVersion: snapshot.registryVersion,
      placements: placements.map(({ levelId, root, detached }) => ({
        levelId,
        root,
        detached,
        world: root.matrixWorld.clone(),
      })),
      patch,
      batches,
      casters,
      resident,
      sourceChanged(deadline = Infinity) {
        for (let row = 1; row <= sources.length; row++) {
          sourceCursor = (sourceCursor + 1) % sources.length
          const gate = sources[sourceCursor]!
          if (gate.read() !== gate.visible) return true
          if (row >= 2048 && row % 64 === 0 && performance.now() >= deadline) break
        }
        return false
      },
      updateVisibility,
    }
  } catch (error) {
    for (const batch of batches) {
      if (reused.has(batch)) continue
      batch.removeFromParent()
      batch.dispose()
    }
    casters.retain(new Set())
    throw error
  }
}

/** Publishes the pools whose placements changed and retires those no storey uses any more. */
export function publishGroups(
  syncState: LinkedLevelSyncState,
  groups: ReadonlyMap<string, LinkedGroup>,
  camera: THREE.Camera | null | undefined,
  walkCamera: THREE.Camera | null,
  distanceChanges: ReadonlySet<THREE.Group | DetailGate>,
) {
  let structureChanged = false
  let visibilityChanged = false
  let publications = 0
  let republish = false
  const maxPublications =
    syncState.sliced && !syncState.authoring.requested && camera && willDrawMoving(camera)
      ? 1
      : Infinity
  for (const [key, group] of groups) {
    const previous = syncState.published.get(key)
    if (previous && samePlacements(previous, group)) {
      if (previous.updateVisibility(distanceChanges)) visibilityChanged = true
      continue
    }
    const coversSame =
      !!previous &&
      previous.placements.length === group.placements.length &&
      group.placements.every((p, i) => {
        const prior = previous.placements[i]!
        return prior.root === p.root && prior.levelId === p.levelId
      })
    if (
      coversSame &&
      previous.registryVersion === group.snapshot.registryVersion &&
      publications++ >= maxPublications
    ) {
      republish = true
      continue
    }
    try {
      const next = publishGroup(group, ++syncState.epoch, previous)
      syncState.published.set(key, next)
      // Publication creates pooled detail gates after the culling step. Run that
      // step once with the new gates before reusing a stationary Walk plan.
      if (walkCamera && group.placements.some(({ structure }) => structureDetails.has(structure)))
        republish = true
    } catch (error) {
      // No source was suppressed yet. Restore all omitted draws on this
      // generation, including copies that had reused an existing proxy.
      const omitted = templateFor(group.snapshot).admitted
      for (const { root, structure, furniture } of group.placements) {
        const hidden = removeStoreySource(structure)
        populateProxyGroups(omitted, structure, furniture)
        if (hidden) applyShadowOnly(root)
      }
      group.snapshot.consolidated = undefined
      group.snapshot.template = {
        parts: [],
        bindings: new Map(),
        residual: group.snapshot.drawables,
        admitted: [],
      }
      syncState.published.delete(key)
      console.warn('Linked pool unavailable, using local draws', error)
    }
    if (previous) disposePublished(previous, syncState.published.get(key))
    structureChanged = true
  }
  for (const [key, previous] of syncState.published) {
    if (groups.has(key)) continue
    disposePublished(previous)
    syncState.published.delete(key)
    structureChanged = true
  }
  return { structureChanged, visibilityChanged, republish }
}
