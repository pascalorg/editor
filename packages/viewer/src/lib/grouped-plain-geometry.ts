import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type MaterialSlotDescriptor,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { BufferAttribute, BufferGeometry } from 'three'

/** Split the authored draw ranges without changing their triangle order or surface identity. */
export function groupedGeometryToPlain(
  geometry: BufferGeometry,
  input: PlainGeometryInput<{ type: string; shapeSource?: { kind: string; recipeId?: string } }>,
  slots: readonly MaterialSlotDescriptor[],
  identify?: (materialIndex: number) => Partial<PlainMeshPart>,
): PlainGeometryResult {
  const { type, shapeSource } = input.node
  const builderId = shapeSource?.kind === 'native' ? (shapeSource.recipeId ?? type) : type
  const position = geometry.getAttribute('position')
  if (geometry.userData?.placeholder === true || !position || position.count === 0) {
    return {
      parts: [],
      materialSlots: slots,
      bounds: [0, 0, 0, 0, 0, 0],
      geometryHash: geometryHash({
        builderId,
        builderVersion: 1,
        detail: input.detail,
        geometry: [],
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  }
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
  const groups = geometry.groups.length
    ? geometry.groups
    : [{ start: 0, count: geometry.index?.count ?? position.count, materialIndex: 0 }]
  const parts: PlainMeshPart[] = []
  for (const [i, group] of groups.entries()) {
    if (!group.count) continue
    const materialIndex = group.materialIndex ?? 0
    const vertices = new Map<number, number>()
    const indices: number[] = []
    for (let j = group.start; j < group.start + group.count; j++) {
      const vertex = geometry.index?.getX(j) ?? j
      if (!vertices.has(vertex)) vertices.set(vertex, vertices.size)
      indices.push(vertices.get(vertex)!)
    }
    const attribute = (name: string, size: number) => {
      const source = geometry.getAttribute(name)
      if (!source) return undefined
      const result = new Float32Array(vertices.size * size)
      let offset = 0
      for (const vertex of vertices.keys())
        for (let component = 0; component < size; component++)
          result[offset++] = source.getComponent(vertex, component)
      return result
    }
    const positions = attribute('position', 3)!
    const bounds: [number, number, number, number, number, number] = [
      Infinity,
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
      -Infinity,
    ]
    for (let j = 0; j < positions.length; j++) {
      const axis = j % 3
      bounds[axis] = Math.min(bounds[axis]!, positions[j]!)
      bounds[axis + 3] = Math.max(bounds[axis + 3]!, positions[j]!)
    }
    const part: PlainMeshPart = {
      partId: `group-${i}`,
      materialSlot: slots[materialIndex]?.slotId ?? String(materialIndex),
      positions,
      normals: attribute('normal', 3)!,
      uvs: attribute('uv', 2),
      uvs2: attribute('uv2', 2),
      colors: attribute('color', 3),
      indices: geometry.index
        ? vertices.size > 65535
          ? new Uint32Array(indices)
          : new Uint16Array(indices)
        : undefined,
      bounds,
      castShadow: true,
      receiveShadow: true,
      ...identify?.(materialIndex),
    }
    part.bufferHash = geometryBufferHash(part)
    parts.push(part)
  }
  return {
    parts,
    materialSlots: slots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId,
      builderVersion: 1,
      detail: input.detail,
      geometry: parts.map((part) => ({
        slot: part.materialSlot,
        buffers: part.bufferHash ?? geometryBufferHash(part),
        pickRanges: part.pickRanges ?? null,
      })),
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}

/** The legacy editing island keeps its grouped mesh and face indices at this boundary. */
export function plainToGroupedGeometry(result: PlainGeometryResult): BufferGeometry {
  const geometry = new BufferGeometry()
  const indexed = result.parts.some((part) => part.indices)
  const slots = new Map(result.materialSlots.map((slot, index) => [slot.slotId, index]))
  const attributes = {
    position: 'positions',
    normal: 'normals',
    uv: 'uvs',
    uv2: 'uvs2',
    color: 'colors',
  } as const
  for (const [name, key] of Object.entries(attributes)) {
    const size = name === 'uv' || name === 'uv2' ? 2 : 3
    if (!result.parts.some((part) => part[key])) continue
    const count = result.parts.reduce((sum, part) => sum + part.positions.length / 3, 0)
    const data = new Float32Array(count * size)
    let offset = 0
    for (const part of result.parts) {
      const source = part[key]
      for (let j = 0; j < part.positions.length / 3; j++) {
        const vertex = j
        for (let c = 0; c < size; c++) data[offset++] = source?.[vertex * size + c] ?? 0
      }
    }
    geometry.setAttribute(name, new BufferAttribute(data, size))
  }
  if (indexed) {
    const indices: number[] = []
    let offset = 0
    for (const part of result.parts) {
      for (let j = 0; j < (part.indices?.length ?? part.positions.length / 3); j++)
        indices.push(offset + (part.indices?.[j] ?? j))
      offset += part.positions.length / 3
    }
    geometry.setIndex(indices)
  }
  let start = 0
  for (const part of result.parts) {
    const count = part.indices?.length ?? part.positions.length / 3
    geometry.addGroup(start, count, slots.get(part.materialSlot) ?? 0)
    start += count
  }
  if (!start) {
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(9), 3))
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array(9), 3))
    geometry.setAttribute('uv', new BufferAttribute(new Float32Array(6), 2))
    geometry.setAttribute('uv2', new BufferAttribute(new Float32Array(6), 2))
    // Deliberately no groups and no `plainGroups`: count-0 groups crash MeshBVH
    // and empty placeholders must never join a batch.
    geometry.userData.placeholder = true
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    return geometry
  }
  geometry.userData.plainGroups = true
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  return geometry
}
