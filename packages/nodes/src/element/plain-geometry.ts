import { type AnyNode, type AnyNodeId, ELEMENT_RECIPES, type ElementLike } from '@pascal-app/core'
import { createElementTransformResolver } from '@pascal-app/core/element-transform'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { cutHoles, resolveElementCuts } from './cuts'
import { partParams, rowParams } from './params'
import { buildElementRecipe, recipeSurface } from './recipes'
import { decodeElementGeometry } from './serialized'
import { buildElementTemplate } from './template'

export type ElementGeometryDeps = { nodes?: Record<string, JsonValue> }

// IFC often encodes finishes as thin slabs inset flush with their supporting slab.
// Use actual decoded dimensions so edits to the mesh cannot leave a stale depth hint.
function isSurfaceFinish(node: ElementLike, bounds: PlainGeometryResult['bounds']) {
  const bim = node.metadata?.bim
  const covering =
    node.type === 'covering' ||
    (bim && typeof bim === 'object' && 'kind' in bim && bim.kind === 'IfcCovering')
  const slab = node.bimClass === 'slab'
  if (!slab && !covering) return false
  const [x, y, z, X, Y, Z] = bounds
  const thin = Y - y
  return thin <= 0.05 && Math.min(X - x, Z - z) >= Math.max(0.1, thin * 4)
}

/** Groups by shape and appearance; changing one row never expands its unchanged siblings. */
export const buildPlainElementGeometry: PlainGeometryBuilder<ElementLike, ElementGeometryDeps> = ({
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
  const localNode: ElementLike = {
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
  // Per-build ownership: cached typed arrays never outlive the result that owns them.
  const shapes = new Map<string, PlainGeometryResult>()
  const shapeKeys = new WeakMap<object, string>()
  const bufferKeys = new WeakMap<PlainMeshPart, string>()
  const json = (value: unknown): string =>
    JSON.stringify(value, (_key, child) =>
      child && !Array.isArray(child) && typeof child === 'object'
        ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => a.localeCompare(b)))
        : child,
    )
  const shapeKey = (value: object): string => {
    let key = shapeKeys.get(value)
    if (key === undefined) {
      key = json(value)
      shapeKeys.set(value, key)
    }
    return key
  }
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
      const values = part ? partParams(baseParams, part, partType, row) : baseParams
      const appearance = part
        ? {
            ...(partType ? partType.slots : type?.slots),
            ...node.slots,
            ...row?.slotOverrides,
            ...override?.slotOverrides,
          }
        : baseSlots
      const shape = part
        ? (part.shape ?? partType?.shapeSource)
        : (node.shapeSource ?? type?.shapeSource)
      if (!shape || shape.kind === 'none') {
        if (cuts.some((c) => c.host.placementId === row?.placementId))
          throw new Error('Cut host has no geometry')
        continue
      }
      if (shape.kind === 'native')
        throw new Error('Native geometry requires its registered builder')
      const layers = part
        ? partType?.layerSet
        : node.layerSet === undefined
          ? type?.layerSet
          : node.layerSet
      const planar = shape.kind === 'recipe' && ELEMENT_RECIPES[shape.recipeId]?.layers
      const ownCuts = cuts.filter((c) => c.host.placementId === row?.placementId)
      if (ownCuts.length && !planar) throw new Error('Shape source does not accept analytic cuts')
      let shapeContracts = part ? partType?.contracts : contracts
      let params = values
      if (layers && planar) {
        const thickness = layers.layers.reduce((sum, layer) => sum + layer.thickness, 0)
        params = { ...values, thickness }
        if (shapeContracts?.hostsOpening?.length)
          shapeContracts = {
            ...shapeContracts,
            hostsOpening: shapeContracts.hostsOpening.map((surface) => ({ ...surface, thickness })),
          }
      }
      const holes =
        ownCuts.length && shape.kind === 'recipe'
          ? cutHoles(
              recipeSurface(shape.recipeId, params, shapeContracts),
              ownCuts,
              row?.placementId,
            )
          : []
      const section = part ? partType?.profileSet : (node.profileSet ?? type?.profileSet)
      const recipeKey = `${section ? shapeKey(section) : ''}:${shapeKey(shape)}:${json(params)}:${detail}:${shapeContracts ? shapeKey(shapeContracts) : ''}:${json(holes)}`
      let built = shapes.get(recipeKey)
      if (!built) {
        built =
          shape.kind === 'recipe'
            ? buildElementRecipe(
                shape.recipeId,
                shape.version,
                params,
                detail,
                shapeContracts,
                holes,
                section,
              )
            : shape.kind === 'template'
              ? buildElementTemplate(shape, params, detail)
              : decodeElementGeometry(shape.plainGeometry, detail)
        shapes.set(recipeKey, built)
      }
      const finish = shape.kind === 'mesh' && !part && isSurfaceFinish(node, built.bounds)
      const hash = built.geometryHash
      const address = { nodeId: node.id, placementId: row?.placementId, partId: part?.partId }
      const transform = transforms.resolve(address)
      for (const sourcePart of built.parts) {
        const sourceSlot = built.materialSlots.find(
          (slot) => slot.slotId === sourcePart.materialSlot,
        )!
        const descriptor = {
          ...sourceSlot,
          ...(finish && !sourceSlot.variant ? { variant: 'surface-finish' } : {}),
          materialRef: appearance[sourceSlot.slotId] ?? sourceSlot.materialRef,
        }
        const slotId = JSON.stringify(
          Object.entries(descriptor).sort(([a], [b]) => a.localeCompare(b)),
        )
        if (!slots.has(slotId)) slots.set(slotId, { ...descriptor, slotId })
        const sourceLocalMatrix = Array.from(
          sourcePart.localMatrix ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        )
        let bufferKey = bufferKeys.get(sourcePart)
        if (bufferKey === undefined) {
          bufferKey = geometryBufferHash(sourcePart)
          bufferKeys.set(sourcePart, bufferKey)
        }
        const key = `${hash}:${bufferKey}:${JSON.stringify(sourceLocalMatrix)}:${sourcePart.partId}:${slotId}`
        let bucket = buckets.get(key)
        if (!bucket) {
          bucket = {
            part: {
              ...sourcePart,
              localMatrix: undefined,
              partId: `shape-${buckets.size}`,
              materialSlot: slotId,
              metadata: { ...sourcePart.metadata, slotId: sourceSlot.slotId },
              geometryMetadata: {
                ...sourcePart.geometryMetadata,
                geometryHash: hash,
                sourcePartId: sourcePart.partId,
                // Export needs the source-local transform before expanding instances.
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
    instanceMatrices: new Float64Array(matrices),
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
