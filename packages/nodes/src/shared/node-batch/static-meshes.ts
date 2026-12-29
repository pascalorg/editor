import { isAcceleratedRaycast } from '@pascal-app/viewer'
import {
  type AnimationClip,
  BufferAttribute,
  BufferGeometry,
  Material,
  Matrix3,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Object3D,
  ObjectSpaceNormalMap,
  PropertyBinding,
  Texture,
} from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'

// GLTFLoader can clone one image's texture to assign another UV transform. Share
// identical views only; explicit mip levels and specialized textures keep their identity.
function textureKey(texture: Texture) {
  if (
    Object.getPrototypeOf(texture) !== Texture.prototype ||
    texture.mipmaps?.length ||
    texture.isRenderTargetTexture ||
    texture.onUpdate
  )
    return texture.uuid
  return [
    texture.source.uuid,
    texture.source.version,
    texture.mapping,
    texture.channel,
    texture.wrapS,
    texture.wrapT,
    texture.magFilter,
    texture.minFilter,
    texture.anisotropy,
    texture.format,
    texture.internalFormat,
    texture.type,
    texture.colorSpace,
    texture.flipY,
    texture.unpackAlignment,
    texture.premultiplyAlpha,
    texture.generateMipmaps,
    texture.matrixAutoUpdate,
    texture.offset.toArray(),
    texture.repeat.toArray(),
    texture.center.toArray(),
    texture.rotation,
    texture.matrix.toArray(),
    texture.userData,
  ]
}

// Only plain GLTF PBR materials have a fully inspectable static configuration.
export function materialKey(material: Material): string {
  const prototype = Object.getPrototypeOf(material)
  if (
    (prototype !== MeshStandardMaterial.prototype &&
      prototype !== MeshPhysicalMaterial.prototype) ||
    // Three defaults this to Infinity, which would take the identity fallback in stringify.
    (prototype === MeshPhysicalMaterial.prototype &&
      !Number.isFinite((material as MeshPhysicalMaterial).attenuationDistance)) ||
    material.onBeforeCompile !== MeshStandardMaterial.prototype.onBeforeCompile ||
    material.onBeforeRender !== Material.prototype.onBeforeRender ||
    material.clippingPlanes?.length ||
    material.customProgramCacheKey !== MeshStandardMaterial.prototype.customProgramCacheKey
  )
    return material.uuid
  const fields: unknown[] = []
  for (const name of Object.keys(material)) {
    const value = (material as unknown as Record<string, unknown>)[name]
    // `__r3f` is the reconciler's handle on a material mounted from JSX, not part of its look.
    if (['id', 'uuid', 'name', 'version', '_listeners', '__r3f'].includes(name)) continue
    if (value instanceof Texture) fields.push([name, textureKey(value)])
    else if (
      value &&
      typeof value === 'object' &&
      'toArray' in value &&
      typeof value.toArray === 'function'
    )
      fields.push([name, value.toArray()])
    else if (
      value === null ||
      typeof value !== 'object' ||
      name === 'defines' ||
      name === 'userData' ||
      Array.isArray(value)
    ) {
      if (typeof value === 'function') return material.uuid
      fields.push([name, value])
    } else return material.uuid
  }
  try {
    return JSON.stringify(fields, (_key, value) => {
      if (
        typeof value === 'function' ||
        typeof value === 'symbol' ||
        (typeof value === 'number' && !Number.isFinite(value))
      )
        throw new TypeError()
      return value
    })
  } catch {
    // Opaque callbacks and circular plugin state must keep identity.
    return material.uuid
  }
}

// Daylight can bind an emitter on a parent item when its light lives on a child.
export function isLampMaterial(material: Material): boolean {
  const { emissive, emissiveMap } = material as MeshStandardMaterial
  return Boolean(emissive?.getHex() || emissiveMap)
}

// A shared node graph can still read object-local positions or per-object uniforms.
// Literal fragment inputs and our switch-controlled lamp graph survive
// baking transforms. Vertex and other object-dependent inputs must stay separate.
function hasObjectDependentNodes(material: Material): boolean {
  return Object.entries(material).some(([name, node]) => {
    if (!name.endsWith('Node') || node == null) return false
    if (name === 'emissiveNode' && material.userData.daylightLampMaterial === true) return false
    return !(
      ['colorNode', 'roughnessNode', 'metalnessNode', 'emissiveNode'].includes(name) &&
      node.isConstNode
    )
  })
}

// Keep each emitter source mounted under its authored part. The draw-only
// bucket shares the exact material, including the owning lamp's switch uniform.
export function canBatchItemMaterial(material: Material): boolean {
  if (!isLampMaterial(material)) return true
  const pbr = material as MeshStandardMaterial
  return (
    material.onBeforeCompile === Material.prototype.onBeforeCompile &&
    !('isShaderMaterial' in material) &&
    !pbr.displacementMap &&
    !(pbr.normalMap && pbr.normalMapType === ObjectSpaceNormalMap) &&
    !hasObjectDependentNodes(material)
  )
}

