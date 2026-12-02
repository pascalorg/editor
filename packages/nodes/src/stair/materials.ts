import type { StairNode, StairSegmentNode } from '@pascal-app/core'
import {
  STAIR_BODY_SLOT_DEFAULT,
  STAIR_TREADS_SLOT_DEFAULT,
  type StairSlotId,
} from '@pascal-app/core'
import {
  type getStraightStairSegmentBodyMaterials,
  materialForGeometrySlot,
  type resolveMaterialRef,
  type StairBodyMaterials,
} from '@pascal-app/viewer'
import type * as THREE from 'three'
import { stairMaterialSlots } from './material-slots'

type SceneMaterials = Parameters<typeof resolveMaterialRef>[1]
type ViewerShading = Parameters<typeof resolveMaterialRef>[2]

export function resolveStairSlotMaterial(
  node: StairNode,
  slotId: StairSlotId,
  _defaultRef: string,
  baseMaterial: THREE.Material,
  sceneMaterials: SceneMaterials,
  shading: ViewerShading,
  textures: boolean,
): THREE.Material {
  if (!textures) return baseMaterial
  const slot = stairMaterialSlots(node).find((slot) => slot.slotId === slotId)!
  return materialForGeometrySlot(slot, 'front', { materials: sceneMaterials, shading, textures })
}

export function resolveStairSegmentMaterials(
  segment: StairSegmentNode,
  parent: StairNode | undefined,
  _parentMaterials: StairBodyMaterials | undefined,
  sceneMaterials: SceneMaterials,
  shading: ViewerShading,
  textures: boolean,
  colorPreset: Parameters<typeof getStraightStairSegmentBodyMaterials>[4],
): StairBodyMaterials {
  return stairMaterialSlots(parent, segment)
    .slice(0, 2)
    .map((slot) =>
      materialForGeometrySlot(slot, 'front', {
        materials: sceneMaterials,
        shading,
        textures,
        colorPreset,
      }),
    ) as StairBodyMaterials
}

export function resolveStairBodySlotMaterials(
  stair: StairNode,
  base: StairBodyMaterials,
  sceneMaterials: SceneMaterials,
  shading: ViewerShading,
  textures: boolean,
): StairBodyMaterials {
  return [
    resolveStairSlotMaterial(
      stair,
      'treads',
      STAIR_TREADS_SLOT_DEFAULT,
      base[0],
      sceneMaterials,
      shading,
      textures,
    ),
    resolveStairSlotMaterial(
      stair,
      'body',
      STAIR_BODY_SLOT_DEFAULT,
      base[1],
      sceneMaterials,
      shading,
      textures,
    ),
  ]
}
