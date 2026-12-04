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
