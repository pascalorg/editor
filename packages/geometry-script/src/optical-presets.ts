import {
  OPTICAL_PBR_PRESETS,
  type OpticalMaterialProperties,
  type OpticalPbrPresetId,
  resolveOpticalMaterialProperties,
} from '@pascal-app/core'
import type * as Three from 'three'

export {
  OPTICAL_PBR_PRESETS,
  type OpticalPbrPresetId,
  resolveOpticalMaterialProperties as opticalPreset,
}

type OpticalMaterialOverrides = Partial<OpticalMaterialProperties> & { slot?: string }

/** Use the script's Three.js instance so the compiler can identify the material. */
export function createOpticalMaterial(
  THREE: typeof Three,
  presetId: OpticalPbrPresetId,
  { slot, ...overrides }: OpticalMaterialOverrides = {},
): Three.MeshPhysicalMaterial {
  const { side, sheenColor, ...properties } = resolveOpticalMaterialProperties(presetId, overrides)
  const sides = { front: THREE.FrontSide, back: THREE.BackSide, double: THREE.DoubleSide }
  // r187 accepts the schema's separate iridescenceThicknessMinimum/Maximum directly.
  const material = new THREE.MeshPhysicalMaterial({
    ...properties,
    side: sides[side],
    ...(sheenColor !== undefined && { sheenColor: new THREE.Color(sheenColor) }),
  })
  if (slot) material.name = `slot_${slot}`
  return material
}
