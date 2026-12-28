/**
 * Property sets and quantities carried across the round trip.
 *
 * The converter builds Pascal nodes from geometry; IFC property sets and element
 * quantities are the *non-geometric* half of a building element and used to be
 * dropped without a word. This module reads them once per product and parks
 * them on the node's open `metadata` object, and the IFC writer re-emits them.
 * Names are kept as authored, so a `MutinyBIM_*`, `Pset_WallCommon` or
 * project-specific set is reproduced verbatim, and each property keeps its IFC
 * value type. Lengths, areas, volumes and plane angles are stored in SI units
 * (from the value's own unit when it names one, else the project's), because
 * the writer declares metres and radians and the source may not.
 *
 * Only single values survive. An enumerated, bounded or list-valued property has
 * no single slot, so it is counted in `skippedProperties` instead of being turned
 * into something it is not; so is a measure in a unit this module cannot scale.
 */
import type { AnyNode } from '@pascal-app/core'
import * as WebIFC from 'web-ifc'
import { namedUnitFactor } from './units'

/** A property value and its IFC type, e.g. `{ type: 'IFCLENGTHMEASURE', value: 0.2 }`. */
export type StoredPropertyValue = { type: string; value: string | number | boolean }
export type StoredQuantityKind = 'length' | 'area' | 'volume' | 'count'

/** Quantities keep their kind: a 2.9 m height must not come back as 2.9 m². */
export type StoredQuantity = { value: number; kind: StoredQuantityKind }

export interface StoredElementProperties {
  ifcPsets?: Record<string, Record<string, StoredPropertyValue>>
  ifcQuantities?: Record<string, Record<string, StoredQuantity>>
}

/** SI factor of the project's unit for each measure this module scales. */
export type ProjectUnitScale = Record<'length' | 'area' | 'volume' | 'planeAngle', number>

export interface ProjectUnits extends ProjectUnitScale {
  /** Unit types the project assigns in something other than their SI unit (see `units.ts`). */
  nonSiUnitTypes: ReadonlySet<string>
}

export interface ImportedPropertyStats {
  /** Property sets attached to a surviving node. */
  psets: number
  /** Element quantity sets attached to a surviving node. */
  quantities: number
  /** Nodes that received at least one of either. */
  elements: number
  /** Single properties without a single value (lists, enums) or in a unit that cannot be scaled. */
  skippedProperties: number
  /** Property sets whose owner element did not survive conversion (merged away). */
  orphanedSets: number
}

const MEASURE_UNITS: Record<string, keyof ProjectUnitScale> = {
  IFCLENGTHMEASURE: 'length',
  IFCPOSITIVELENGTHMEASURE: 'length',
  IFCNONNEGATIVELENGTHMEASURE: 'length',
  IFCAREAMEASURE: 'area',
  IFCVOLUMEMEASURE: 'volume',
  IFCPLANEANGLEMEASURE: 'planeAngle',
  IFCPOSITIVEPLANEANGLEMEASURE: 'planeAngle',
}

/** Measures without a unit: kept as they are whatever the project assigns. */
const DIMENSIONLESS_MEASURES = new Set([
  'IFCCOUNTMEASURE',
  'IFCNUMERICMEASURE',
  'IFCRATIOMEASURE',
  'IFCPOSITIVERATIOMEASURE',
  'IFCNORMALISEDRATIOMEASURE',
  'IFCDESCRIPTIVEMEASURE',
])

/** The IfcUnitEnum / IfcDerivedUnitEnum name of a measure: IFCMASSMEASURE → MASSUNIT. */
function measureUnitType(type: string): string {
  return `${type.replace(/^IFC(POSITIVE|NONNEGATIVE)?/, '').replace(/MEASURE$/, '')}UNIT`
}

const QUANTITY_KINDS: Array<{ type: number; kind: StoredQuantityKind; attribute: string }> = [
  { type: WebIFC.IFCQUANTITYLENGTH, kind: 'length', attribute: 'LengthValue' },
  { type: WebIFC.IFCQUANTITYAREA, kind: 'area', attribute: 'AreaValue' },
  { type: WebIFC.IFCQUANTITYVOLUME, kind: 'volume', attribute: 'VolumeValue' },
  { type: WebIFC.IFCQUANTITYCOUNT, kind: 'count', attribute: 'CountValue' },
]

