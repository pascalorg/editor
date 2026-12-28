import {
  geometryBounds,
  geometryHash,
  type PlainGeometryInput,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import { groupedGeometryToPlain } from '@pascal-app/viewer/geometry'
import { BufferGeometry, Float32BufferAttribute, Matrix4 } from 'three'
import { wallBand } from './band'

export type ScriptSurface = {
  key: string
  name: string
  slotId: string
  materialRef?: string
  matrix: number[]
  positions: number[]
  normals?: number[]
  uv?: number[]
  indices?: number[]
  groups: { start: number; count: number; materialIndex?: number }[]
}

/** Bake the authored local frame before clipping. Face decorations are open surfaces. */
export function scriptGeometry(
  input: PlainGeometryInput<{ type: string }>,
  surfaces: ScriptSurface[],
): PlainGeometryResult {
  const builds = surfaces.map((surface) => {
    const source = new BufferGeometry()
    source.setAttribute('position', new Float32BufferAttribute(surface.positions, 3))
    if (surface.normals)
      source.setAttribute('normal', new Float32BufferAttribute(surface.normals, 3))
    if (surface.uv) source.setAttribute('uv', new Float32BufferAttribute(surface.uv, 2))
    if (surface.indices) source.setIndex(surface.indices)
    source.groups = surface.groups
    const transform = new Matrix4().fromArray(surface.matrix)
    source.applyMatrix4(transform)
    if (transform.determinant() < 0) {
      const indices = source.index
        ? Array.from(source.index.array)
        : Array.from({ length: source.getAttribute('position').count }, (_, i) => i)
      for (let i = 0; i < indices.length; i += 3)
        [indices[i], indices[i + 2]] = [indices[i + 2]!, indices[i]!]
      source.setIndex(indices)
    }
    const output = input.band ? wallBand(source, input.band, null) : source
    try {
      return groupedGeometryToPlain(
        output,
        input,
        [{ slotId: surface.slotId, materialRef: surface.materialRef }],
        () => ({
          name: surface.name,
          partId: surface.key,
          parentId: input.node.type === 'wall' ? undefined : `${surface.key}-pose`,
          pickable: input.node.type !== 'wall',
          metadata: { authoredMaterial: surface.key, slotId: surface.slotId },
        }),
      )
    } finally {
      if (source !== output) output.dispose()
      source.dispose()
    }
  })
  const parts = builds.flatMap((build) => build.parts)
  for (const part of parts)
    if (part.pickable)
      part.pickRanges = [
        {
          start: 0,
          count: part.indices?.length ?? part.positions.length / 3,
          subId: part.materialSlot,
        },
      ]
  return {
    parts,
    groups:
      input.node.type === 'wall'
        ? undefined
        : surfaces.map((s) => ({
            id: `${s.key}-pose`,
            name: s.name,
            matrix: new Matrix4().toArray(),
          })),
    materialSlots: builds.flatMap((build) => build.materialSlots),
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: input.node.type,
      builderVersion: 1,
      detail: input.detail,
      geometry: builds.map((b) => b.geometryHash),
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
  }
}
