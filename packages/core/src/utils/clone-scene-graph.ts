import { BIM_NODE_REFERENCES } from '../contracts/bim-references'
import { METADATA_REFERENCES } from '../contracts/reference-inventory'
import { GROUND_SUPPORT_ID } from '../hooks/spatial-grid/floor-placed-elevation'
import type { SceneQuarantine, SceneVersionFields } from '../ingress/normalize-scene'
import { remapWallRow } from '../ingress/wall-incidences'
import { bindingEntries } from '../intent/bindings'
import { floorFootprintCreatorId, mintFloorFootprintKey } from '../lib/floor-footprint-key'
import { keyedFloorPlateId } from '../lib/floor-plate-id'
import {
  remapConstructionDimensionReferences,
  remapMeasurementReferences,
} from '../lib/measurement-geometry'
import { remapSurfaceSupportReferences } from '../lib/surface-support-references'
import type { AnyNode, AnyNodeId } from '../schema'
import { generateId } from '../schema/base'
import type { Collection, CollectionId } from '../schema/collections'
import { nodeSchemaForKind } from '../schema/compiled-node-parsers'
import { constructionBranch } from '../schema/construction'
import {
  ELEMENT_ACTIVATIONS,
  elementBaseKind,
  hasNativeTrait,
  isNativeConstruction,
  isNativeWindow,
} from '../schema/element-base-kinds'
import { isElementNode, isElementType, isGeneralElement } from '../schema/element-classes'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import { remapPortLinks } from '../services/port-links'

export type SceneGraph = SceneVersionFields & {
  nodes: Record<AnyNodeId, AnyNode>
  rootNodeIds: AnyNodeId[]
  collections?: Record<CollectionId, Collection>
  materials?: Record<SceneMaterialId, SceneMaterial>
  installedPlugins?: string[]
}

/**
 * Extracts the type prefix from a node ID (e.g., "wall_abc123" -> "wall")
 */
function extractIdPrefix(id: string): string {
  const underscoreIndex = id.indexOf('_')
  return underscoreIndex === -1 ? 'node' : id.slice(0, underscoreIndex)
}

// An old key may have no prefix or the wrong prefix. Use the selected
// schema's allocator, keeping plugin and open-ended class keys as a fallback.
export function freshCopyId(node: AnyNode): AnyNodeId {
  const schema = nodeSchemaForKind(node.type)
  const generated = schema && constructionBranch(schema, node).shape.id?.safeParse(undefined)
  return generated?.success && typeof generated.data === 'string'
    ? generated.data
    : generateId(extractIdPrefix(node.id))
}

function remapFloorOpeningReferences(node: AnyNode, ids: Map<string, string>) {
  if ('hostZoneId' in node && typeof node.hostZoneId === 'string')
    node.hostZoneId = ids.get(node.hostZoneId) ?? node.hostZoneId
  if (node.type === 'floor-opening') {
    if (node.ownerId) {
      node.ownerId = ids.get(node.ownerId)
      if (!node.ownerId) node.source = 'manual'
    }
    if (node.legacyPlateCuts)
      node.legacyPlateCuts = Object.fromEntries(
        Object.entries(node.legacyPlateCuts).flatMap(([id, cuts]) =>
          ids.has(id) ? [[ids.get(id)!, cuts]] : [],
        ),
      )
  }
  if ((hasNativeTrait(node, 'polygon') || node.type === 'ceiling') && node.holeMetadata)
    node.holeMetadata = node.holeMetadata.map((entry) =>
      entry.openingId && ids.has(entry.openingId)
        ? { ...entry, openingId: ids.get(entry.openingId) }
        : entry,
    )
}

/**
 * Rewrites every other node reference: node ids live in many fields that are
 * data rather than schema (hole metadata stair ids, stair level ids, room
 * boundaries and plates, plugin and metadata links, id-keyed maps), so a whole
 * graph clone swaps any string or key that is exactly a cloned node id.
 */