/** Unwraps web-ifc's `{ value }` / `{ label, value }` value selects. */
function scalarValue(value: unknown): string | number | boolean | null {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return value
  if (!value || typeof value !== 'object') return null
  const inner = (value as { value?: unknown }).value
  if (typeof inner === 'string' || typeof inner === 'number' || typeof inner === 'boolean')
    return inner
  return null
}

/** Express ids behind a single reference, a list of them, or a set-valued select. */
export function referencedIds(value: unknown): number[] {
  if (Array.isArray(value)) return value.flatMap(referencedIds)
  if (!value || typeof value !== 'object') return []
  const inner = (value as { value?: unknown }).value
  if (typeof inner === 'number') return [inner]
  // A set-valued select lists bare express ids.
  return Array.isArray(inner)
    ? inner.flatMap((item) => (typeof item === 'number' ? [item] : referencedIds(item)))
    : []
}

/**
 * One IfcPhysicalSimpleQuantity in SI: scaled by its own Unit when it names one,
 * else by the project's unit for its kind. Null when it is of a kind this module
 * does not carry, has no number, or names a unit that cannot be scaled.
 */
export function readQuantity(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  quantityId: number,
  projectUnits: ProjectUnitScale,
): { name: string; quantity: StoredQuantity } | null {
  const entry = QUANTITY_KINDS.find(
    (candidate) => candidate.type === ifcApi.GetLineType(modelID, quantityId),
  )
  if (!entry) return null
  const quantity = ifcApi.GetLine(modelID, quantityId)
  const name = quantity?.Name?.value
  const value = scalarValue(quantity?.[entry.attribute])
  if (typeof name !== 'string' || typeof value !== 'number') return null
  if (entry.kind === 'count') return { name, quantity: { value, kind: 'count' } }
  const unitId = referencedIds(quantity.Unit)[0]
  const scale =
    unitId === undefined ? projectUnits[entry.kind] : namedUnitFactor(ifcApi, modelID, unitId)
  return scale === null ? null : { name, quantity: { value: value * scale, kind: entry.kind } }
}

