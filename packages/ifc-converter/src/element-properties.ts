/**
 * Property sets and quantities carried across the round trip.
 *
 * The converter builds Pascal nodes from geometry; IFC property sets and element
 * quantities are the *non-geometric* half of a building element and used to be
 * dropped without a word. This module reads them once per product and parks them
 * on the node's open `metadata` object, and the IFC writer re-emits them. Names
 * and property values are kept as authored, so a `MutinyBIM_*`,
 * `Pset_WallCommon` or project-specific set is reproduced verbatim. Quantities
 * are the exception: they are stored in SI units, because the writer declares
 * metres and the source may not.
 *
 * Only scalar values survive. An enumerated, bounded or list-valued property has
 * no scalar slot, so it is counted in `skippedProperties` instead of being turned
 * into something it is not.
 */
import type { AnyNode } from '@pascal-app/core'
import * as WebIFC from 'web-ifc'

export type StoredPropertyValue = string | number | boolean
export type StoredQuantityKind = 'length' | 'area' | 'volume' | 'count'

/** Quantities keep their kind: a 2.9 m height must not come back as 2.9 m². */
export type StoredQuantity = { value: number; kind: StoredQuantityKind }

export interface StoredElementProperties {
  ifcPsets?: Record<string, Record<string, StoredPropertyValue>>
  ifcQuantities?: Record<string, Record<string, StoredQuantity>>
}

export interface ImportedPropertyStats {
  /** Property sets attached to a surviving node. */
  psets: number
  /** Element quantity sets attached to a surviving node. */
  quantities: number
  /** Nodes that received at least one of either. */
  elements: number
  /** Single properties without a scalar value (lists, enums, derived). */
  skippedProperties: number
  /** Property sets whose owner element did not survive conversion (merged away). */
  orphanedSets: number
}

/** Unwraps web-ifc's `{ value }` / `{ label, value }` value selects. */
function scalarValue(value: unknown): StoredPropertyValue | null {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return value
  if (!value || typeof value !== 'object') return null
  const inner = (value as { value?: unknown }).value
  if (typeof inner === 'string' || typeof inner === 'number' || typeof inner === 'boolean')
    return inner
  return null
}

/**
 * Reads every IfcRelDefinesByProperties once and attaches the sets to the nodes
 * the converter produced. Called before the IFC model is closed.
 */
export function importElementProperties(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  expressIdToNodeId: ReadonlyMap<number, string>,
  nodes: Record<string, AnyNode>,
  /** SI factor of the project's unit for each quantity kind. */
  unitScale: Record<StoredQuantityKind, number>,
): ImportedPropertyStats {
  const stats: ImportedPropertyStats = {
    psets: 0,
    quantities: 0,
    elements: 0,
    skippedProperties: 0,
    orphanedSets: 0,
  }
  const kinds: Array<{ type: number; kind: StoredQuantityKind; attribute: string }> = [
    { type: WebIFC.IFCQUANTITYLENGTH, kind: 'length', attribute: 'LengthValue' },
    { type: WebIFC.IFCQUANTITYAREA, kind: 'area', attribute: 'AreaValue' },
    { type: WebIFC.IFCQUANTITYVOLUME, kind: 'volume', attribute: 'VolumeValue' },
    { type: WebIFC.IFCQUANTITYCOUNT, kind: 'count', attribute: 'CountValue' },
  ]

  const byNodeId = new Map<string, StoredElementProperties>()
  const rels = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCRELDEFINESBYPROPERTIES)
  for (let i = 0; i < rels.size(); i++) {
    const rel = ifcApi.GetLine(modelID, rels.get(i))
    const definitionRef = rel?.RelatingPropertyDefinition?.value
    if (!definitionRef) continue
    const definition = ifcApi.GetLine(modelID, definitionRef)
    if (!definition) continue
    const name = definition.Name?.value
    if (typeof name !== 'string' || !name) continue
    const relatedExpressIds: number[] = (rel.RelatedObjects ?? []).map(
      (ref: { value: number }) => ref.value,
    )
    const owners = relatedExpressIds.flatMap((expressID) => {
      const nodeId = expressIdToNodeId.get(expressID)
      return nodeId && nodes[nodeId] ? [[expressID, nodeId] as const] : []
    })
    if (owners.length === 0) {
      stats.orphanedSets++
      continue
    }

    const definitionType = ifcApi.GetLineType(modelID, definitionRef)
    const psetType = WebIFC.IFCPROPERTYSET
    const quantityType = WebIFC.IFCELEMENTQUANTITY
    if (definitionType === psetType) {
      const properties: Record<string, StoredPropertyValue> = {}
      for (const propertyRef of definition.HasProperties ?? []) {
        const property = ifcApi.GetLine(modelID, propertyRef.value)
        if (!property) {
          stats.skippedProperties++
          continue
        }
        const propertyName = property.Name?.value
        const value = scalarValue(property.NominalValue)
        if (typeof propertyName !== 'string' || value === null) {
          stats.skippedProperties++
          continue
        }
        properties[propertyName] = value
      }
      if (Object.keys(properties).length === 0) continue
      for (const [, nodeId] of owners) {
        const bundle = byNodeId.get(nodeId) ?? {}
        bundle.ifcPsets = { ...(bundle.ifcPsets ?? {}), [name]: properties }
        byNodeId.set(nodeId, bundle)
        stats.psets++
      }
    } else if (definitionType === quantityType) {
      const quantities: Record<string, StoredQuantity> = {}
      for (const quantityRef of definition.Quantities ?? []) {
        const quantityTypeId = ifcApi.GetLineType(modelID, quantityRef.value)
        const entry = kinds.find((candidate) => candidate.type === quantityTypeId)
        if (!entry) {
          stats.skippedProperties++
          continue
        }
        const quantity = ifcApi.GetLine(modelID, quantityRef.value)
        const quantityName = quantity?.Name?.value
        const value = scalarValue(quantity?.[entry.attribute])
        if (typeof quantityName !== 'string' || typeof value !== 'number') {
          stats.skippedProperties++
          continue
        }
        quantities[quantityName] = { value: value * unitScale[entry.kind], kind: entry.kind }
      }
      if (Object.keys(quantities).length === 0) continue
      for (const [, nodeId] of owners) {
        const bundle = byNodeId.get(nodeId) ?? {}
        bundle.ifcQuantities = { ...(bundle.ifcQuantities ?? {}), [name]: quantities }
        byNodeId.set(nodeId, bundle)
        stats.quantities++
      }
    }
  }

  for (const [nodeId, bundle] of byNodeId) {
    const node = nodes[nodeId]
    if (!node) continue
    nodes[nodeId] = { ...node, metadata: { ...(node.metadata ?? {}), ...bundle } } as AnyNode
    stats.elements++
  }
  return stats
}
