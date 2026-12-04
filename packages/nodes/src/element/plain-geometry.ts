import type { AnyNode, AnyNodeId, ElementNode } from '@pascal-app/core'
import { createElementTransformResolver } from '@pascal-app/core/element-transform'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { cutHoles, resolveElementCuts } from './cuts'
import { partParams, rowParams } from './params'
import { buildElementRecipe, recipeSurface } from './recipes'
import { decodeElementGeometry } from './serialized'
import { buildElementTemplate } from './template'

export type ElementGeometryDeps = { nodes?: Record<string, JsonValue> }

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
    if (id && value?.type !== 'element-type') throw new Error(`Missing element type: ${id}`)
    return value?.type === 'element-type' ? value : undefined
  }
  const type = typeOf(node.typeId)
  const contracts = node.contracts ?? type?.contracts
  const cuts = resolveElementCuts(node, nodes, contracts)
  if (cuts.length && type?.parts?.length) throw new Error('Composite host cuts are not supported')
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
  for (const row of node.placements?.rows ?? [undefined]) {
    if (row?.suppressed) continue
    const baseParams = rowParams(type, node, row)
    const baseSlots = { ...type?.slots, ...node.slots, ...row?.slotOverrides }
    for (const part of type?.parts?.length ? type.parts : [undefined]) {
      if (part && row?.detachedParts?.includes(part.partId)) continue
      const partType = typeOf(part?.typeId)
      const override = part ? row?.partOverrides?.[part.partId] : undefined
      const params = part ? partParams(baseParams, part, partType, row) : baseParams
      const appearance = part
        ? { ...(partType ? partType.slots : baseSlots), ...override?.slotOverrides }
        : baseSlots
      const shape = part
        ? (part.shape ?? partType?.shapeSource)
        : (node.shapeSource ?? type?.shapeSource)
      if (!shape || shape.kind === 'none') {
        if (cuts.some((c) => c.placementId === row?.placementId))
          throw new Error('Cut host has no geometry')
        continue
      }
      const ownCuts = cuts.filter((c) => c.placementId === row?.placementId)
      if (
        ownCuts.length &&
        (shape.kind !== 'recipe' ||
          !['pascal:extruded-slab', 'pascal:extruded-plate'].includes(shape.recipeId))
      )
        throw new Error('Shape source does not accept analytic cuts')
      const shapeContracts = part ? partType?.contracts : contracts
      const built =
        shape.kind === 'recipe'
          ? buildElementRecipe(
              shape.recipeId,
              shape.version,
              params,
              detail,
              shapeContracts,
              ownCuts.length
                ? cutHoles(
                    recipeSurface(shape.recipeId, params, shapeContracts),
                    ownCuts,
                    row?.placementId,
                  )
                : [],
            )
          : shape.kind === 'template'
            ? buildElementTemplate(shape, params, detail)
            : decodeElementGeometry(shape.plainGeometry, detail)
      const hash = built.geometryHash
      const address = { nodeId: node.id, placementId: row?.placementId, partId: part?.partId }
      const transform = transforms.resolve(address)
      for (const sourcePart of built.parts) {
        const sourceSlot = built.materialSlots.find(
          (slot) => slot.slotId === sourcePart.materialSlot,
        )!
        const descriptor = {
          ...sourceSlot,
          materialRef: appearance[sourceSlot.slotId] ?? sourceSlot.materialRef,
        }
        const slotId = JSON.stringify(
          Object.entries(descriptor).sort(([a], [b]) => a.localeCompare(b)),
        )
        if (!slots.has(slotId)) slots.set(slotId, { ...descriptor, slotId })
        const sourceLocalMatrix = Array.from(
          sourcePart.localMatrix ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        )
        const key = `${hash}:${geometryBufferHash(sourcePart)}:${JSON.stringify(sourceLocalMatrix)}:${sourcePart.partId}:${slotId}`
        let bucket = buckets.get(key)
        if (!bucket) {
          bucket = {
            part: {
              ...sourcePart,
              localMatrix: undefined,
              partId: `shape-${buckets.size}`,
              materialSlot: slotId,
              geometryMetadata: {
                ...sourcePart.geometryMetadata,
                geometryHash: hash,
                // Export extracts buffers before instancing; Float32 instance poses lose this precision.
                sourceLocalMatrix,
              },
              castShadow: true,
              receiveShadow: true,
            },
            matrices: [],
            keys: [],
          }
          buckets.set(key, bucket)
        }
        // Plain adapters apply localMatrix after instances; fold source-local first instead.
        const matrix = sourcePart.localMatrix
        if (matrix) {
          const composed = new Float64Array(16)
          for (let col = 0; col < 4; col++)
            for (let r = 0; r < 4; r++)
              for (let k = 0; k < 4; k++)
                composed[col * 4 + r]! += transform[k * 4 + r]! * matrix[col * 4 + k]!
          bucket.matrices.push(...composed)
        } else bucket.matrices.push(...transform)
        bucket.keys.push(
          `${node.id}${row ? `#${row.placementId}` : ''}${part ? `/${part.partId}` : ''}`,
        )
      }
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
      // Layout identity retains multiplicity but ignores bucket splits caused by materials.
      geometry: parts
        .flatMap((part) => {
          const hash = geometryBufferHash(part)
          return Array.from({ length: part.instanceMatrices.length / 16 }, (_, index) =>
            JSON.stringify([
              hash,
              Array.from(part.instanceMatrices.slice(index * 16, index * 16 + 16)),
            ]),
          )
        })
        .sort(),
    }),
    detail,
    depsVersion,
    previewGeneration,
  }
}