export function readPropertyValue(
  ifcApi: WebIFC.IfcAPI,
  modelID: number,
  property: { NominalValue?: unknown; Unit?: unknown },
  projectUnits: ProjectUnits,
): StoredPropertyValue | null {
  // SI factor of a value: its own unit when it names one, else the project's.
  const unitScale = (unitRef: unknown, kind: keyof ProjectUnitScale): number | null => {
    const unitId = referencedIds(unitRef)[0]
    return unitId === undefined ? projectUnits[kind] : namedUnitFactor(ifcApi, modelID, unitId)
  }

  const nominal = property?.NominalValue
  let value = scalarValue(nominal)
  if (value === null) {
    return null
  }
  // web-ifc names a typed value's IFC type in `name` (`label` in older builds).
  const declared =
    (nominal as { name?: unknown } | null)?.name ?? (nominal as { label?: unknown } | null)?.label
  const type =
    typeof declared === 'string' && declared
      ? declared.toUpperCase()
      : typeof value === 'number'
        ? 'IFCREAL'
        : typeof value === 'boolean'
          ? 'IFCBOOLEAN'
          : 'IFCLABEL'
  const measure = MEASURE_UNITS[type]
  if (measure && typeof value === 'number') {
    const scale = unitScale(property.Unit, measure)
    if (scale === null) {
      return null
    }
    value *= scale
  } else if (
    referencedIds(property.Unit).length > 0 ||
    (type.endsWith('MEASURE') &&
      !DIMENSIONLESS_MEASURES.has(type) &&
      projectUnits.nonSiUnitTypes.has(measureUnitType(type)))
  ) {
    // The writer assigns no unit of this type, so a reader takes the value in
    // its SI unit; one in any other unit would come back wrong.
    return null
  }
  return { type, value }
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
  projectUnits: ProjectUnits,
): ImportedPropertyStats {
  const stats: ImportedPropertyStats = {
    psets: 0,
    quantities: 0,
    elements: 0,
    skippedProperties: 0,
    orphanedSets: 0,
  }
  type Sets<T> = Map<string, Map<string, T>>
  const psetsByNode = new Map<string, Sets<StoredPropertyValue>>()
  const quantitiesByNode = new Map<string, Sets<StoredQuantity>>()
  const attach = <T>(
    byNode: Map<string, Sets<T>>,
    nodeId: string,
    setName: string,
    members: Map<string, T>,
  ) => {
    const sets = byNode.get(nodeId) ?? new Map<string, Map<string, T>>()
    byNode.set(nodeId, sets)
    const set = sets.get(setName) ?? new Map<string, T>()
    sets.set(setName, set)
    for (const [memberName, member] of members) set.set(memberName, member)
  }

  const readProperties = (definition: any) => {
    const properties = new Map<string, StoredPropertyValue>()
    for (const propertyId of referencedIds(definition.HasProperties)) {
      const property = ifcApi.GetLine(modelID, propertyId)
      const propertyName = property?.Name?.value
      const read = readPropertyValue(ifcApi, modelID, property, projectUnits)
      if (typeof propertyName !== 'string' || !read) {
        stats.skippedProperties++
        continue
      }
      const { type, value } = read
      properties.set(propertyName, { type, value })
    }
    return properties
  }

  const readQuantities = (definition: any) => {
    const quantities = new Map<string, StoredQuantity>()
    for (const quantityId of referencedIds(definition.Quantities)) {
      const read = readQuantity(ifcApi, modelID, quantityId, projectUnits)
      if (read) quantities.set(read.name, read.quantity)
      else stats.skippedProperties++
    }
    return quantities
  }

  const rels = ifcApi.GetLineIDsWithType(modelID, WebIFC.IFCRELDEFINESBYPROPERTIES)
  for (let i = 0; i < rels.size(); i++) {
    const rel = ifcApi.GetLine(modelID, rels.get(i))
    const owners = referencedIds(rel?.RelatedObjects).flatMap((expressID) => {
      const nodeId = expressIdToNodeId.get(expressID)
      return nodeId && nodes[nodeId] ? [nodeId] : []
    })
    // IFC4 lets one relationship carry a set of definitions.
    for (const definitionId of referencedIds(rel?.RelatingPropertyDefinition)) {
      const definition = ifcApi.GetLine(modelID, definitionId)
      const name = definition?.Name?.value
      if (typeof name !== 'string' || !name) continue
      if (owners.length === 0) {
        stats.orphanedSets++
        continue
      }
      const definitionType = ifcApi.GetLineType(modelID, definitionId)
      if (definitionType === WebIFC.IFCPROPERTYSET) {
        const properties = readProperties(definition)
        if (properties.size === 0) continue
        for (const nodeId of owners) attach(psetsByNode, nodeId, name, properties)
        stats.psets += owners.length
      } else if (definitionType === WebIFC.IFCELEMENTQUANTITY) {
        const quantities = readQuantities(definition)
        if (quantities.size === 0) continue
        for (const nodeId of owners) attach(quantitiesByNode, nodeId, name, quantities)
        stats.quantities += owners.length
      }
    }
  }

  // Object.fromEntries defines every key as an own property, `__proto__` included.
  const toRecord = <T>(sets: Sets<T> | undefined) =>
    sets
      ? Object.fromEntries([...sets].map(([setName, set]) => [setName, Object.fromEntries(set)]))
      : undefined
  for (const nodeId of new Set([...psetsByNode.keys(), ...quantitiesByNode.keys()])) {
    const node = nodes[nodeId]
    if (!node) continue
    const bundle: StoredElementProperties = {}
    const psets = toRecord(psetsByNode.get(nodeId))
    const quantities = toRecord(quantitiesByNode.get(nodeId))
    if (psets) bundle.ifcPsets = psets
    if (quantities) bundle.ifcQuantities = quantities
    // Keep the flat metadata view for existing readers, projected from the
    // same SI values as the typed round-trip data.
    const properties = Object.fromEntries(
      Object.entries({ ...psets, ...quantities }).map(([name, values]) => [
        name,
        Object.fromEntries(Object.entries(values).map(([key, member]) => [key, member.value])),
      ]),
    )
    nodes[nodeId] = {
      ...node,
      metadata: { ...(node.metadata ?? {}), ...bundle, properties },
    } as AnyNode
    stats.elements++
  }
  return stats
}
