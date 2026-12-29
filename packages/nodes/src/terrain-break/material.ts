import { DoubleSide, type Material } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import {
  cliffColor,
  cliffGeologyFields,
  cliffReliefHeight,
  DEFAULT_CLIFF_BASE_HEX,
  reliefNormalFromHeight,
} from '../site/cliff-rock'

const FACE_COLOR = { cliff: '#8b8375', retaining: '#939089', soil: '#7a6248' } as const

export interface TerrainBreakMaterialOptions {
  rockColorHex?: string
  faceMaterial?: Material | null
}

export function terrainBreakMaterial(
  kind: 'cliff' | 'retaining' | 'soil',
  options?: TerrainBreakMaterialOptions,
) {
  if (options?.faceMaterial) {
    const cloned = options.faceMaterial.clone()
    cloned.side = DoubleSide
    return cloned
  }
  const material = new MeshStandardNodeMaterial({
    color: FACE_COLOR[kind],
    roughness: kind === 'soil' ? 0.98 : 0.94,
    metalness: 0,
    side: DoubleSide,
  })
  if (kind === 'cliff') {
    const fields = cliffGeologyFields()
    material.colorNode = cliffColor(fields, options?.rockColorHex ?? DEFAULT_CLIFF_BASE_HEX, 0.45)
    material.normalNode = reliefNormalFromHeight(cliffReliefHeight(fields), 1.15)
  }
  return material
}
