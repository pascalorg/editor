import { type GeometryContext, getMaterialPresetByRef } from '@pascal-app/core'
import {
  geometryBufferHash,
  type MaterialSlotDescriptor,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import {
  BackSide,
  Box3,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Euler,
  FrontSide,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  type Object3D,
  Quaternion,
  type Side,
  Vector3,
} from 'three'
import { inspectionTexture } from './inspection-texture'
import { materialCastsShadow } from './material-shadow'
import {
  type ColorPreset,
  createMaterial,
  createMaterialFromPreset,
  createMaterialFromPresetRef,
  createSurfaceRoleMaterial,
  glassMaterial,
  type RenderShading,
  registerMaterialCacheCleanup,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
} from './materials'
import { bindSurfaceDepth, markSurfaceFinish } from './surface-depth'

export interface PlainGeometryAppearance {
  materials?: GeometryContext['materials']
  shading?: RenderShading
  textures?: boolean
  colorPreset?: ColorPreset
  sceneTheme?: string
}

const materialCache = new Map<string, Material>()
registerMaterialCacheCleanup(() => {
  const previous = [...materialCache.values()]
  materialCache.clear()
  return () => {
    for (const material of previous) material.dispose()
  }
})

function isNodeMaterial(material: Material): boolean {
  return (material as { isNodeMaterial?: boolean }).isNodeMaterial === true
}

function normalizeSurfaceRole(role: string): Parameters<typeof createSurfaceRoleMaterial>[0] {
  return (role === 'glass' ? 'glazing' : role) as Parameters<typeof createSurfaceRoleMaterial>[0]
}

function resolveThreeSide(side: PlainMeshPart['side']): Side {
  if (side === 'back') return BackSide
  if (side === 'double') return DoubleSide
  return FrontSide
}

function createOpaqueMaterialFromPresetRef(
  materialPreset: string | undefined,
  shading: RenderShading = 'rendered',
): Material | null {
  const preset = getMaterialPresetByRef(materialPreset)
  if (!preset) return null
  const { alphaMap: _alphaMap, ...maps } = preset.maps
  return createMaterialFromPreset(
    {
      maps,
      mapProperties: {
        ...preset.mapProperties,
        transparent: false,
        opacity: 1,
        side: 0,
      },
    },
    shading,
  )
}

/** Shared with every plain-buffer kind; neither slot names nor node IDs fragment this cache. */
export function materialForGeometrySlot(
  slot: MaterialSlotDescriptor,
  side: PlainMeshPart['side'] = 'front',
  appearance: PlainGeometryAppearance = {},
): Material {
  const { shading = 'rendered', textures = true, colorPreset = 'clay', sceneTheme } = appearance
  const pattern =
    textures &&
    shading === 'rendered' &&
    ['inspection-hardwood', 'inspection-tile', 'inspection-carpet', 'inspection-timber'].includes(
      slot.variant ?? '',
    )
      ? slot.variant
      : undefined
  const exterior = slot.variant === 'fitted-roof'
  const rank = slot.mutable
    ? 0
    : slot.variant === 'surface-inlay' || slot.variant === 'inspection-tile'
      ? 2
      : slot.variant === 'surface-finish' ||
          slot.variant === 'inspection-hardwood' ||
          slot.variant === 'inspection-carpet'
        ? 1
        : 0
  const roleSide = side === 'back' ? BackSide : FrontSide
  let resolved: Material | null = null
  if (!textures && slot.surfaceRole) {
    resolved = createSurfaceRoleMaterial(
      normalizeSurfaceRole(slot.surfaceRole),
      colorPreset,
      roleSide,
      sceneTheme,
    )
  } else {
    resolved = resolveMaterialRef(slot.materialRef, appearance.materials, shading, rank, exterior)
    if (!resolved)
      resolved = resolveMaterialRef(slot.fallbackRef, appearance.materials, shading, rank, exterior)
    if (!resolved && slot.presetRef) {
      resolved =
        slot.variant === 'opaque-preset'
          ? createOpaqueMaterialFromPresetRef(slot.presetRef, shading)
          : createMaterialFromPresetRef(slot.presetRef, shading)
    }
    if (!resolved && slot.material)
      resolved = createMaterial(slot.material, shading, rank, exterior)
    if (!resolved && slot.shader === 'glass') resolved = glassMaterial
    if (
      !resolved &&
      !slot.defaultRef &&
      (slot.shader === 'default' || !slot.default) &&
      slot.surfaceRole
    )
      resolved = createSurfaceRoleMaterial(
        normalizeSurfaceRole(slot.surfaceRole),
        colorPreset,
        roleSide,
        sceneTheme,
      )
    if (!resolved && slot.defaultRef)
      resolved = resolveSlotDefaultMaterial(
        slot.defaultRef,
        shading,
        slot.default?.roughness,
        appearance.materials,
      )
  }

  const targetSide = resolved?.side === BackSide ? BackSide : resolveThreeSide(side)

  if (slot.mutable) {
    const owned = resolved
      ? resolved.clone()
      : slot.shader === 'basic'
        ? new MeshBasicMaterial({ ...slot.parameters })
        : new MeshStandardMaterial({ ...slot.default, ...slot.parameters })
    if (!isNodeMaterial(owned)) owned.side = targetSide
    delete owned.userData.__pascalCachedMaterial
    return owned
  }

  // WebGPU NodeMaterials inside the MRT pass must never be forced to DoubleSide
  // (which poisons pipeline validation) and must not be cloned away from async
  // library texture assignments. Preserve BackSide when authored.
  if (resolved && isNodeMaterial(resolved)) return resolved
  // A constant depth tie break leaves the geometry, picking and measurements intact.
  // Never apply slope bias here: shallow views can pull a floor through furniture.
  const finish = rank && !resolved?.polygonOffset && !resolved?.transparent
  if (!finish && resolved && resolved.side === targetSide) return resolved

  const key = JSON.stringify([
    resolved?.uuid ?? null,
    targetSide,
    slot.shader,
    slot.default,
    slot.parameters,
    slot.variant,
    pattern,
  ])
  const cached = materialCache.get(key)
  if (cached) return cached
  const material = resolved
    ? resolved.clone()
    : slot.shader === 'basic'
      ? new MeshBasicMaterial({ ...slot.parameters })
      : new MeshStandardMaterial({ ...slot.default, ...slot.parameters })
  if (pattern && !resolved && material instanceof MeshStandardMaterial) {
    const map = inspectionTexture(pattern)
    material.map = map
    material.addEventListener('dispose', () => map.dispose())
  }
  if (finish && material.depthWrite && !material.transparent && !material.polygonOffset) {
    markSurfaceFinish(material, rank)
  }
  material.side = targetSide
  material.userData.__pascalCachedMaterial = true
  materialCache.set(key, material)
  return material
}

type GeometryEntry = { geometry: BufferGeometry; users: number }
const geometryCache = new Map<string, GeometryEntry>()
let mutableGeometryId = 0
const meshGeometry = new WeakMap<Object3D, { key: string; entry: GeometryEntry }>()

function acquireGeometry(part: PlainMeshPart): { key: string; entry: GeometryEntry } {
  // Identity metadata belongs to the source geometry too (paint resolves face ranges from it).
  const key = `${part.bufferHash ?? geometryBufferHash(part)}:${JSON.stringify([part.pickRanges, part.geometryMetadata])}:${part.mutable ? ++mutableGeometryId : ''}`
  let entry = geometryCache.get(key)
  if (!entry) {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(part.positions.slice(), 3))
    geometry.setAttribute('normal', new BufferAttribute(part.normals.slice(), 3))
    if (part.colors) geometry.setAttribute('color', new BufferAttribute(part.colors.slice(), 3))
    if (part.uvs) geometry.setAttribute('uv', new BufferAttribute(part.uvs.slice(), 2))
    if (part.uvs2) geometry.setAttribute('uv2', new BufferAttribute(part.uvs2.slice(), 2))
    if (part.indices) geometry.setIndex(new BufferAttribute(part.indices.slice(), 1))
    geometry.boundingBox = new Box3(
      new Vector3(...part.bounds.slice(0, 3)),
      new Vector3(...part.bounds.slice(3)),
    )
    geometry.computeBoundingSphere()
    if (part.pickRanges) geometry.addGroup(0, part.indices?.length ?? part.positions.length / 3, 0)
    geometry.userData = {
      ...structuredClone(part.geometryMetadata ?? {}),
      shared: true,
      pickRanges: part.pickRanges,
    }
    entry = { geometry, users: 0 }
    geometryCache.set(key, entry)
  }
  entry.users++
  return { key, entry }
}