function remapNodeIdStrings(value: unknown, ids: Map<string, string>): unknown {
  if (typeof value === 'string') return ids.get(value) ?? value
  if (Array.isArray(value)) return value.map((entry) => remapNodeIdStrings(entry, ids))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        ids.get(key) ?? key,
        remapNodeIdStrings(entry, ids),
      ]),
    )
  return value
}

// Id lists the structure kernel stores sorted; a remap must keep them sorted
// or the first load re-sorts them and the clone saves a change.
const SORTED_ID_LISTS = ['boundaryWallIds', 'boundarySeparatorIds', 'zoneIds', 'openingIds']

function remapSurfaceFeature(node: AnyNode, ids: ReadonlyMap<string, string>): void {
  if (!('surfaceBinding' in node) || !node.surfaceBinding) return
  const feature = node.surfaceBinding.feature
  if (feature?.startsWith('countertop:')) {
    const anchor = feature.slice('countertop:'.length)
    node.surfaceBinding.feature = `countertop:${ids.get(anchor) ?? anchor}`
  }
}

const bimPaths = BIM_NODE_REFERENCES.map(([path]) => path.replace(/\[\]/g, '.[]').split('.'))

function remapBimReferences(bim: unknown, ids: ReadonlyMap<string, string>): unknown {
  const copy = structuredClone(bim)
  function rewrite(value: unknown, path: string[], index: number) {
    if (!value || typeof value !== 'object') return
    const field = path[index]!
    if (field === '[]') {
      if (Array.isArray(value)) for (const entry of value) rewrite(entry, path, index + 1)
      return
    }
    const record = value as Record<string, unknown>
    const next = record[field]
    if (index + 1 < path.length) rewrite(next, path, index + 1)
    else if (typeof next === 'string') record[field] = ids.get(next) ?? next
  }
  for (const path of bimPaths) rewrite(copy, path, 0)
  return copy
}

/** Remap authored links; external shared types and owner-local keys survive. */
export function remapElementReferences(node: AnyNode, ids: ReadonlyMap<string, string>): void {
  const remap = <T extends string>(id: T): T => (ids.get(id) ?? id) as T
  if (node.metadata?.bim)
    node.metadata = { ...node.metadata, bim: remapBimReferences(node.metadata.bim, ids) }
  for (const { binding } of bindingEntries(node)) binding.target = remap(binding.target)
  remapSurfaceFeature(node, ids)
  if ('roofSegmentId' in node && node.roofSegmentId) node.roofSegmentId = remap(node.roofSegmentId)
  if ('showOnLevels' in node && node.showOnLevels) node.showOnLevels = node.showOnLevels.map(remap)
  if (isElementNode(node)) {
    if (node.typeId) node.typeId = remap(node.typeId)
    if (node.containedIn) node.containedIn = remap(node.containedIn)
    if (node.partOf) {
      node.partOf.assemblyId = remap(node.partOf.assemblyId)
      node.partOf.partId = remap(node.partOf.partId)
    }
    if (hasNativeTrait(node, 'canopy') && node.support?.kind === 'roof')
      node.support.roofSegmentId = remap(node.support.roofSegmentId)
    if (node.hostedBy) node.hostedBy.hostId = remap(node.hostedBy.hostId)
    if (node.supportedBy && node.supportedBy.nodeId !== 'ground')
      node.supportedBy.nodeId = remap(node.supportedBy.nodeId)
  } else if (isElementType(node)) {
    for (const part of node.parts ?? []) if (part.typeId) part.typeId = remap(part.typeId)
  }
}

const copiedOwners = METADATA_REFERENCES.filter(
  (ref) => ref.namespace === 'node' && ref.role === 'internal' && /^metadata\.\w+$/.test(ref.path),
)

