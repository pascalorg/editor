import type { StairNode, StairSegmentNode, StairSlotId } from '@pascal-app/core'
import {
  type ColorPreset,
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
  sceneMaterials: SceneMaterials,
  shading: ViewerShading,
  textures: boolean,
  colorPreset: ColorPreset,
): THREE.Material {
  const slot = stairMaterialSlots(node).find((slot) => slot.slotId === slotId)!
  return materialForGeometrySlot(slot, 'front', {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
  })
}

export function resolveStairSegmentMaterials(
  segment: StairSegmentNode,
  parent: StairNode | undefined,
  sceneMaterials: SceneMaterials,
  shading: ViewerShading,
  textures: boolean,
  colorPreset: ColorPreset,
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
  sceneMaterials: SceneMaterials,
  shading: ViewerShading,
  textures: boolean,
  colorPreset: ColorPreset,
): StairBodyMaterials {
  return [
    resolveStairSlotMaterial(stair, 'treads', sceneMaterials, shading, textures, colorPreset),
    resolveStairSlotMaterial(stair, 'body', sceneMaterials, shading, textures, colorPreset),
  ]
}
