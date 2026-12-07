import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { BufferAttribute, BufferGeometry, type Material, Matrix4, Vector3 } from 'three'
import { MeshBVH, type SerializedBVH } from 'three-mesh-bvh'
import { mergePage } from './merged-page'
import type { CompilerPrimitive } from './types'

export type PageWorkerEntry = { key: string; part: PlainMeshPart; matrix: number[] }
export type PageWorkerRequest =
  | { kind: 'merge'; entries: PageWorkerEntry[]; origin: number[] }
  | { kind: 'bvh'; part: PlainMeshPart }
export type PageBuffers = {
  attributes: Record<string, { array: Float32Array; itemSize: number }>
  indices?: Uint16Array | Uint32Array
  ranges: [string, { start: number; count: number }][]
}
export type PageWorkerOutput = { merged?: PageBuffers; bvh?: SerializedBVH }

export function partGeometry(part: PlainMeshPart): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(part.normals, 3))
  if (part.uvs) geometry.setAttribute('uv', new BufferAttribute(part.uvs, 2))
  if (part.uvs2) geometry.setAttribute('uv2', new BufferAttribute(part.uvs2, 2))
  if (part.colors) geometry.setAttribute('color', new BufferAttribute(part.colors, 3))
  if (part.indices) geometry.setIndex(new BufferAttribute(part.indices, 1))
  return geometry
}
export function mergedGeometry(buffers: PageBuffers): BufferGeometry {
  const geometry = new BufferGeometry()
  for (const [name, attribute] of Object.entries(buffers.attributes))
    geometry.setAttribute(name, new BufferAttribute(attribute.array, attribute.itemSize))
  if (buffers.indices) geometry.setIndex(new BufferAttribute(buffers.indices, 1))
  return geometry
}
export function buildPageWorkerResult(input: PageWorkerRequest): PageWorkerOutput {
  if (input.kind === 'bvh') {
    const geometry = partGeometry(input.part)
    try {
      return {
        bvh: MeshBVH.serialize(new MeshBVH(geometry, { indirect: true }), { cloneBuffers: false }),
      }
    } finally {
      geometry.dispose()
    }
  }
  const entries = new Map(
    input.entries.map((entry) => [
      entry.key,
      {
        ...entry,
        matrix: new Matrix4().fromArray(entry.matrix),
        material: {} as Material,
      } as CompilerPrimitive,
    ]),
  )
  const sources: BufferGeometry[] = []
  try {
    const { mesh, ranges } = mergePage(
      entries,
      (entry) => {
        const geometry = partGeometry(entry.part)
        sources.push(geometry)
        return geometry
      },
      new Vector3().fromArray(input.origin),
    )
    const geometry = mesh.geometry
    const attributes = Object.fromEntries(
      Object.entries(geometry.attributes).map(([name, attribute]) => [
        name,
        { array: attribute.array as Float32Array, itemSize: attribute.itemSize },
      ]),
    )
    geometry.dispose()
    return {
      merged: {
        attributes,
        indices: geometry.index?.array as Uint16Array | Uint32Array | undefined,
        ranges: [...ranges],
      },
    }
  } finally {
    for (const geometry of sources) geometry.dispose()
  }
}
export function pageTransfers(output: PageWorkerOutput): Transferable[] {
  const arrays = output.merged
    ? [
        ...Object.values(output.merged.attributes).map((attribute) => attribute.array),
        output.merged.indices,
      ]
    : [output.bvh?.index, output.bvh?.indirectBuffer]
  return [
    ...new Set([
      ...arrays.flatMap((array) => (array ? [array.buffer as ArrayBuffer] : [])),
      ...(output.bvh?.roots ?? []),
    ]),
  ]
}