/** The identity and relationship rewrite shared by level and selection copies. */
export function copyNodeWithRelations(
  node: AnyNode,
  idMap: Map<string, string>,
  { keepExternalParent = false, keepExternalChildren = false, keepPeers = false } = {},
): AnyNode {
  const oldId = node.id
  const newId = idMap.get(oldId)! as AnyNodeId

  // JSON roundtrip: safely strips functions, Object3D, circular refs, etc.
  let cloned = JSON.parse(JSON.stringify(node)) as AnyNode
  ;(cloned as Record<string, unknown>).id = newId

  // Remap parentId — but only for descendants, not the level node itself
  // (the level's parentId points to the building, which is outside the subtree)
  if (cloned.parentId && typeof cloned.parentId === 'string') {
    cloned.parentId = (idMap.get(cloned.parentId) ??
      (keepExternalParent ? cloned.parentId : null)) as AnyNodeId | null
  }

  // Remap children array
  if ('children' in cloned && Array.isArray(cloned.children)) {
    ;(cloned as Record<string, unknown>).children = (cloned.children as unknown[])
      .map((child) => {
        if (typeof child === 'string')
          return idMap.get(child) ?? (keepExternalChildren ? child : undefined)
        if (
          child &&
          typeof child === 'object' &&
          'id' in child &&
          typeof (child as any).id === 'string'
        ) {
          return (
            idMap.get((child as any).id) ?? (keepExternalChildren ? (child as any).id : undefined)
          )
        }
        return child
      })
      .filter((id): id is string => typeof id === 'string')
  }

  const record = cloned as Record<string, unknown>
  // A copied member joins a copied assembly. A single detached copy no
  // longer belongs to the source's automatic construction.
  const metadata = record.metadata as Record<string, unknown> | undefined
  if (metadata && !keepPeers) {
    for (const ref of copiedOwners) {
      const key = ref.path.slice('metadata.'.length)
      const owner = metadata[key]
      if (typeof owner !== 'string') continue
      const target = idMap.get(owner)
      if (target) metadata[key] = target
      else if (ref.onDelete === 'drop') {
        delete metadata[key]
        for (const dependent of ref.dependents ?? [])
          if (/^metadata\.\w+$/.test(dependent))
            delete metadata[dependent.slice('metadata.'.length)]
      }
    }
  }
  for (const field of [
    'wallId',
    'hostRoofId',
    'hostRoofSegmentId',
    'supportSlabId',
    'deckSlabId',
    'destinationSurfaceId',
    'fromLevelId',
    'toLevelId',
    'defaultLevelId',
    'dormerId',
  ]) {
    const target = record[field]
    if (typeof target === 'string') record[field] = idMap.get(target) ?? target
  }
  for (const field of ['servedLevelIds', 'serviceOnlyLevelIds', 'disabledLevelIds']) {
    const targets = record[field]
    if (Array.isArray(targets)) record[field] = targets.map((id) => idMap.get(id) ?? id)
  }
  if (
    hasNativeTrait(cloned, 'canopy') &&
    cloned.support?.kind === 'roof' &&
    !idMap.has(cloned.support.roofSegmentId)
  ) {
    cloned.support = { kind: 'level' }
    delete cloned.supportedBy
  }
  remapSurfaceSupportReferences(cloned, idMap)
  remapFloorOpeningReferences(cloned, idMap)

  // A corner window's sides are copied together, so the copies join each other; a side copied
  // alone is a plain window.
  if (isNativeWindow(cloned) && cloned.corner) {
    const partnerId = idMap.get(cloned.corner.partnerId)
    cloned.corner = partnerId
      ? { ...cloned.corner, partnerId }
      : keepPeers
        ? cloned.corner
        : undefined
  }

  // A copied plate or ceiling stands for the copied rooms, so the guard
  // accepts it as derived and the reconciler adopts it on the new level.
  if (hasNativeTrait(cloned, 'polygon') && cloned.zoneIds)
    cloned.zoneIds = cloned.zoneIds.map((id) => idMap.get(id) ?? id).sort()
  if (cloned.type === 'ceiling' && cloned.zoneId)
    cloned.zoneId = idMap.get(cloned.zoneId) ?? cloned.zoneId

  if (cloned.type === 'measurement') {
    cloned.measurement = remapMeasurementReferences(cloned.measurement, idMap)
  }
  if (cloned.type === 'construction-dimension') {
    cloned = remapConstructionDimensionReferences(cloned, idMap)
  }
  if (hasNativeTrait(cloned, 'joins') && cloned.links)
    cloned.links = remapWallRow(cloned.links, idMap, !keepPeers)
  cloned = remapPortLinks(cloned, idMap, !keepPeers)
  remapElementReferences(cloned, idMap)
  return cloned
}

