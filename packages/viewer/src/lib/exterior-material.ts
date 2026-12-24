import type { Material } from 'three'

/** Mark a dedicated outdoor material before first use. Three excludes userData
 * from its WebGPU pipeline key, but room lighting changes the shader itself. */
export function markExteriorMaterial(material: Material) {
  material.userData.noRooms = true
  const cacheKey = material.customProgramCacheKey.bind(material)
  material.customProgramCacheKey = () => `${cacheKey()}|no-rooms`
}
