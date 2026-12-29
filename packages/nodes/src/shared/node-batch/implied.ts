import {
  type AnyNode,
  type AnyNodeDefinition,
  type BatchableConfig,
  itemClipRegistry,
  sceneRegistry,
} from '@pascal-app/core'
import { getUnhighlightedMaterial } from '@pascal-app/viewer'
import {
  type BufferGeometry,
  type InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  Object3D,
  type Quaternion,
  type Vector3,
} from 'three'
import { geometryStamp } from './grouped'
import { materialKey } from './static-meshes'
import type { BatchEntry } from './types'

/**
 * Batching for a plugin kind that declares none. A street light is some thirty-five static meshes,
 * each with its own material instance: fourteen of them are five hundred draws that differ only
 * in where they stand. Such a kind promises nothing about how it changes, so its batch copy is
 * watched instead of trusted: any edit of the node, any move of its root and any change found
 * in its parts hands the node back to its own meshes, and a node that keeps changing with no
 * edit, as an animated one does, is left alone for the session.
 */

/** Node ids the watch gave up on: they change with no edit, like an animation. */
const denied = new Set<string>()

export const impliedBatchable: BatchableConfig = {
  scope: 'level',
  excluded: (node) => itemClipRegistry.has(node.id) || denied.has(node.id),
}

/**
 * A plugin's kind (namespaced `plugin:kind`) that mounts its own React parts and nothing else:
 * no system moves them, no geometry builder or compiler replaces them.
 */
export function impliesBatching(kind: string, definition: AnyNodeDefinition): boolean {
  return (
    kind.includes(':') &&
    !definition.capabilities?.batchable &&
    definition.renderer?.kind === 'parametric' &&
    !definition.system &&
    !definition.geometry &&
    !definition.compiledAsset
  )
}

/** One material per look, owned by the batches: sources mount and unmount with their own. */
const merged = new Map<string, Material>()

/**
 * The material a source part batches under. Parts that look the same share one, whatever
 * instance each mounted; a material that cannot be read field by field stays itself.
 */
export function mergedMaterial(source: Material): Material {
  const key = materialKey(source)
  if (key === source.uuid) return source
  let material = merged.get(key)
  if (!material) {
    material = source.clone()
    merged.set(key, material)
  }
  return material
}

/** A part a batch copy cannot stand for: it draws through hooks of its own. */
export function drawsThroughHooks(mesh: Mesh): boolean {
  return (
    mesh.onBeforeRender !== Object3D.prototype.onBeforeRender ||
    mesh.onAfterRender !== Object3D.prototype.onAfterRender ||
    mesh.customDepthMaterial !== undefined ||
    mesh.customDistanceMaterial !== undefined
  )
}

type WatchedPart = {
  mesh: Mesh
  source: Material | undefined
  material: Material
  geometry: BufferGeometry
  stamp: string
  materialVersion: number
  castShadow: boolean
  receiveShadow: boolean
  renderOrder: number
  matrixInLevel: Matrix4
  /** The copy of an instanced mesh this part stands for, and how many copies it drew at the join. */
  instanceIndex?: number
  instanceCount?: number
}
type Watch = {
  node: AnyNode
  root: Object3D
  parent: Object3D | null
  position: Vector3
  quaternion: Quaternion
  scale: Vector3
  levelRoot: Object3D
  parts: WatchedPart[]
  joinedAt: number
  /** Frames left in which every part is read; afterwards the nodes take turns. */
  closeFrames: number
}

const watches = new Map<string, Watch>()
/** Joins in a row that a node left within its first frames: it moves on its own, like an animation. */
const restless = new Map<string, number>()
/** When a node's parts were last found changed with no edit: a slow motion shows up here. */
const drifts = new Map<string, number[]>()
let turn = 0

const CLOSE_FRAMES = 2
/**
 * A change in the first frames of a join and this soon after it is motion: a join waits out the
 * quiet window after an edit, and the next edit does not land within a few frames of it.
 */
const RESTLESS_MS = 100
const RESTLESS_JOINS = 4
const DRIFT_WINDOW_MS = 20_000
const DRIFTS = 6
const EPSILON = 1e-4

/** The one material a part draws with, unlit; none when it has none or draws with several. */
function sourceMaterial(mesh: Mesh): Material | undefined {
  const material = mesh.material as Material | Material[] | null | undefined
  return !material || Array.isArray(material) ? undefined : getUnhighlightedMaterial(material)
}