export function remapNodeReferences(
  node: AnyNode,
  ids: Map<string, string>,
  stripExternalLinks = true,
): AnyNode {
  node = remapPortLinks(node, ids, stripExternalLinks)
  if (isGeneralElement(node) || isElementType(node)) {
    const copy = structuredClone(node)
    copy.id = (ids.get(node.id) ?? node.id) as typeof copy.id
    if (isElementNode(copy)) {
      copy.parentId = copy.parentId ? (ids.get(copy.parentId) ?? copy.parentId) : null
      if (Array.isArray(copy.children)) copy.children = copy.children.map((id) => ids.get(id) ?? id)
    }
    remapElementReferences(copy, ids)
    return copy
  }
  // History, catalog keys and user-entered text can look like node IDs.
  // Only the inventoried occurrence fields within BIM metadata are links.
  const { provenance, distribution, metadata, ...links } = node as AnyNode & {
    provenance?: unknown
    distribution?: unknown
  }
  const remapped = remapNodeIdStrings(links, ids) as Record<string, unknown>
  if (provenance !== undefined) remapped.provenance = provenance
  if (distribution !== undefined) remapped.distribution = structuredClone(distribution)
  if (metadata === null) remapped.metadata = null
  else if (metadata !== undefined) {
    const { bim, presetId, ...extras } = metadata
    const result = remapNodeIdStrings(extras, ids) as Record<string, unknown>
    if (bim !== undefined) result.bim = remapBimReferences(bim, ids)
    if (presetId !== undefined) result.presetId = presetId
    remapped.metadata = result
  }
  for (const key of SORTED_ID_LISTS) {
    const before = (node as Record<string, unknown>)[key]
    const after = remapped[key]
    if (
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.every((id, i) => i === 0 || String(before[i - 1]) <= String(id))
    )
      remapped[key] = [...after].sort()
  }
  if (
    elementBaseKind(node.type, ELEMENT_ACTIVATIONS)?.traits.includes('joins') &&
    isNativeConstruction(node) &&
    'links' in node &&
    Array.isArray(node.links)
  )
    remapped.links = remapWallRow(node.links, ids, stripExternalLinks)
  remapSurfaceFeature(remapped as AnyNode, ids)
  return remapped as AnyNode
}

function copiedFloorKeys(nodes: Record<AnyNodeId, AnyNode>, ids: Map<string, string>) {
  const keys = new Map<string, string>()
  const identity = (level: string, key: string) => JSON.stringify([level, key])
  for (const node of Object.values(nodes)) {
    if (node.type !== 'zone' || !node.floor?.footprint || !node.parentId || !ids.has(node.parentId))
      continue
    const old = identity(node.parentId, node.floor.footprint)
    if (!keys.has(old)) {
      const creatorId = floorFootprintCreatorId(node.floor.footprint)
      keys.set(old, mintFloorFootprintKey(creatorId ? ids.get(creatorId) : undefined))
    }
  }
  const plates = Object.values(nodes).filter(
    (node) => hasNativeTrait(node, 'polygon') && node.plateRole === 'base',
  )
  for (const plate of plates) {
    if (!hasNativeTrait(plate, 'polygon') || !plate.parentId || !ids.has(plate.id)) continue
    const room = (plate.zoneIds ?? [])
      .map((id) => nodes[id as AnyNodeId])
      .find((node) => node?.type === 'zone' && node.floor?.footprint)
    if (room?.type !== 'zone' || !room.floor?.footprint) continue
    const key = keys.get(identity(plate.parentId, room.floor.footprint))
    if (!key) continue
    for (let component = 0; component <= plates.length; component++) {
      if (plate.id !== keyedFloorPlateId(plate.parentId, room.floor.footprint, component)) continue
      ids.set(plate.id, keyedFloorPlateId(ids.get(plate.parentId)!, key, component))
      break
    }
  }
  return (source: AnyNode, copy: AnyNode) => {
    if (
      source.type !== 'zone' ||
      copy.type !== 'zone' ||
      !source.parentId ||
      !source.floor?.footprint
    )
      return
    const key = keys.get(identity(source.parentId, source.floor.footprint))
    if (key) copy.floor = { ...copy.floor, footprint: key }
  }
}

