import type { PipeSegmentNode } from '@pascal-app/core'
import {
  geometryBounds,
  geometryHash,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { type BufferGeometry, type Material, Mesh, MeshStandardMaterial, Vector3 } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import { buildResolvedRunHangers } from '../shared/run-hangers'
import { buildPipeSegmentGeometry } from './geometry'

type Point = [number, number, number]
/** Resolved in level coordinates; no host lookup or callback crosses the build boundary. */
export type PipeSegmentGeometryDeps = {
  hangers: { center: Point; anchor: Point; direction: Point }[]
}

export const buildPlainPipeSegmentGeometry: PlainGeometryBuilder<
  PipeSegmentNode,
  PipeSegmentGeometryDeps
> = (input) => {
  const { node, detail, depsVersion, previewGeneration } = input
  const origin = node.path[0] ?? [0, 0, 0]
  const relative = (point: Point) => point.map((value, axis) => value - origin[axis]!)
  const hangers = node.autoHangers ? input.deps.hangers : []
  const hash = geometryHash({
    builderId: 'pipe-segment',
    builderVersion: 1,
    detail,
    geometry: {
      path: node.path.map(relative),
      diameter: node.diameter,
      hangerStyle: hangers.length ? (node.hangerStyle ?? 'single') : null,
      hangers: hangers.map(({ center, anchor, direction }) => ({
        center: relative(center),
        anchor: relative(anchor),
        direction,
      })),
    },
  })
  const group = buildPipeSegmentGeometry({ ...node, autoHangers: false })
  if (hangers.length)
    group.add(
      buildResolvedRunHangers(
        node,
        hangers.map(({ center, anchor, direction }) => ({
          center: new Vector3(...center),
          anchor: new Vector3(...anchor),
          direction: new Vector3(...direction),
        })),
      ),
    )
  const parts: PlainMeshPart[] = []
  const slots = new Map<string, MaterialSlotDescriptor>()
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<Material>()
  group.updateMatrixWorld(true)
  // Take ownership of every transient resource before copying, including on failure.
  group.traverse((object) => {
    if (!(object instanceof Mesh)) return
    geometries.add(object.geometry)
    for (const material of Array.isArray(object.material) ? object.material : [object.material])
      materials.add(material)
  })
  try {
    group.traverse((object) => {
      if (!(object instanceof Mesh)) return
      const material = object.material
      if (!(material instanceof MeshStandardMaterial))
        throw new Error('Expected one standard material per pipe part')
      const slotId = object.parent?.name === 'auto-hangers' ? 'hanger' : 'body'
      slots.set(slotId, {
        slotId,
        default: {
          color: `#${material.color.getHexString()}`,
          metalness: material.metalness,
          roughness: material.roughness,
          opacity: material.opacity,
          transparent: material.transparent,
        },
      })
      const part = copyPlainMeshPart(
        object.geometry,
        `${parts.length}:${object.name || 'support'}`,
        slotId,
        object.matrixWorld,
      )
      parts.push({
        ...part,
        surfaceRole: 'furnishing',
        ifcRole: slotId === 'body' ? 'IfcPipeSegment' : 'IfcDiscreteAccessory',
        castShadow: object.castShadow,
        receiveShadow: object.receiveShadow,
        occluder: !material.transparent,
      })
    })
  } finally {
    for (const geometry of geometries) geometry.dispose()
    for (const material of materials) material.dispose()
  }
  return {
    parts,
    materialSlots: [...slots.values()],
    bounds: geometryBounds(parts),
    geometryHash: hash,
    detail,
    depsVersion,
    previewGeneration,
  }
}
