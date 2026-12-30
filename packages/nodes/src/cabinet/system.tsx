'use client'

import { type AnyNodeId, getDrawnNode, type SceneApi, sceneRegistry } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useRef } from 'react'
import type { BufferAttribute, Material, Mesh, Object3D } from 'three'
import { poseCabinetMovingParts } from './animation'
import { type CooktopFlameSeed, updateCooktopFlameTube } from './cooktop-flame'
import {
  bumpCabinetRunsNear,
  type CabinetRunFootprint,
  cabinetAdjacencyRevision,
  cabinetRunFootprint,
  cabinetRunNeighborSignature,
} from './definition.render'
import { collectCabinetFlameObjects } from './flame-index'

function materialWithOpacity(material: Material | Material[] | undefined): Material | null {
  if (!material) return null
  return Array.isArray(material) ? (material[0] ?? null) : material
}

export function animateCabinetFlames(
  objects: Object3D[],
  elapsedTime: number,
  updateTubes: boolean,
) {
  for (const obj of objects) {
    const jet = obj.userData.cabinetFlameJet as
      | { seed: CooktopFlameSeed; burnerR: number }
      | undefined
    if (jet) {
      if (!updateTubes) continue
      const mesh = obj as Mesh
      const position = mesh.geometry.getAttribute('position') as BufferAttribute
      updateCooktopFlameTube(position.array as Float32Array, elapsedTime, jet.seed, jet.burnerR)
      position.needsUpdate = true
      continue
    }

    const pulse = obj.userData.cabinetFlamePulse as
      | { phase: number; amplitude: number; base: number }
      | undefined
    if (pulse) {
      obj.scale.setScalar(pulse.base + pulse.amplitude * Math.sin(elapsedTime * 2 + pulse.phase))
    }

    const materialPulse = obj.userData.cabinetFlameMaterialPulse as
      | { phase: number; amplitude: number; base: number }
      | undefined
    if (!materialPulse) continue
    const material = materialWithOpacity((obj as { material?: Material | Material[] }).material)
    if (!material || !('opacity' in material) || material.userData?.__pascalCachedMaterial) continue
    material.opacity =
      materialPulse.base +
      materialPulse.amplitude * Math.sin(elapsedTime * 2.3 + materialPulse.phase)
  }
}

/**
 * Poses door hinges / drawer slides stamped with `userData.cabinetPose`
 * directly, so `operationState` changes never trigger a geometry rebuild
 * (it is deliberately absent from the cabinet `geometryKey`s). Builders
 * still bake the current pose at build time; this system only acts when
 * the value drifts from what the mounted group last showed.
 */
const CabinetAnimationSystem = ({ sceneApi }: { sceneApi: SceneApi }) => {
  const appliedRef = useRef(new Map<string, number>())
  const lastTubeUpdateRef = useRef(0)
  const flameObjectsRef = useRef(
    new Map<string, { root: Object3D; children: Object3D[]; objects: Object3D[] }>(),
  )
  // Last-seen neighbor-affecting signature per run. A run whose countertop
  // overhang trims against sibling runs never sees a neighbor's move in its
  // own geometryKey, so when a run's signature changes here we bump the
  // adjacency revision on nearby siblings to re-key them.
  const neighborSignaturesRef = useRef(
    new Map<string, { signature: string; footprint: CabinetRunFootprint; revision: unknown }>(),
  )

  useFrame(({ clock }) => {
    const applied = appliedRef.current
    const nodes = sceneApi.nodes()

    const signatures = neighborSignaturesRef.current
    const changedFootprints: CabinetRunFootprint[] = []
    const changedIds = new Set<string>()
    const refreshed = new Set<string>()
    const seenRunIds = new Set<string>()
    for (const id of sceneRegistry.byType.cabinet ?? []) {
      const run = nodes[id as AnyNodeId]
      if (run?.type !== 'cabinet') continue
      seenRunIds.add(id)
      const signature = cabinetRunNeighborSignature(run, nodes)
      const previous = signatures.get(id)
      const revision = cabinetAdjacencyRevision(run.metadata)
      // Placement and replay already re-key neighbors in the same edit.
      if (previous && previous.revision !== revision) {
        refreshed.add(id)
        previous.revision = revision
      }
      if (previous?.signature === signature) continue
      const footprint = cabinetRunFootprint(run, nodes)
      signatures.set(id, { signature, footprint, revision })
      // First sighting is initial mount/load — every run rebuilds then anyway.
      if (!previous) continue
      changedIds.add(id)
      changedFootprints.push(previous.footprint, footprint)
    }
    for (const id of signatures.keys()) {
      if (seenRunIds.has(id)) continue
      const removed = signatures.get(id)!
      signatures.delete(id)
      changedFootprints.push(removed.footprint)
    }
    if (changedFootprints.length > 0) {
      const targets = bumpCabinetRunsNear(sceneApi, changedFootprints, changedIds, refreshed)
      // Our own bump must not count as a refresh by the next edit.
      for (const id of targets) {
        const saved = signatures.get(id)
        const run = sceneApi.get(id)
        if (saved && run) saved.revision = cabinetAdjacencyRevision(run.metadata)
      }
    }
    // Throttle the heavy JS flame-tube vertex rebuild to ~30fps; the cheap
    // ring/core/halo pulses stay at the render frame rate.
    const updateTubes = clock.elapsedTime - lastTubeUpdateRef.current >= 1 / 30
    if (updateTubes) lastTubeUpdateRef.current = clock.elapsedTime
    for (const kind of ['cabinet', 'cabinet-module'] as const) {
      for (const id of sceneRegistry.byType[kind]!) {
        const node = nodes[id as AnyNodeId]
        if (!node || (node.type !== 'cabinet' && node.type !== 'cabinet-module')) continue
        // Resolve live overrides so panel-driven open/close animations (which
        // publish transient frames without committing to the store) pose in
        // real time.
        const value = getDrawnNode(node).operationState ?? 0
        const obj = sceneRegistry.nodes.get(id)
        if (!obj) continue
        if (applied.get(id) !== value) {
          poseCabinetMovingParts(obj, value)
          applied.set(id, value)
        }
        let flameEntry = flameObjectsRef.current.get(id)
        const childrenChanged =
          !flameEntry ||
          flameEntry.children.length !== obj.children.length ||
          flameEntry.children.some((child, index) => child !== obj.children[index])
        if (flameEntry?.root !== obj || childrenChanged) {
          flameEntry = {
            root: obj,
            children: [...obj.children],
            objects: collectCabinetFlameObjects(obj),
          }
          flameObjectsRef.current.set(id, flameEntry)
        }
        if (flameEntry.objects.length > 0) {
          animateCabinetFlames(flameEntry.objects, clock.elapsedTime, updateTubes)
        }
      }
    }
    for (const id of flameObjectsRef.current.keys()) {
      if (!sceneRegistry.nodes.has(id)) flameObjectsRef.current.delete(id)
    }
  }, 2)

  return null
}

export default CabinetAnimationSystem
