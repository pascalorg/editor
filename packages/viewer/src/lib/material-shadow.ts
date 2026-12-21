import type { Material, MeshPhysicalMaterial } from 'three'

// Glass-like transparency threshold: any standard material authored as
// `transparent` with opacity below this gets the fresnel treatment.
export const GLASS_OPACITY_THRESHOLD = 0.6

/** Glass lets light through; shadow maps would otherwise treat it as a solid panel. */
export function materialCastsShadow(material: Material | Material[]): boolean {
  const materials = Array.isArray(material) ? material : [material]
  return !materials.some(
    (entry) =>
      (entry as MeshPhysicalMaterial).transmission > 0 ||
      (entry.transparent && entry.opacity < GLASS_OPACITY_THRESHOLD),
  )
}

/** Only ordinary opaque surfaces can prove a paint/tint leaves shadow depth unchanged. */
export function opaqueShadowState(material: Material): string | null {
  const m = material as Material & Record<string, unknown>
  if (
    m.transparent ||
    m.opacity !== 1 ||
    m.alphaTest !== 0 ||
    m.alphaHash ||
    m.alphaMap ||
    m.displacementMap ||
    (m.displacementScale !== undefined && m.displacementScale !== 1) ||
    (m.displacementBias !== undefined && m.displacementBias !== 0) ||
    (m.clippingPlanes as unknown[] | null)?.length ||
    m.userData.pendingTextures ||
    Object.entries(m).some(([key, value]) => key.endsWith('Node') && value != null) ||
    Object.values(m).some((value) => {
      const texture = value as {
        isTexture?: boolean
        image?: unknown
        userData?: Record<string, unknown>
      } | null
      return texture?.isTexture && (!texture.image || texture.userData?.pendingLoad)
    })
  )
    return null
  return [m.side, m.shadowSide, m.visible, materialCastsShadow(material)].join('|')
}