function remapQuarantine(
  source: SceneQuarantine,
  ids: Map<string, string>,
  excluded: ReadonlySet<string> = new Set(),
): SceneQuarantine {
  const remap = (id: string) => ids.get(id) ?? id
  const result: SceneQuarantine = {
    nodes: {},
    versions: {},
    links: {},
    rootNodeIds: source.rootNodeIds.filter((id) => !excluded.has(id)).map(remap),
  }
  for (const [id, raw] of Object.entries(source.nodes)) {
    if (excluded.has(id)) continue
    const key = remap(id)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const { provenance, ...fields } = raw as Record<string, unknown>
      const copy = remapNodeIdStrings(fields, ids) as Record<string, unknown>
      // An opaque family name or source identifier may itself equal the old record key.
      for (const field of ['type', 'bimClass', 'shapeSource', 'classification', 'mark', 'name']) {
        if (Object.hasOwn(fields, field)) copy[field] = structuredClone(fields[field])
      }
      if (provenance !== undefined) copy.provenance = structuredClone(provenance)
      if (Array.isArray(copy.children))
        copy.children = copy.children.filter((id) => !excluded.has(id))
      remapSurfaceFeature(copy as AnyNode, ids)
      result.nodes[key] = copy
    } else result.nodes[key] = structuredClone(raw)
    if (Object.hasOwn(source.versions, id)) result.versions[key] = source.versions[id]!
    const link = source.links[id]
    if (link)
      result.links[key] = {
        ...link,
        parentId: link.parentId === null ? null : remap(link.parentId),
      }
    const row = source.wallLinks?.[id]
    if (row) {
      result.wallLinks ??= {}
      result.wallLinks[key] = remapWallRow(row, ids)
    }
  }
  return result
}

/**
 * Deep clones a scene graph with all node IDs regenerated while preserving
 * parent-child relationships and other internal references.
 *
 * The hand-written remaps here and in `cloneLevelSubtree` are inventoried in
 * `contracts/reference-inventory.ts`, which records the references they miss;
 * `contracts/fidelity.test.ts` fails when either drifts from the inventory.
 * P-03 replaces both passes with the one extractor over `capabilities.refs`.
 *
 * This is useful for:
 * - Duplicating a project (host app creates a new project record, then loads the cloned scene)
 * - Copying nodes between different projects
 * - Multi-scene in-memory scenarios
 */
