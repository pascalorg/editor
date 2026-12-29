import {
  BufferAttribute,
  type BufferGeometry,
  type Material,
  type MeshStandardMaterial,
} from 'three'

function samplesUv(material: Material) {
  const m = material as MeshStandardMaterial
  return (
    m.map ||
    m.normalMap ||
    m.roughnessMap ||
    m.metalnessMap ||
    m.aoMap ||
    m.alphaMap ||
    m.emissiveMap ||
    m.bumpMap ||
    m.displacementMap ||
    m.userData.__pomHeightId !== undefined
  )
}

/**
 * Scripted assets can have positions and normals only, then acquire a textured
 * slot after loading. Supply local metre UVs once, before either shadow alpha
 * or beauty reads the shared material. Keep authored channels untouched.
 */
export function ensureSurfaceUV(geometry: BufferGeometry, material: Material | Material[]) {
  const { position, normal, uv } = geometry.attributes
  if (uv || !position || !position.count) return
  if (!(Array.isArray(material) ? material.some(samplesUv) : samplesUv(material))) return
  const data = new Float32Array(position.count * 2)
  for (let i = 0; i < position.count; i++) {
    const x = Math.abs(normal?.getX(i) ?? 0)
    const y = Math.abs(normal?.getY(i) ?? 1)
    const z = Math.abs(normal?.getZ(i) ?? 0)
    data[2 * i] = x > y && x > z ? position.getZ(i) : position.getX(i)
    data[2 * i + 1] = y >= x && y >= z ? -position.getZ(i) : position.getY(i)
  }
  geometry.setAttribute('uv', new BufferAttribute(data, 2))
}
