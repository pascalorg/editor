import {
  getCurtainWallConfig,
  getMaterialPresetByRef,
  type SceneMaterial,
  type SceneMaterialId,
  type WallNode,
} from '@pascal-app/core'
import {
  getMaterialsForWall,
  type RenderShading,
  resolveMaterialRef,
  type WallMaterialOverride,
  type WallMaterials,
  type WallUnderpinningPalette,
} from '@pascal-app/viewer'
import type { Material } from 'three'
import { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { createRailingWallMaterials } from './railing-wall-materials'

export function createCurtainWallMaterials(
  wall: WallNode,
  shading: RenderShading,
  materials?: Record<SceneMaterialId, SceneMaterial>,
): WallMaterialOverride {
  const config = getCurtainWallConfig(wall)
  const isExteriorCurtain =
    wall.frontSide === 'exterior' ||
    wall.backSide === 'exterior' ||
    (!wall.frontSide && !wall.backSide)
  return {
    hash: JSON.stringify({
      config,
      isExteriorCurtain,
      slots: ['curtain-frame', 'curtain-glass', 'curtain-solid'].map((slot) => {
        const ref = wall.slots?.[slot]
        return [
          ref,
          ref?.startsWith('scene:') ? materials?.[ref.slice(6) as SceneMaterialId] : null,
          getMaterialPresetByRef(ref),
        ]
      }),
    }),
    create: () => {
      const owned: Material[] = []
      const visible = ['frame', 'glass', 'solid'].map((role) => {
        const ref = wall.slots?.[`curtain-${role}`]
        const override = ref ? resolveMaterialRef(ref, materials, shading) : undefined
        const glass = role === 'glass'
        if (override) {
          if (!glass || !override.transparent) return override
          // Clone before tagging glass role so shared library/scene materials stay isolated.
          const cloned = override.clone()
          cloned.userData = {
            ...cloned.userData,
            isGlass: true,
            ...(isExteriorCurtain ? { isOpeningGlass: true } : {}),
          }
          cloned.depthWrite = false
          cloned.needsUpdate = true
          owned.push(cloned)
          return cloned
        }
        const color = glass
          ? config.glassColor
          : role === 'frame'
            ? config.frameColor
            : config.solidColor
        const properties = {
          color,
          transparent: glass,
          opacity: glass ? config.glassOpacity : 1,
          depthWrite: !glass,
        }
        const material =
          shading === 'solid'
            ? new MeshLambertNodeMaterial(properties)
            : new MeshStandardNodeMaterial({
                ...properties,
                metalness: role === 'frame' ? 0.65 : 0,
                roughness: glass ? config.glassRoughness : 0.4,
              })
        if (glass) {
          material.userData = {
            ...material.userData,
            isGlass: true,
            ...(isExteriorCurtain ? { isOpeningGlass: true } : {}),
          }
          material.needsUpdate = true
        }
        owned.push(material)
        return material
      })
      return { visible, owned }
    },
  }
}

export function getCurtainAwareWallMaterials(
  wall: WallNode,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: Parameters<typeof getMaterialsForWall>[3] = 'clay',
  sceneTheme?: string,
  materials?: Record<SceneMaterialId, SceneMaterial>,
  finishRefs: readonly string[] = [],
  underpinning?: WallUnderpinningPalette,
): WallMaterials {
  const override = !textures
    ? undefined
    : wall.wallType === 'curtain'
      ? createCurtainWallMaterials(wall, shading, materials)
      : wall.wallType === 'railing'
        ? createRailingWallMaterials(wall, shading, materials)
        : undefined
  return getMaterialsForWall(
    wall,
    shading,
    textures,
    colorPreset,
    sceneTheme,
    materials,
    finishRefs,
    override,
    underpinning,
  )
}