export function cloneSceneGraph(sceneGraph: SceneGraph): SceneGraph {
  const {
    nodes,
    rootNodeIds,
    collections,
    materials,
    installedPlugins,
    familyVersions,
    quarantine,
  } = sceneGraph

  // Build ID mapping: old ID -> new ID
  const idMap = new Map<string, string>()

  // Pass 1: Generate new IDs for all nodes
  for (const nodeId of [...Object.keys(nodes), ...Object.keys(quarantine?.nodes ?? {})]) {
    const live = nodes[nodeId]
    idMap.set(nodeId, live ? freshCopyId(live) : generateId(extractIdPrefix(nodeId)))
  }

  const copyFloor = copiedFloorKeys(nodes, idMap)
  const held = quarantine && remapQuarantine(quarantine, idMap)

  // Pass 2: Deep clone nodes with remapped references
  const clonedNodes = {} as Record<AnyNodeId, AnyNode>

  for (const [oldId, node] of Object.entries(nodes)) {
    const newId = idMap.get(oldId)! as AnyNodeId
    let clonedNode = structuredClone({ ...node, id: newId }) as AnyNode

    // Remap parentId
    if (clonedNode.parentId && typeof clonedNode.parentId === 'string') {
      clonedNode.parentId = (idMap.get(clonedNode.parentId) ?? null) as AnyNodeId | null
    }

    // Remap children array (buildings, levels, walls, items, etc.)
    // Children can be either string IDs or embedded node objects (with an `id` property).
    // Normalize both forms to remapped string IDs.
    if ('children' in clonedNode && Array.isArray(clonedNode.children)) {
      ;(clonedNode as Record<string, unknown>).children = (clonedNode.children as unknown[])
        .map((child) => {
          if (typeof child === 'string') return idMap.get(child)
          if (
            child &&
            typeof child === 'object' &&
            'id' in child &&
            typeof (child as any).id === 'string'
          ) {
            return idMap.get((child as any).id)
          }
          return undefined
        })
        .filter((id): id is string => id !== undefined)
    }

    // Remap wallId (items/doors/windows attached to walls)
    if ('wallId' in clonedNode && typeof clonedNode.wallId === 'string') {
      ;(clonedNode as Record<string, unknown>).wallId = idMap.get(clonedNode.wallId) as
        | string
        | undefined
    }

    // Remap roofSegmentId (doors/windows/items hosted on roof wall faces)
    if ('roofSegmentId' in clonedNode && typeof clonedNode.roofSegmentId === 'string') {
      ;(clonedNode as Record<string, unknown>).roofSegmentId = idMap.get(
        clonedNode.roofSegmentId,
      ) as string | undefined
    }

    if ('hostRoofId' in clonedNode && typeof clonedNode.hostRoofId === 'string') {
      ;(clonedNode as Record<string, unknown>).hostRoofId = idMap.get(clonedNode.hostRoofId) as
        | string
        | undefined
    }

    if ('hostRoofSegmentId' in clonedNode && typeof clonedNode.hostRoofSegmentId === 'string') {
      ;(clonedNode as Record<string, unknown>).hostRoofSegmentId = idMap.get(
        clonedNode.hostRoofSegmentId,
      ) as string | undefined
    }

    if (hasNativeTrait(clonedNode, 'canopy') && clonedNode.support?.kind === 'roof') {
      clonedNode.support.roofSegmentId = (idMap.get(clonedNode.support.roofSegmentId) ??
        clonedNode.support.roofSegmentId) as typeof clonedNode.support.roofSegmentId
    }

    // Remap supportSlabId (persisted slab-support hosts). The 'ground'
    // sentinel is not a node id — keep it as-is.
    if (
      'supportSlabId' in clonedNode &&
      typeof clonedNode.supportSlabId === 'string' &&
      clonedNode.supportSlabId !== GROUND_SUPPORT_ID
    ) {
      ;(clonedNode as Record<string, unknown>).supportSlabId = idMap.get(
        clonedNode.supportSlabId,
      ) as string | undefined
    }

    if (clonedNode.type === 'unit') {
      clonedNode.members = clonedNode.members.flatMap((id) => {
        const remapped = idMap.get(id)
        return remapped ? [remapped as typeof id] : []
      })
    }

    if ('deckSlabId' in clonedNode && typeof clonedNode.deckSlabId === 'string') {
      ;(clonedNode as Record<string, unknown>).deckSlabId = idMap.get(clonedNode.deckSlabId) as
        | string
        | undefined
    }
    remapFloorOpeningReferences(clonedNode, idMap)

    if (clonedNode.type === 'measurement') {
      clonedNode.measurement = remapMeasurementReferences(clonedNode.measurement, idMap)
    }
    if (clonedNode.type === 'construction-dimension') {
      clonedNode = remapConstructionDimensionReferences(clonedNode, idMap)
    }
    copyFloor(node, clonedNode)
    clonedNodes[newId] = remapNodeReferences(clonedNode, idMap)
  }

  // Remap root node IDs
  const clonedRootNodeIds = rootNodeIds
    .map((id) => idMap.get(id))
    .filter((id): id is string => id !== undefined) as AnyNodeId[]

  // Clone and remap collections if present
  const collectionIdMap = new Map<string, CollectionId>()
  let clonedCollections: Record<CollectionId, Collection> | undefined
  if (collections) {
    clonedCollections = {} as Record<CollectionId, Collection>

    for (const collectionId of Object.keys(collections)) {
      collectionIdMap.set(collectionId, generateId('collection'))
    }

    for (const [oldCollectionId, collection] of Object.entries(collections)) {
      const newCollectionId = collectionIdMap.get(oldCollectionId)!
      clonedCollections[newCollectionId] = {
        ...collection,
        id: newCollectionId,
        nodeIds: collection.nodeIds
          .map((nodeId) => idMap.get(nodeId))
          .filter((id): id is string => id !== undefined) as AnyNodeId[],
        controlNodeId: collection.controlNodeId
          ? (idMap.get(collection.controlNodeId) as AnyNodeId | undefined)
          : undefined,
      }
    }
  }

  for (const node of Object.values(clonedNodes)) {
    if ('collectionIds' in node && node.collectionIds)
      node.collectionIds = node.collectionIds
        .map((id) => collectionIdMap.get(id))
        .filter((id): id is CollectionId => id !== undefined)
  }

  return {
    nodes: clonedNodes,
    rootNodeIds: clonedRootNodeIds,
    ...(clonedCollections && { collections: clonedCollections }),
    // Material ids are deliberately *not* remapped. Nodes point at these
    // through `slots` values shaped `scene:mat_…` — opaque strings that the
    // node remapping above copies verbatim, since `idMap` only covers node
    // ids. Minting fresh material ids here would orphan every one of those
    // refs and the clone would render with default materials.
    ...(materials && { materials: structuredClone(materials) }),
    ...(familyVersions && { familyVersions }),
    ...(held && Object.keys(held.nodes).length > 0 && { quarantine: held }),
    ...(installedPlugins && { installedPlugins: [...installedPlugins] }),
  }
}