// Only plain opaque PBR bulbs can use the daylight per-vertex switch.
// The authored graph remains authoritative for all other emitters.
export function isStaticBulb(mesh: Mesh) {
  const material = mesh.material as MeshStandardMaterial
  return !!(
    mesh.isMesh &&
    !('isInstancedMesh' in mesh) &&
    material &&
    (material.isMeshStandardMaterial || 'isMeshStandardNodeMaterial' in material) &&
    material.emissive?.getHex() &&
    material.emissiveIntensity > 0 &&
    !material.transparent &&
    !('emissiveNode' in material && material.emissiveNode) &&
    canBatchItemMaterial(material)
  )
}

// Use component accessors so normalized, interleaved and half-float attributes
// are decoded before transforming them. The destination can be a bucket slice.
export function bakeAttribute(
  name: string,
  source: ReturnType<BufferGeometry['getAttribute']>,
  data: Float32Array,
  matrix: Matrix4,
) {
  const { count, itemSize } = source
  if (source.array instanceof Float32Array && !('isInterleavedBufferAttribute' in source)) {
    data.set(source.array)
  } else {
    for (let i = 0; i < count; i++) {
      const offset = i * itemSize
      data[offset] = source.getX(i)
      if (itemSize >= 2) data[offset + 1] = source.getY(i)
      if (itemSize >= 3) data[offset + 2] = source.getZ(i)
      if (itemSize >= 4) data[offset + 3] = source.getW(i)
    }
  }
  const attribute = new BufferAttribute(data, itemSize)
  if (name === 'position') attribute.applyMatrix4(matrix)
  if (name === 'normal') attribute.applyNormalMatrix(new Matrix3().getNormalMatrix(matrix))
  if (name === 'tangent') {
    attribute.transformDirection(matrix)
    if (itemSize === 4 && matrix.determinant() < 0) {
      for (let i = 3; i < data.length; i += 4) data[i] = -data[i]!
    }
  }
  return attribute
}

function parseTrack(name: string) {
  try {
    return PropertyBinding.parseTrackName(name)
  } catch {
    return null
  }
}

// GLTFLoader uses UUIDs for unnamed animation targets. Clones have fresh
// UUIDs, so give each affected item's mixer a private copy of those tracks.
export function clipsForClone(source: Object3D, clone: Object3D, clips: AnimationClip[]) {
  if (!clips.length) return clips
  const byUuid = new Map<string, Object3D>()
  function mapChildren(original: Object3D, copy: Object3D) {
    byUuid.set(original.uuid, copy)
    for (const [i, child] of original.children.entries()) mapChildren(child, copy.children[i]!)
  }
  mapChildren(source, clone)
  return clips.map((clip) => {
    let result = clip
    for (const [i, track] of clip.tracks.entries()) {
      const nodeName = parseTrack(track.name)?.nodeName
      if (!nodeName) continue
      const target = byUuid.get(nodeName)
      if (!target) continue
      if (result === clip) result = clip.clone()
      result.tracks[i]!.name = track.name.replace(nodeName, target.uuid)
    }
    return result
  })
}

export function clipTargets(root: Object3D, clips: AnimationClip[]) {
  const excluded = new Set<Object3D>()
  const materials = new Set<Material>()
  for (const clip of clips) {
    for (const track of clip.tracks) {
      // Match the mixer's lookup, including GLTFLoader-sanitized names and
      // directory-prefixed tracks. A root or ambiguous binding stays intact.
      const path = parseTrack(track.name)
      const target = path
        ? (PropertyBinding.findNode(root, path.nodeName) as Object3D | null)
        : null
      if (
        target instanceof Mesh &&
        (path?.objectName === 'material' || path?.objectName === 'materials')
      ) {
        for (const material of Array.isArray(target.material) ? target.material : [target.material])
          materials.add(material)
      }
      ;(target ?? root).traverse((child) => excluded.add(child))
    }
  }
  if (materials.size)
    root.traverse((object) => {
      if (
        object instanceof Mesh &&
        (Array.isArray(object.material)
          ? object.material.some((m) => materials.has(m))
          : materials.has(object.material))
      )
        excluded.add(object)
    })
  return excluded
}

// Repeated furniture retains one merged vertex buffer and can still instance across items.
const sharedParts = new Map<string, { geometry: BufferGeometry; users: number }>()