export function watchImplied(node: AnyNode, entries: readonly BatchEntry[], now: number): void {
  const nodeId = node.id as string
  const root = sceneRegistry.nodes.get(nodeId)
  const levelRoot = entries[0] && sceneRegistry.nodes.get(entries[0].levelId)
  if (!root || !levelRoot) return
  watches.set(nodeId, {
    node,
    root,
    parent: root.parent,
    position: root.position.clone(),
    quaternion: root.quaternion.clone(),
    scale: root.scale.clone(),
    levelRoot,
    parts: entries.map((entry) => {
      const { geometry } = entry.mesh
      const source = sourceMaterial(entry.mesh)
      return {
        mesh: entry.mesh,
        source,
        materialVersion: source?.version ?? 0,
        castShadow: entry.castShadow,
        receiveShadow: entry.receiveShadow,
        renderOrder: entry.mesh.renderOrder,
        material: entry.material,
        geometry,
        stamp: geometryStamp(geometry),
        matrixInLevel: entry.matrixInLevel,
        instanceIndex: entry.instanceIndex,
        instanceCount:
          entry.instanceIndex === undefined ? undefined : (entry.mesh as InstancedMesh).count,
      }
    }),
    joinedAt: now,
    closeFrames: CLOSE_FRAMES,
  })
}

export function unwatchImplied(nodeId: string): void {
  watches.delete(nodeId)
}

const rootInverse = new Matrix4()
const inLevel = new Matrix4()
const instanceMatrix = new Matrix4()

function partsChanged(watch: Watch): boolean {
  rootInverse.copy(watch.levelRoot.matrixWorld).invert()
  for (const part of watch.parts) {
    let object: Object3D | null = part.mesh
    while (object && object !== watch.root) {
      if (object.visible === false) return true
      object = object.parent
    }
    if (!object) return true
    const source = sourceMaterial(part.mesh)
    if (!source || source !== part.source || mergedMaterial(source) !== part.material) return true
    const { geometry } = part.mesh
    if (
      geometry !== part.geometry ||
      geometryStamp(geometry) !== part.stamp ||
      source.version !== part.materialVersion ||
      part.mesh.castShadow !== part.castShadow ||
      part.mesh.receiveShadow !== part.receiveShadow ||
      part.mesh.renderOrder !== part.renderOrder ||
      drawsThroughHooks(part.mesh)
    )
      return true
    inLevel.multiplyMatrices(rootInverse, part.mesh.matrixWorld)
    if (part.instanceIndex !== undefined) {
      // Each copy joined where it stands: the mesh's place times the copy's own.
      const instanced = part.mesh as InstancedMesh
      if (instanced.count !== part.instanceCount || instanced.instanceColor) return true
      instanced.getMatrixAt(part.instanceIndex, instanceMatrix)
      inLevel.multiply(instanceMatrix)
    }
    const a = inLevel.elements
    const b = part.matrixInLevel.elements
    for (let i = 0; i < 16; i++) if (Math.abs(a[i]! - b[i]!) > EPSILON) return true
  }
  return false
}

/**
 * The watched nodes whose batch copy no longer stands for them, to release this frame: an edited
 * node, a root moved with no edit (a light following its road, a floor lift), or parts found
 * changed. Every node is read closely on its first frames in a batch, then one node a frame.
 */
export function impliedChanges(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  now: number,
): string[] {
  if (!watches.size) return []
  const changed: string[] = []
  const ids = [...watches.keys()]
  const next = ids[turn++ % ids.length]
  for (const [nodeId, watch] of watches) {
    if (nodes[nodeId] !== watch.node) {
      changed.push(nodeId)
      continue
    }
    const { root } = watch
    const moved =
      root.parent !== watch.parent ||
      !root.position.equals(watch.position) ||
      !root.quaternion.equals(watch.quaternion) ||
      !root.scale.equals(watch.scale)
    const fresh = watch.closeFrames > 0
    if (fresh) watch.closeFrames--
    const drifted = !moved && (fresh || nodeId === next) && partsChanged(watch)
    if (!moved && !drifted) {
      if (fresh && !watch.closeFrames) restless.delete(nodeId)
      continue
    }
    changed.push(nodeId)
    if (fresh && now - watch.joinedAt <= RESTLESS_MS) {
      const joins = (restless.get(nodeId) ?? 0) + 1
      restless.set(nodeId, joins)
      if (joins >= RESTLESS_JOINS) denied.add(nodeId)
    } else restless.delete(nodeId)
    if (drifted) {
      const recent = (drifts.get(nodeId) ?? []).filter((at) => now - at <= DRIFT_WINDOW_MS)
      recent.push(now)
      drifts.set(nodeId, recent)
      if (recent.length >= DRIFTS) denied.add(nodeId)
    }
  }
  return changed
}

/** Drops the merged materials no batched part uses any more. */
export function sweepMergedMaterials(): void {
  if (!merged.size) return
  const used = new Set<Material>()
  for (const watch of watches.values()) for (const part of watch.parts) used.add(part.material)
  for (const [key, material] of merged) {
    if (used.has(material)) continue
    material.dispose()
    merged.delete(key)
  }
}

export function resetImplied(): void {
  watches.clear()
  restless.clear()
  drifts.clear()
  denied.clear()
  turn = 0
  sweepMergedMaterials()
}