/**
 * Deep clones a level node and all its descendants with fresh IDs.
 * All internal references (parentId, children, wallId) are remapped to the new IDs.
 * The cloned level node's parentId is preserved (building ID) — not remapped.
 *
 * Unlike `cloneSceneGraph` (which operates on serialized data), this function works
 * on live runtime nodes that may have non-serializable properties (Three.js objects,
 * etc.). It uses JSON roundtrip to safely strip them.
 *
 * @returns clonedNodes - flat array of all cloned nodes (level + descendants)
 * @returns newLevelId - the ID of the cloned level node
 * @returns idMap - old ID → new ID mapping
 */
export function cloneLevelSubtree(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: AnyNodeId,
): { clonedNodes: AnyNode[]; newLevelId: AnyNodeId; idMap: Map<string, string> } {
  const levelNode = nodes[levelId]
  if (levelNode?.type !== 'level') {
    throw new Error(`Node "${levelId}" is not a level`)
  }

  // Recursively collect the level node + all descendants via children arrays
  const subtreeIds = new Set<AnyNodeId>()
  const collect = (id: AnyNodeId) => {
    if (subtreeIds.has(id)) return
    const node = nodes[id]
    if (!node) return
    subtreeIds.add(id)
    if ('children' in node && Array.isArray(node.children)) {
      for (const childId of node.children as AnyNodeId[]) {
        collect(childId)
      }
    }
  }
  collect(levelId)
  // An automatic cut belongs to the flight or shaft that made it. A
  // different storey must not acquire a manual hole when that owner stays.
  for (const id of subtreeIds) {
    const member = nodes[id]
    if (
      member &&
      'ownerId' in member &&
      member.ownerId &&
      'surfaceId' in member &&
      !subtreeIds.has(member.ownerId as AnyNodeId)
    )
      subtreeIds.delete(id)
  }

  // Build ID mapping: old → new
  const idMap = new Map<string, string>()
  for (const oldId of subtreeIds) {
    idMap.set(oldId, freshCopyId(nodes[oldId]!))
  }

  const copyFloor = copiedFloorKeys(nodes, idMap)
  const newLevelId = idMap.get(levelId)! as AnyNodeId

  // Clone each node with remapped references.
  // Use JSON roundtrip instead of structuredClone because live runtime nodes may
  // carry non-serializable properties (Three.js Object3D refs, functions, etc.)
  // that structuredClone would throw on.
  const clonedNodes: AnyNode[] = []
  for (const oldId of subtreeIds) {
    const node = nodes[oldId]
    if (!node) continue

    const cloned = copyNodeWithRelations(node, idMap, {
      keepExternalParent: true,
      keepExternalChildren: true,
    })
    copyFloor(node, cloned)
    clonedNodes.push(cloned)
  }

  return { clonedNodes, newLevelId, idMap }
}