export function mergeStaticMeshes(
  root: Object3D,
  meshes: Mesh[],
  comparePbr = false,
  allowLampMaterials = false,
) {
  const keys = new Map<Material, string>()
  const groups = new Map<string, Mesh[]>()
  root.updateWorldMatrix(true, true)
  // Compose only descendant local transforms. World-space roundoff would give
  // identical copies at different site positions different buffer-cache keys.
  const transforms = new Map<Mesh, Matrix4>()
  const canonical = new Map<string, Material>()
  for (const mesh of meshes) {
    const { material, geometry } = mesh
    if (!Array.isArray(material) && hasObjectDependentNodes(material)) continue
    if (
      mesh === root ||
      mesh.constructor !== Mesh ||
      mesh.children.length ||
      Array.isArray(material) ||
      material.onBeforeCompile !== Material.prototype.onBeforeCompile ||
      'isShaderMaterial' in material ||
      material.alphaHash ||
      material.alphaTest > 0 ||
      (!allowLampMaterials && isLampMaterial(material)) ||
      (material as MeshStandardMaterial).displacementMap ||
      ((material as MeshStandardMaterial).normalMap &&
        (material as MeshStandardMaterial).normalMapType === ObjectSpaceNormalMap) ||
      !material.visible ||
      material.transparent ||
      (material as MeshPhysicalMaterial).transmission ||
      mesh.userData.slotId === 'water' ||
      mesh.userData.slotId === 'glass' ||
      material.userData.isGlass ||
      material.userData.isOpeningGlass ||
      !geometry.attributes.position?.count ||
      !(geometry.index?.count ?? geometry.attributes.position.count) ||
      Object.keys(geometry.morphAttributes).length ||
      geometry.drawRange.start !== 0 ||
      geometry.drawRange.count !== Infinity ||
      mesh.customDepthMaterial ||
      mesh.customDistanceMaterial ||
      (mesh.raycast !== Mesh.prototype.raycast && !isAcceleratedRaycast(mesh.raycast))
    )
      continue
    // Keep independently hidden branches, render groups and mirrored winding intact.
    const transform = new Matrix4()
    let parent: Object3D | null = mesh
    while (parent && parent !== root && parent.visible && parent.renderOrder === 0) {
      transform.premultiply(parent.matrix)
      parent = parent.parent
    }
    if (parent !== root || transform.determinant() <= 0) continue
    const names = Object.keys(geometry.attributes).sort()
    if (!names.every((name) => /^(position|normal|tangent|color|uv[0-3]?)$/.test(name))) continue
    let key = keys.get(material)
    if (!key) {
      key = comparePbr ? materialKey(material) : material.uuid
      keys.set(material, key)
    }
    transforms.set(mesh, transform)
    if (comparePbr) {
      const signature = JSON.stringify([key, mesh.userData.slotId])
      const existing = canonical.get(signature)
      if (existing) mesh.material = existing
      else canonical.set(signature, material)
    }
    const groupKey = JSON.stringify([
      key,
      mesh.userData.slotId,
      mesh.castShadow,
      mesh.receiveShadow,
      mesh.layers.mask,
      mesh.frustumCulled,
      names.map((name) => [name, geometry.getAttribute(name).itemSize]),
    ])
    const group = groups.get(groupKey)
    if (group) group.push(mesh)
    else groups.set(groupKey, [mesh])
  }

  const restores: (() => void)[] = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const shapeKey = comparePbr
      ? JSON.stringify(group.map((mesh) => [mesh.geometry.uuid, transforms.get(mesh)!.elements]))
      : null
    const cached = shapeKey && sharedParts.get(shapeKey)
    let geometry = cached ? cached.geometry : null
    if (cached) cached.users++
    else {
      const parts = group.map((mesh) => {
        const part = new BufferGeometry()
        for (const [name, attribute] of Object.entries(mesh.geometry.attributes)) {
          const data = new Float32Array(attribute.count * attribute.itemSize)
          part.setAttribute(name, bakeAttribute(name, attribute, data, transforms.get(mesh)!))
        }
        part.setIndex(
          mesh.geometry.index?.clone() ??
            Array.from({ length: part.getAttribute('position').count }, (_, i) => i),
        )
        return part
      })
      geometry = mergeGeometries(parts)
      for (const part of parts) part.dispose()
      if (!geometry) continue
      if (shapeKey) {
        geometry.userData.shared = true
        sharedParts.set(shapeKey, { geometry, users: 1 })
      }
    }
    if (!geometry) continue
    const first = group[0]!
    const batch = new Mesh(geometry, first.material)
    batch.name = first.name
    batch.castShadow = first.castShadow
    batch.receiveShadow = first.receiveShadow
    batch.layers.mask = first.layers.mask
    batch.frustumCulled = first.frustumCulled
    batch.userData = { ...first.userData }
    root.add(batch)
    const parents = group.map((mesh) => mesh.parent!)
    for (const mesh of group) mesh.removeFromParent()
    restores.push(() => {
      batch.removeFromParent()
      const shared = shapeKey && sharedParts.get(shapeKey)
      if (!shared || --shared.users === 0) {
        if (shapeKey) sharedParts.delete(shapeKey)
        batch.geometry.dispose()
      }
      for (const [index, mesh] of group.entries()) parents[index]!.add(mesh)
    })
  }
  return () => {
    for (const restore of restores.splice(0)) restore()
  }
}