/** A buffer lease for renderers that retain their own mesh/material identity. */
export function acquirePlainGeometryBuffers(part: PlainMeshPart) {
  const { key, entry } = acquireGeometry(part)
  let released = false
  return {
    geometry: entry.geometry,
    release: () => {
      if (released) return
      released = true
      if (--entry.users === 0) {
        geometryCache.delete(key)
        entry.geometry.dispose()
      }
    },
  }
}

/** Called per source mesh, not per unique geometry, by the normal subtree disposal path. */
export function releasePlainGeometry(object: Object3D): void {
  const held = meshGeometry.get(object)
  if (!held) return
  meshGeometry.delete(object)
  if (--held.entry.users === 0) {
    geometryCache.delete(held.key)
    held.entry.geometry.dispose()
  }
}

/** Copies owned buffers and reconstructs source identities for picking, paint, animation and export. */
export function plainGeometryToObject3D(
  result: PlainGeometryResult,
  nodeId?: string,
  appearance: PlainGeometryAppearance = {},
): Group {
  let root = new Group()
  const objects = new Map<string, Object3D>()
  const worldMatrices = new Map<string, Matrix4>()
  const groups = new Map((result.groups ?? []).map((group) => [group.id, group]))
  const slots = new Map(result.materialSlots.map((slot) => [slot.slotId, slot]))
  try {
    for (const group of groups.values()) {
      const object = new Group()
      object.name = group.name
      object.userData = structuredClone(group.metadata ?? {})
      object.visible = group.visible ?? true
      const groupMatrix = new Matrix4().fromArray(group.matrix)
      groupMatrix.decompose(object.position, object.quaternion, object.scale)
      if (group.rotation) {
        // Apply unwrapped XYZ Euler angles only when they reproduce the source matrix;
        // negative scales or non-XYZ orders keep the exact decomposed quaternion + scale.
        const candidate = new Matrix4().compose(
          object.position,
          new Quaternion().setFromEuler(new Euler(...group.rotation)),
          object.scale,
        )
        if (
          candidate.elements.every(
            (value, index) => Math.abs(value - groupMatrix.elements[index]!) <= 1e-5,
          )
        ) {
          object.rotation.set(...group.rotation)
        }
      }
      objects.set(group.id, object)
    }
    for (const part of result.parts) {
      const slot = slots.get(part.materialSlot)
      if (!slot) throw new Error(`Missing material slot ${part.materialSlot}`)
      const held = acquireGeometry(part)
      const material = materialForGeometrySlot(slot, part.side, appearance)
      const mesh = part.instanceMatrices
        ? new InstancedMesh(held.entry.geometry, material, part.instanceMatrices.length / 16)
        : new Mesh(held.entry.geometry, material)
      if (mesh instanceof InstancedMesh && part.instanceMatrices) {
        mesh.instanceMatrix.array.set(part.instanceMatrices)
        mesh.instanceMatrix.needsUpdate = true
        if (part.instanceColors)
          mesh.instanceColor = new InstancedBufferAttribute(part.instanceColors.slice(), 3)
        mesh.computeBoundingBox()
        mesh.computeBoundingSphere()
      }
      bindSurfaceDepth(mesh, material)
      meshGeometry.set(mesh, held)
      mesh.visible = part.visible ?? true
      mesh.renderOrder = part.renderOrder ?? 0
      mesh.name = part.name ?? part.partId
      mesh.userData = {
        ...structuredClone(part.metadata ?? {}),
        nodeId,
        partId: part.partId,
        materialSlot: part.materialSlot,
        surfaceRole: part.surfaceRole,
        ifcRole: part.ifcRole,
        pickRanges: part.pickRanges,
        instanceKeys: part.instanceKeys ? [...part.instanceKeys] : undefined,
        subId: part.subId,
        occluder: part.occluder,
      }
      if (!('slotId' in mesh.userData)) mesh.userData.slotId = part.materialSlot
      mesh.castShadow = (part.castShadow ?? false) && materialCastsShadow(material)
      mesh.receiveShadow = part.receiveShadow ?? false
      objects.set(part.partId, mesh)
      worldMatrices.set(
        part.partId,
        part.localMatrix ? new Matrix4().fromArray(part.localMatrix) : new Matrix4(),
      )
    }
    const worldMatrix = (id: string): Matrix4 => {
      const cached = worldMatrices.get(id)
      if (cached) return cached
      const group = groups.get(id)
      if (!group) throw new Error(`Missing geometry parent ${id}`)
      const matrix = new Matrix4().fromArray(group.matrix)
      if (group.parentId) matrix.premultiply(worldMatrix(group.parentId))
      worldMatrices.set(id, matrix)
      return matrix
    }
    const roots = [...groups.values()].filter((group) => !group.parentId)
    if (roots.length === 1) root = objects.get(roots[0]!.id) as Group
    for (const group of groups.values()) {
      const object = objects.get(group.id)!
      if (object !== root) (group.parentId ? objects.get(group.parentId)! : root).add(object)
    }
    for (const part of result.parts) {
      const mesh = objects.get(part.partId)!
      const matrix = worldMatrix(part.partId).clone()
      if (part.parentId) matrix.premultiply(worldMatrix(part.parentId).clone().invert())
      matrix.decompose(mesh.position, mesh.quaternion, mesh.scale)
      mesh.rotation.set(mesh.rotation.x || 0, mesh.rotation.y || 0, mesh.rotation.z || 0)
      ;(part.parentId ? objects.get(part.parentId)! : root).add(mesh)
    }
    return root
  } catch (error) {
    for (const object of objects.values()) {
      releasePlainGeometry(object)
      const material = (object as Mesh).material
      if (Array.isArray(material)) {
        for (const entry of material) {
          if (!entry.userData?.__pascalCachedMaterial) entry.dispose()
        }
      } else if (material && !material.userData?.__pascalCachedMaterial) {
        material.dispose()
      }
    }
    throw error
  }
}