export type ForkSceneGraphOptions = {
  preserveScans?: boolean
}

/**
 * Forks a scene graph for use as a new project: clones with new IDs and, by
 * default, strips scan and guide nodes since they contain user-uploaded imagery.
 */
export function forkSceneGraph(
  sceneGraph: SceneGraph,
  options: ForkSceneGraphOptions = {},
): SceneGraph {
  if (options.preserveScans) {
    return cloneSceneGraph(sceneGraph)
  }

  const {
    nodes,
    rootNodeIds,
    collections,
    materials,
    installedPlugins,
    familyVersions,
    quarantine,
  } = sceneGraph

  // First, identify scan and guide node IDs to exclude (user-uploaded imagery)
  const excludedNodeIds = new Set<string>()
  for (const records of [nodes, quarantine?.nodes ?? {}]) {
    for (const [id, raw] of Object.entries(records)) {
      const type = (raw as { type?: string } | null)?.type
      if (type === 'scan' || type === 'guide') excludedNodeIds.add(id)
    }
  }
  // Build a filtered scene graph without scan nodes
  const filteredNodes = {} as Record<AnyNodeId, AnyNode>
  for (const [nodeId, node] of Object.entries(nodes)) {
    if (excludedNodeIds.has(nodeId)) continue

    const clonedNode = structuredClone(node) as AnyNode

    // Remove scan children from any parent that references them.
    // Children can be string IDs or embedded node objects.
    if ('children' in clonedNode && Array.isArray(clonedNode.children)) {
      ;(clonedNode as Record<string, unknown>).children = (clonedNode.children as unknown[]).filter(
        (child) => {
          const childId =
            typeof child === 'string'
              ? child
              : child && typeof child === 'object' && 'id' in child
                ? (child as any).id
                : null
          return childId ? !excludedNodeIds.has(childId) : true
        },
      )
    }

    filteredNodes[nodeId as AnyNodeId] = clonedNode
  }

  const filteredRootNodeIds = rootNodeIds.filter((id) => !excludedNodeIds.has(id))

  // Filter collections to remove references to scan nodes
  let filteredCollections: Record<CollectionId, Collection> | undefined
  if (collections) {
    filteredCollections = {} as Record<CollectionId, Collection>
    for (const [collectionId, collection] of Object.entries(collections)) {
      const filteredNodeIds = collection.nodeIds.filter((id) => !excludedNodeIds.has(id))
      if (filteredNodeIds.length > 0) {
        filteredCollections[collectionId as CollectionId] = {
          ...collection,
          nodeIds: filteredNodeIds as AnyNodeId[],
          controlNodeId:
            collection.controlNodeId && excludedNodeIds.has(collection.controlNodeId)
              ? undefined
              : collection.controlNodeId,
        }
      }
    }
  }

  // Now clone the filtered graph with new IDs
  return cloneSceneGraph({
    nodes: filteredNodes,
    rootNodeIds: filteredRootNodeIds,
    ...(filteredCollections && { collections: filteredCollections }),
    // Kept whole rather than filtered to the surviving nodes: a palette entry
    // is authored content in its own right, and dropping the scan node that
    // happened to be its only user would silently delete a material the fork's
    // owner can still pick from the palette.
    ...(materials && { materials }),
    ...(familyVersions && { familyVersions }),
    ...(quarantine && { quarantine: remapQuarantine(quarantine, new Map(), excludedNodeIds) }),
    ...(installedPlugins && { installedPlugins }),
  })
}
