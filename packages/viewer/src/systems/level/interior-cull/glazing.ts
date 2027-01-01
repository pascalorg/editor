import { type AnyNodeId, sceneRegistry, useDrawnOverrides, useInteractive } from '@pascal-app/core'
import type * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { isLiveOpen } from '../opening-state'
import { isStandInObject } from './item-draws'
import type { LevelCullMetadata } from './level-metadata'

function isTransparentGlassMaterial(
  material: THREE.Material | undefined,
  slotId: unknown,
): boolean {
  if (!material || material.visible === false) return false
  if (material.userData.isOpeningGlass || material.userData.isGlass || slotId === 'glass')
    return true
  if (!material.transparent && !((material as THREE.MeshPhysicalMaterial).transmission > 0))
    return false
  const isPhysical = Boolean(
    (material as { isMeshPhysicalNodeMaterial?: boolean }).isMeshPhysicalNodeMaterial ||
      (material as { isMeshPhysicalMaterial?: boolean }).isMeshPhysicalMaterial,
  )
  return isPhysical || /glass/i.test(material.name ?? '')
}

export function objectHasGlass(root: THREE.Object3D): boolean {
  let found = false
  const visit = (obj: THREE.Object3D): void => {
    if (found || !obj.visible) return
    if (obj instanceof CompilerStandIn) {
      obj.compiler.forEachSource(obj.nodeId, ({ slotId, material }) => {
        found ||= isTransparentGlassMaterial(material, slotId)
      })
      return
    }
    if (isStandInObject(obj) || obj.userData?.compilerProxy || obj.name === 'cutout') return
    const mesh = obj as THREE.Mesh
    if (mesh.isMesh && mesh.material) {
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (let i = 0; i < materials.length; i++) {
        const mat = materials[i]
        if (mat && isTransparentGlassMaterial(mat, mesh.userData.slotId)) {
          found = true
          return
        }
      }
    }
    for (let i = 0; i < obj.children.length; i++) {
      visit(obj.children[i]!)
      if (found) return
    }
  }
  visit(root)
  return found
}

export function isLevelGlazingProtected(levelId: string, meta: LevelCullMetadata): boolean {
  if (meta.openDoorOrUnglazedLevels.has(levelId)) return true

  const interactive = useInteractive.getState()
  const liveOverrides = useDrawnOverrides.getState().overrides
  const openingIds = meta.exteriorOpeningIdsByLevel.get(levelId)
  if (openingIds) {
    for (let i = 0; i < openingIds.length; i++) {
      const id = openingIds[i]!
      const override = liveOverrides.get(id) as
        | {
            openingKind?: unknown
            operationState?: unknown
            swingAngle?: unknown
            segments?: unknown
          }
        | undefined
      if (
        override?.openingKind === 'opening' ||
        (typeof override?.operationState === 'number' && override.operationState !== 0) ||
        (typeof override?.swingAngle === 'number' && override.swingAngle !== 0) ||
        (Array.isArray(override?.segments) &&
          override.segments.some(
            (seg) => (seg as { type?: unknown } | undefined)?.type !== 'panel',
          )) ||
        isLiveOpen(interactive.doors[id as AnyNodeId]) ||
        isLiveOpen(interactive.windows[id as AnyNodeId])
      ) {
        return true
      }
      const obj = sceneRegistry.nodes.get(id)
      if (obj && objectHasGlass(obj)) return true
    }
  }

  const wallIds = meta.exteriorWallIdsByLevel.get(levelId)
  if (wallIds) {
    for (let i = 0; i < wallIds.length; i++) {
      const obj = sceneRegistry.nodes.get(wallIds[i]!)
      if (obj && objectHasGlass(obj)) return true
    }
  }

  return false
}
