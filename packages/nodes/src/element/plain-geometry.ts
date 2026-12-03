import {
  type AnyNode,
  type AnyNodeId,
  createElementTransformResolver,
  type ElementNode,
  type ElementTypeNode,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'

export type ElementGeometryDeps = { nodes?: Record<string, JsonValue> }

/** A box in element space: centred in X/Z, resting at Y=0. No rendering dependencies. */
function box(width: number, depth: number, height: number) {
  const x = width / 2,
    z = depth / 2
  const faces = [
    [
      [1, 0, 0],
      [
        [x, 0, z],
        [x, 0, -z],
        [x, height, -z],
        [x, height, z],
      ],
    ],
    [
      [-1, 0, 0],
      [
        [-x, 0, -z],
        [-x, 0, z],
        [-x, height, z],
        [-x, height, -z],
      ],
    ],
    [
      [0, 1, 0],
      [
        [-x, height, z],
        [x, height, z],
        [x, height, -z],
        [-x, height, -z],
      ],
    ],
    [
      [0, -1, 0],
      [
        [-x, 0, -z],
        [x, 0, -z],
        [x, 0, z],
        [-x, 0, z],
      ],
    ],
    [
      [0, 0, 1],
      [
        [-x, 0, z],
        [x, 0, z],
        [x, height, z],
        [-x, height, z],
      ],
    ],
    [
      [0, 0, -1],
      [
        [x, 0, -z],
        [-x, 0, -z],
        [-x, height, -z],
        [x, height, -z],
      ],
    ],
  ] as const
  const positions: number[] = [],
    normals: number[] = [],
    indices: number[] = []
  for (const [normal, corners] of faces) {
    const start = positions.length / 3
    for (const corner of corners) {
      positions.push(...corner)
      normals.push(...normal)
    }
    indices.push(start, start + 1, start + 2, start, start + 2, start + 3)
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint16Array(indices),
    bounds: [-x, 0, -z, x, height, z] as const,
  }
}
const defaults = (type?: ElementTypeNode) =>
  Object.fromEntries(type?.paramSchema.map((p) => [p.id, p.default]) ?? [])

/** Groups by shape and appearance; changing one row never expands its unchanged siblings. */
export const buildPlainElementGeometry: PlainGeometryBuilder<ElementNode, ElementGeometryDeps> = ({
  node,
  deps,
  detail,
  depsVersion,
  previewGeneration,
}) => {
  const nodes = (deps.nodes ?? {}) as unknown as Record<AnyNodeId, AnyNode>
  const typeOf = (id?: AnyNodeId) => {
    const value = id ? nodes[id] : undefined
    return value?.type === 'element-type' ? value : undefined
  }
  const type = typeOf(node.typeId)
  // The outer node frame is mounted by GeometrySystem. Resolve the identical row/part chain
  // in that frame, without baking ancestors (or their world-space roundoff) into instances.
  const localNode: ElementNode = {
    ...node,
    parentId: null,
    hostedBy: undefined,
    position: [0, 0, 0],
    rotation: [0, 0, 0],
  }
  const reader = {
    get: (id: AnyNodeId) => (id === node.id ? localNode : nodes[id]),
    query: () => [],
  }
  const transforms = createElementTransformResolver(reader)
  const buckets = new Map<string, { part: PlainMeshPart; matrices: number[]; keys: string[] }>()
  const slots = new Map<string, MaterialSlotDescriptor>()
  const hashes = new Set<string>()
  for (const row of node.placements?.rows ?? [undefined]) {
    if (row?.suppressed) continue
    const baseParams = {
      ...defaults(type),
      ...type?.params,
      ...node.params,
      ...row?.paramOverrides,
    }
    const baseSlots = { ...type?.slots, ...node.slots, ...row?.slotOverrides }
    for (const part of type?.parts?.length ? type.parts : [undefined]) {
      if (part && row?.detachedParts?.includes(part.partId)) continue
      const partType = typeOf(part?.typeId)
      const override = part ? row?.partOverrides?.[part.partId] : undefined
      const bindings = Object.fromEntries(
        Object.entries(part?.paramBindings ?? {}).flatMap(([key, source]) =>
          source in baseParams ? [[key, baseParams[source]]] : [],
        ),
      )
      const params = part
        ? { ...defaults(partType), ...partType?.params, ...bindings, ...override?.paramOverrides }
        : baseParams
      const appearance = part
        ? { ...(partType ? partType.slots : baseSlots), ...override?.slotOverrides }
        : baseSlots
      const shape = part ? (part.shape ?? partType?.shape) : (node.shape ?? type?.shape)
      if (!shape || shape.kind === 'none') continue
      if (shape.kind !== 'recipe' || shape.recipeId !== 'pascal:box' || shape.version !== 1)
        throw new Error('Unsupported element shape; expected pascal:box version 1')
      const dimensions = ['width', 'depth', 'height'].map((key) => {
        const value = params[key] ?? 1
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
          throw new Error(`Invalid box ${key}`)
        return value
      })
      const hash = geometryHash({
        builderId: shape.recipeId,
        builderVersion: shape.version,
        detail,
        geometry: dimensions,
      })
      hashes.add(hash)
      const slotId = JSON.stringify(
        Object.entries(appearance).sort(([a], [b]) => a.localeCompare(b)),
      )
      if (!slots.has(slotId))
        slots.set(slotId, {
          slotId,
          materialRef: appearance.body,
          default: { color: '#b8bdc5', roughness: 0.7, metalness: 0 },
        })
      const key = `${hash}:${slotId}`
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = {
          part: {
            ...box(dimensions[0]!, dimensions[1]!, dimensions[2]!),
            partId: `shape-${buckets.size}`,
            materialSlot: slotId,
            geometryMetadata: { geometryHash: hash },
            castShadow: true,
            receiveShadow: true,
          },
          matrices: [],
          keys: [],
        }
        buckets.set(key, bucket)
      }
      const address = { nodeId: node.id, placementId: row?.placementId, partId: part?.partId }
      bucket.matrices.push(...transforms.resolve(address))
      bucket.keys.push(
        `${node.id}${row ? `#${row.placementId}` : ''}${part ? `/${part.partId}` : ''}`,
      )
    }
  }
  const parts = [...buckets.values()].map(({ part, matrices, keys }) => ({
    ...part,
    instanceMatrices: new Float32Array(matrices),
    instanceKeys: keys,
  }))
  return {
    parts,
    materialSlots: [...slots.values()],
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'element',
      builderVersion: 1,
      detail,
      geometry: [...hashes].sort(),
    }),
    detail,
    depsVersion,
    previewGeneration,
  }
}
