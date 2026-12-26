import {
  type AnyNode,
  type AnyNodeId,
  ancestorOfKind,
  COLLECTION_TEMPLATES,
  type Collection,
  type CollectionId,
  type CollectionTemplateId,
  DEFAULT_UNIT_COLOR,
  generateCollectionId,
  isNativeWall,
  UNIT_KINDS,
  type UnitKind,
  UnitNode,
  type ZoneNode,
} from '@pascal-app/core'
import * as WebIFC from 'web-ifc'

export function importCollections(
  api: WebIFC.IfcAPI,
  modelID: number,
  nodes: Record<string, AnyNode>,
  nodeIds: ReadonlyMap<number, string>,
): Record<CollectionId, Collection> {
  const groups = api.GetLineIDsWithType(modelID, WebIFC.IFCGROUP, true)
  if (groups.size() === 0) return {}
  const properties = new Map<number, Record<string, unknown>>()
  const definitions = api.GetLineIDsWithType(modelID, WebIFC.IFCRELDEFINESBYPROPERTIES)
  for (let i = 0; i < definitions.size(); i++) {
    const rel = api.GetLine(modelID, definitions.get(i))
    if (!rel.RelatingPropertyDefinition?.value) continue
    const definition = api.GetLine(modelID, rel.RelatingPropertyDefinition.value)
    if (definition?.Name?.value !== 'PascalCollection') continue
    const values: Record<string, unknown> = {}
    for (const ref of definition.HasProperties ?? []) {
      const property = api.GetLine(modelID, ref.value)
      if (property?.Name?.value) values[property.Name.value] = property.NominalValue?.value
    }
    for (const ref of rel.RelatedObjects ?? []) properties.set(ref.value, values)
  }

  const members = new Map<number, Set<AnyNodeId>>()
  const assignments = api.GetLineIDsWithType(modelID, WebIFC.IFCRELASSIGNSTOGROUP, true)
  for (let i = 0; i < assignments.size(); i++) {
    const rel = api.GetLine(modelID, assignments.get(i))
    const groupId = rel.RelatingGroup?.value
    if (!groupId) continue
    const ids = members.get(groupId) ?? new Set<AnyNodeId>()
    for (const ref of rel.RelatedObjects ?? []) {
      const id = nodeIds.get(ref.value)
      if (id && nodes[id]) ids.add(id as AnyNodeId)
    }
    members.set(groupId, ids)
  }

  const collections: Record<CollectionId, Collection> = {}
  for (let i = 0; i < groups.size(); i++) {
    const expressId = groups.get(i)
    const group = api.GetLine(modelID, expressId)
    // IfcZone groups represent Pascal Units, imported separately by `importUnits`.
    if (group?.type === WebIFC.IFCZONE) continue
    const ids = members.get(expressId)
    if (!ids?.size) continue
    const values = properties.get(expressId)
    const storedId = values?.CollectionId
    const id =
      typeof storedId === 'string' &&
      storedId.startsWith('collection_') &&
      !Object.hasOwn(collections, storedId)
        ? (storedId as CollectionId)
        : generateCollectionId()
    const template = values?.Template
    collections[id] = {
      id,
      name: (typeof group.Name?.value === 'string' && group.Name.value.trim()) || 'IFC group',
      nodeIds: [...ids],
      ...(typeof template === 'string' && Object.hasOwn(COLLECTION_TEMPLATES, template)
        ? { template: template as CollectionTemplateId }
        : {}),
      ...(typeof values?.Color === 'string' ? { color: values.Color } : {}),
    }
  }
  return collections
}

