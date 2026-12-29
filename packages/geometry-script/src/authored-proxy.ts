import * as THREE from 'three'
import { dropUndrawnInstances } from './instances'
import { LodRejection } from './lod-rejection'

/**
 * The copy of a `buildLod` result the compiler may move, cut and encode. A hook can return the
 * same cached object for both levels, or change what it returned for the first while building the
 * second, so nothing of the author's is touched or kept: geometry and materials are copied too.
 * Null when the hook answered nothing. Throws a `LodRejection` when the result is no object, or
 * shares one with the canonical build.
 */
export function isolateProxy(
  authored: unknown,
  canonicalObjects: ReadonlySet<THREE.Object3D>,
): THREE.Object3D | null {
  if (authored === null || authored === undefined) return null
  if (!(authored instanceof THREE.Object3D))
    throw new LodRejection('it did not return a THREE.Object3D')
  let shared = false
  authored.traverse((child) => {
    if (canonicalObjects.has(child)) shared = true
  })
  if (shared) throw new LodRejection('it returned an object build() already uses; make a new one')
  const proxy = dropUndrawnInstances(authored.clone())
  const copies = new Map<object, unknown>()
  const copyOf = <T extends { clone(): T }>(value: T): T => {
    if (!copies.has(value)) copies.set(value, value.clone())
    return copies.get(value) as T
  }
  proxy.traverse((child) => {
    const mesh = child as THREE.Mesh
    if (mesh.geometry) mesh.geometry = copyOf(mesh.geometry)
    if (mesh.material)
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map(copyOf)
        : copyOf(mesh.material)
  })
  return proxy
}

export function isFiniteAttribute(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
): boolean {
  if ((attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) {
    const ib = attr as THREE.InterleavedBufferAttribute
    for (let i = 0; i < ib.count; i++) {
      for (let k = 0; k < ib.itemSize; k++) {
        if (!Number.isFinite(ib.getComponent(i, k))) return false
      }
    }
    return true
  }
  if ('isFloat16BufferAttribute' in attr && attr.isFloat16BufferAttribute) {
    const array = (attr as THREE.Float16BufferAttribute).array
    for (let i = 0; i < array.length; i++) {
      if (!Number.isFinite(THREE.DataUtils.fromHalfFloat(array[i]!))) return false
    }
    return true
  }
  const array = (attr as THREE.BufferAttribute).array
  for (let i = 0; i < array.length; i++) {
    if (!Number.isFinite(array[i])) return false
  }
  return true
}

export function hasFiniteMeshData(mesh: THREE.Mesh): boolean {
  for (let i = 0; i < mesh.matrixWorld.elements.length; i++) {
    if (!Number.isFinite(mesh.matrixWorld.elements[i])) return false
  }
  const instanced = mesh as THREE.InstancedMesh
  if (instanced.isInstancedMesh) {
    if (!Number.isInteger(instanced.count) || instanced.count < 0) return false
    const matrices = instanced.instanceMatrix.array
    for (let i = 0; i < instanced.count * 16; i++) {
      if (!Number.isFinite(matrices[i])) return false
    }
    if (instanced.instanceColor && !isFiniteAttribute(instanced.instanceColor)) return false
  }
  const position = mesh.geometry.getAttribute('position')
  if (!position || position.count <= 0) return false
  const { start: drawStart, count: drawCount } = mesh.geometry.drawRange
  if (!Number.isFinite(drawStart) || drawStart < 0 || Number.isNaN(drawCount) || drawCount < 0) {
    return false
  }
  for (const attr of Object.values(mesh.geometry.attributes)) {
    if (!isFiniteAttribute(attr)) return false
  }
  for (const targetAttrs of Object.values(mesh.geometry.morphAttributes)) {
    for (const attr of targetAttrs) {
      if (!isFiniteAttribute(attr)) return false
    }
  }
  if (mesh.morphTargetInfluences) {
    for (const weight of mesh.morphTargetInfluences) {
      if (!Number.isFinite(weight)) return false
    }
  }
  const index = mesh.geometry.index
  if (index) {
    for (let i = 0; i < index.count; i++) {
      const v = index.getX(i)
      if (!Number.isInteger(v) || v < 0 || v >= position.count) return false
    }
  }
  return true
}

export function assertDrawable(meshes: readonly THREE.Mesh[]) {
  if (!meshes.length || !meshes.every(hasFiniteMeshData))
    throw new LodRejection('it has no visible mesh, or one with non-finite or invalid data')
}

/** The slots an authored tier draws. Throws when it is too heavy or unsuited to its level. */
export function authoredTierSlots(
  meshes: readonly THREE.Mesh[],
  level: 1 | 2,
  canonical: { slotIds: ReadonlySet<string>; drawnTriangles: number },
): string[] {
  assertDrawable(meshes)
  const materials = meshes.flatMap((mesh) => [mesh.material].flat())
  const slots = [...new Set(materials.map((material) => material.name.replace(/^slot_/, '')))]
  const unknown = slots.filter((id) => !canonical.slotIds.has(id))
  if (unknown.length)
    throw new LodRejection(`LOD0 has no slot named ${unknown.map((id) => `"${id}"`).join(', ')}`)
  const farUnsuited = (material: THREE.Material) =>
    material.transparent ||
    material.opacity < 1 ||
    material.alphaTest > 0 ||
    Object.values(material).some((value) => value?.isTexture)
  if (level === 2 && (meshes.length !== 1 || materials.some(farUnsuited)))
    throw new LodRejection('it must be one opaque, untextured mesh')
  const triangles = meshes.reduce((n, mesh) => {
    const count = (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position').count) / 3
    const instanced = mesh as THREE.InstancedMesh
    return n + count * (instanced.isInstancedMesh ? instanced.count : 1)
  }, 0)
  const limit = level === 2 ? 48 : Math.floor(0.35 * canonical.drawnTriangles)
  if (triangles > limit) throw new LodRejection({ triangles: { measured: triangles, limit } })
  return slots
}
