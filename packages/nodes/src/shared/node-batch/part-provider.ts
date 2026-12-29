import { getUnhighlightedMaterial } from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import type { BufferGeometry, Material, Mesh } from 'three'
import { splitGroupedGeometry } from './grouped'
import { mergedMaterial } from './implied'
import { canBatchItemMaterial } from './static-meshes'

type StaticPart = {
  geometry: BufferGeometry
  material: Material
  partIndex?: number
}

/** Providers describe a whole mounted drawable. Returning no parts leaves ownership live. */
export type StaticPartProvider = (
  mesh: Mesh,
  kind: string,
  inferred: boolean,
) => readonly StaticPart[]

export const mountedStaticParts: StaticPartProvider = (mesh, kind, inferred) => {
  const { geometry, material } = mesh
  if (!geometry || geometry.userData.placeholder || 'isBatchedMesh' in mesh || !material) return []
  const grouped = Array.isArray(material)
  if (grouped && (inferred || !geometry.userData.plainGroups || 'isInstancedMesh' in mesh))
    return []
  const palette = (grouped ? material : [material]).map((m) => m && getUnhighlightedMaterial(m))
  const admission = RenderCompiler.admitStaticMesh(mesh, palette)
  if (admission.owner === 'live') return []
  if (
    kind === 'item' &&
    admission.ranges.some((range) => !canBatchItemMaterial(palette[range.materialIndex]!))
  )
    return []
  if (grouped) {
    return Array.from(splitGroupedGeometry(geometry, admission.ranges), ([partIndex, part]) => ({
      geometry: part,
      material: palette[partIndex]!,
      partIndex,
    }))
  }
  const source = palette[0]!
  return [{ geometry, material: inferred ? mergedMaterial(source) : source }]
}