/** Imports IFC4 `IfcZone` entities as Pascal `UnitNode` groups attached to their building. */
export function importUnits(
  api: WebIFC.IfcAPI,
  modelID: number,
  nodes: Record<string, AnyNode>,
  nodeIds: Map<number, string>,
): number {
  const zones = api.GetLineIDsWithType(modelID, WebIFC.IFCZONE)
  if (zones.size() === 0) return 0

  const unitColors = new Map<number, string>()
  const definitions = api.GetLineIDsWithType(modelID, WebIFC.IFCRELDEFINESBYPROPERTIES)
  for (let i = 0; i < definitions.size(); i++) {
    const rel = api.GetLine(modelID, definitions.get(i))
    if (!rel.RelatingPropertyDefinition?.value) continue
    const definition = api.GetLine(modelID, rel.RelatingPropertyDefinition.value)
    if (definition?.Name?.value !== 'PascalUnit') continue
    for (const ref of definition.HasProperties ?? []) {
      const prop = api.GetLine(modelID, ref.value)
      if (prop?.Name?.value === 'Color' && typeof prop.NominalValue?.value === 'string') {
        for (const objRef of rel.RelatedObjects ?? []) {
          unitColors.set(objRef.value, prop.NominalValue.value)
        }
      }
    }
  }

  const membersByZone = new Map<number, ZoneNode['id'][]>()
  const assignments = api.GetLineIDsWithType(modelID, WebIFC.IFCRELASSIGNSTOGROUP, true)
  for (let i = 0; i < assignments.size(); i++) {
    const rel = api.GetLine(modelID, assignments.get(i))
    const groupId = rel.RelatingGroup?.value
    if (!groupId) continue
    const list = membersByZone.get(groupId) ?? []
    for (const ref of rel.RelatedObjects ?? []) {
      const id = nodeIds.get(ref.value)
      const member = id ? nodes[id] : undefined
      if (member?.type === 'zone' && !list.includes(member.id)) list.push(member.id)
    }
    if (list.length > 0) membersByZone.set(groupId, list)
  }

  const fallbackBuildingId = Object.values(nodes).find((n) => n.type === 'building')?.id
  let imported = 0
  for (let i = 0; i < zones.size(); i++) {
    const expressId = zones.get(i)
    const memberIds = membersByZone.get(expressId)
    if (!memberIds?.length) continue
    const ifcZone = api.GetLine(modelID, expressId)
    const buildingId =
      ancestorOfKind((id) => nodes[id], nodes[memberIds[0]!], 'building') ?? fallbackBuildingId
    if (!buildingId) continue
    const building = nodes[buildingId]
    if (building?.type !== 'building') continue
    const rawKind = typeof ifcZone.ObjectType?.value === 'string' ? ifcZone.ObjectType.value : ''
    const kind: UnitKind = (UNIT_KINDS as readonly string[]).includes(rawKind)
      ? (rawKind as UnitKind)
      : 'apartment'
    const name =
      (typeof ifcZone.Name?.value === 'string' && ifcZone.Name.value.trim()) || `Unit ${i + 1}`
    const unit = UnitNode.parse({
      parentId: buildingId,
      name,
      kind,
      members: memberIds,
      color: unitColors.get(expressId) ?? DEFAULT_UNIT_COLOR,
      metadata: {
        ifcType: 'IFCZONE',
        expressID: expressId,
        ...(typeof ifcZone.GlobalId?.value === 'string'
          ? { globalId: ifcZone.GlobalId.value }
          : {}),
      },
    })
    nodes[unit.id] = unit
    nodeIds.set(expressId, unit.id)
    if (!building.children.includes(unit.id)) {
      building.children = [...building.children, unit.id]
    }
    imported++
  }
  return imported
}

/** Links imported `IfcSpace` zones to their related bounding elements from `IfcRelSpaceBoundary`. */
export function importSpaceBoundaries(
  api: WebIFC.IfcAPI,
  modelID: number,
  nodes: Record<string, AnyNode>,
  nodeIds: ReadonlyMap<number, string>,
): void {
  let boundaries: WebIFC.Vector<number>
  try {
    boundaries = api.GetLineIDsWithType(modelID, WebIFC.IFCRELSPACEBOUNDARY, true)
  } catch {
    return
  }
  if (boundaries.size() === 0) return
  for (let i = 0; i < boundaries.size(); i++) {
    const rel = api.GetLine(modelID, boundaries.get(i))
    const spaceId = rel.RelatingSpace?.value ? nodeIds.get(rel.RelatingSpace.value) : undefined
    const elementId = rel.RelatedBuildingElement?.value
      ? nodeIds.get(rel.RelatedBuildingElement.value)
      : undefined
    if (!(spaceId && elementId)) continue
    const space = nodes[spaceId]
    const element = nodes[elementId]
    if (!(space?.type === 'zone' && element)) continue
    const existingMeta = (space.metadata ?? {}) as Record<string, unknown>
    const existingList = Array.isArray(existingMeta.ifcBoundaryElementIds)
      ? (existingMeta.ifcBoundaryElementIds as string[])
      : []
    const nextList = existingList.includes(elementId) ? existingList : [...existingList, elementId]
    const nextWalls =
      isNativeWall(element) && !space.boundaryWallIds.includes(element.id)
        ? [...space.boundaryWallIds, element.id]
        : space.boundaryWallIds
    nodes[spaceId] = {
      ...space,
      boundaryWallIds: nextWalls,
      metadata: { ...existingMeta, ifcBoundaryElementIds: nextList },
    }
  }
}
