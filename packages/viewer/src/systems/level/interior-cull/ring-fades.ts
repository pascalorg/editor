import { type AnyNode, furnishingOf, sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { ConcentricRingGrid } from '../../../engine/concentric-rings'
import { setRingFadeTier, supportsRingFade } from '../../../lib/daylight/material-hooks'
import { type FadeTier, setRingFadeFrameState } from '../../../lib/ring-dither-fade'
import { traverseSceneVisibility } from '../../../lib/scene-visibility'
import { interiorDecorRoom } from './enclosing-rooms'
import { type CachedItemMetrics, isStandInObject, protectedDraw } from './item-draws'
import { getLevelCullMetadata, type LevelRoom } from './level-metadata'
import { distanceCullSuspendDepth } from './suspension'

export type RingProp = {
  tier: FadeTier
  meshes: THREE.Mesh[]
  metrics: CachedItemMetrics
  room: LevelRoom
}

const _localVec = new THREE.Vector3()
const _localStepMatrix = new THREE.Matrix4()

/** Every drawable of the item must be independently addressable and opaque.
 * Never tag a collective draw, a hosted child or a compiler-owned proxy. */
export function ringProp(
  node: AnyNode,
  root: THREE.Object3D,
  metrics: CachedItemMetrics,
  room: LevelRoom,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  resolvedLevelPosition?: readonly [number, number],
): RingProp | undefined {
  const { children } = node as { children?: unknown[] }
  if (children?.length || furnishingOf(node)?.hung || isStandInObject(root)) return
  // A GLB pivot can be indoors while the actual geometry sits on a terrace.
  // Require the measured center to prove the same room and storey.
  const level = sceneRegistry.nodes.get(levelId)
  const height = getLevelCullMetadata(nodes).heights.get(levelId)
  if (height === undefined || (level && !resolvedLevelPosition)) return
  _localVec.copy(metrics.center)
  let radius = metrics.radius
  if (level) {
    const inverse = _localStepMatrix.copy(level.matrixWorld).invert()
    _localVec.applyMatrix4(inverse)
    radius *= inverse.getMaxScaleOnAxis()
  }
  if (_localVec.y < 0 || _localVec.y > height) return
  const center: [number, number] = [_localVec.x, _localVec.z]
  if (interiorDecorRoom(node, levelId, nodes, center, radius) !== room) return

  // A Float32 position buffer can round an exact 65 cm box down.
  const tier = metrics.maxExtent < Math.fround(0.65) ? 'micro' : 'furniture'
  const meshes: THREE.Mesh[] = []
  let eligible = true
  traverseSceneVisibility(root, (target) => {
    if (protectedDraw(target, node.id)) {
      eligible = false
      return
    }
    const mesh = target as THREE.Mesh
    if (!mesh.isMesh) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    if (materials.some((m) => m.visible && !supportsRingFade(m))) eligible = false
    else if (materials.some((m) => m.visible)) meshes.push(mesh)
  })
  if (eligible && meshes.length) return { tier, meshes, metrics, room }
}

/** The props that fade out by rings of distance, and those a ring has left undrawn. */
export function createRingFades() {
  const rings = new ConcentricRingGrid({ restoreAtFadeEnd: true })
  const ringProps = new Map<string, RingProp>()
  const ringHidden = new Set<string>()
  const ringEye = new THREE.Vector3()
  let ringScale = 1
  let ringsBypassed = true

  const removeRing = (id: string, prop: RingProp) => {
    for (const mesh of prop.meshes) setRingFadeTier(mesh, null)
    rings.unregister(id)
    ringProps.delete(id)
    ringHidden.delete(id)
  }

  const updateRingFrame = (pos: THREE.Vector3, radiusScale: number, bypass = ringsBypassed) => {
    if (!distanceCullSuspendDepth) {
      ringEye.copy(pos)
      ringScale = radiusScale
      ringsBypassed = bypass
    }
    const cameraPos = pos.toArray()
    const delta = rings.updateCamera(cameraPos, {
      radiusScale,
      bypass: bypass || distanceCullSuspendDepth > 0,
    })
    setRingFadeFrameState({ cameraPos, ...delta.radii })
    for (const id of delta.enteredIds) ringHidden.delete(id)
    for (const id of delta.exitedIds) ringHidden.add(id)
    return delta.enteredIds.length + delta.exitedIds.length > 0
  }

  return {
    hidden: ringHidden as ReadonlySet<string>,
    eye: ringEye,
    get scale() {
      return ringScale
    },
    get size() {
      return ringProps.size
    },
    update: updateRingFrame,
    reconcile(nextRings: ReadonlyMap<string, RingProp>) {
      // Keep a registration across view changes. Reconcile only lost or changed
      // proofs, including selection, new geometry, moved hosts and material swaps.
      for (const [id, prop] of ringProps) {
        if (nextRings.get(id) !== prop) removeRing(id, prop)
      }
      for (const [id, prop] of nextRings) {
        if (ringProps.has(id)) continue
        const { tier, meshes, metrics } = prop
        rings.register({ id, tier, center: metrics.center.toArray(), radius: metrics.radius })
        ringProps.set(id, prop)
        ringHidden.add(id) // New grid entries start unsubmitted.
        for (const mesh of meshes) setRingFadeTier(mesh, tier)
      }
    },
    clear() {
      for (const [id, prop] of ringProps) removeRing(id, prop)
    },
    suspend() {
      if (ringProps.size) updateRingFrame(ringEye, ringScale, true)
    },
    resume() {
      if (ringProps.size) updateRingFrame(ringEye, ringScale)
    },
  }
}

export type RingFades = ReturnType<typeof createRingFades>
