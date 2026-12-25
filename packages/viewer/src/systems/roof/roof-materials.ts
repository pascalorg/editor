import {
  type AnyNode,
  findLevelBelowId,
  getAuthoredLevelElevations,
  isNativeWall,
  type RoofNode,
  type SceneMaterial,
  type SceneMaterialId,
  useNodesOfKind,
  type WallNode,
} from '@pascal-app/core'
import type * as THREE from 'three'
import type { ColorPreset, RenderShading } from '../../lib/materials'
import { materialForGeometrySlot } from '../../lib/plain-geometry'
import { roofMaterialSlots } from './roof-slot-descriptors'
import { type LevelWallRefs, wallRefs } from './roof-wall-materials'

export { levelWallCladdingRef, levelWallFaceRef } from './roof-wall-materials'

type SceneMaterials = Record<SceneMaterialId, SceneMaterial> | undefined

/**
 * One material per roof mesh slot (`roof-material-slots.ts`): 0 wall / trim
 * (the edge role), 1 deck, 2 interior, 3 shingle top, 4 the heel band, 5 and
 * 6 the gable ends — the merged shell's gables are the edge role's.
 */
export type RoofMaterialArray = [
  THREE.Material,
  THREE.Material,
  THREE.Material,
  THREE.Material,
  THREE.Material,
  THREE.Material,
  THREE.Material,
]

const EMPTY_WALL_REFS: LevelWallRefs = { cladding: null, face: null }
const wallRefsByKind = new WeakMap<readonly AnyNode[], Map<string | null, LevelWallRefs>>()
const levelStacks = new WeakMap<
  readonly AnyNode[],
  WeakMap<readonly AnyNode[], ReturnType<typeof getAuthoredLevelElevations>>
>()

/** Shared by every roof and segment; unrelated edits never rescan the walls. */
export function useLevelWallRefs(levelId: string | null | undefined): LevelWallRefs {
  const walls = useNodesOfKind('wall')
  const levels = useNodesOfKind('level')
  // Legacy scenes can express level ownership through building.children alone.
  const buildings = useNodesOfKind('building')
  let refs = wallRefsByKind.get(walls)
  if (!refs) {
    const groups = new Map<string | null, WallNode[]>()
    for (const node of walls) {
      if (!isNativeWall(node)) continue
      const group = groups.get(node.parentId) ?? []
      group.push(node)
      groups.set(node.parentId, group)
    }
    refs = new Map([...groups].map(([id, group]) => [id, wallRefs(group)]))
    wallRefsByKind.set(walls, refs)
  }
  if (!levelId) return EMPTY_WALL_REFS
  const own = refs.get(levelId)
  if (own) return own
  let byBuilding = levelStacks.get(levels)
  if (!byBuilding) {
    byBuilding = new WeakMap()
    levelStacks.set(levels, byBuilding)
  }
  let elevations = byBuilding.get(buildings)
  if (!elevations) {
    elevations = getAuthoredLevelElevations(
      Object.fromEntries([...levels, ...buildings].map((node) => [node.id, node])),
    )
    byBuilding.set(buildings, elevations)
  }
  const below = findLevelBelowId(levelId, elevations)
  return refs.get(below) ?? EMPTY_WALL_REFS
}

export function getRoofMaterialArray(
  node: RoofNode,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: ColorPreset = 'clay',
  sceneTheme?: string,
  /** Catalog ref for the gable/trim band when unpainted — see `levelWallCladdingRef`. */
  wallCladdingRef: string | null = null,
  sceneMaterials?: SceneMaterials,
  /** Catalog ref for the heel band when unpainted — see `levelWallFaceRef`. */
  wallFaceRef: string | null = null,
): RoofMaterialArray | null {
  return roofMaterialSlots(node, undefined, wallCladdingRef, wallFaceRef).map((slot) =>
    materialForGeometrySlot(slot, 'front', {
      materials: sceneMaterials,
      shading,
      textures,
      colorPreset,
      sceneTheme,
    }),
  ) as RoofMaterialArray
}
