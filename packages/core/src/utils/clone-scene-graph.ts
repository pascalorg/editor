import { METADATA_REFERENCES } from '../contracts/reference-inventory'
import type { SceneQuarantine, SceneVersionFields } from '../ingress/normalize-scene'
import { remapWallRow } from '../ingress/wall-incidences'
import { floorFootprintCreatorId, mintFloorFootprintKey } from '../lib/floor-footprint-key'
import { keyedFloorPlateId } from '../lib/floor-plate-id'
import { capabilityOf } from '../registry/registry'
import { levelById, roomById } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId } from '../schema'
import { generateId } from '../schema/base'
import type { Collection, CollectionId } from '../schema/collections'
import { nodeSchemaForKind } from '../schema/compiled-node-parsers'
import { constructionBranch } from '../schema/construction'
import {
  ELEMENT_ACTIVATIONS,
  elementBaseKind,
  isNativeConstruction,
  isNativeRoof,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
} from '../schema/element-base-kinds'
import { isElementNode, isElementType, isGeneralElement } from '../schema/element-classes'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import { remapPortLinks } from '../services/port-links'
import { copyLinks, presentReferences, rewriteLinks } from './declared-references'
import { readReferenceIds } from './scene-reference-fields'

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

type Ids = { get(id: string): string | undefined }

function detachOpening(node: AnyNode, ids: ReadonlyMap<string, string>) {
  if (node.type === 'floor-opening' && node.ownerId && !ids.has(node.ownerId)) {
    node.source = 'manual'
    delete node.ownerId
  }
}

/**
 * Rewrites every other node reference: node ids live in many fields that are
 * data rather than schema (hole metadata stair ids, stair level ids, room
 * boundaries and plates, plugin and metadata links, id-keyed maps), so a whole
 * graph clone swaps any string or key that is exactly a cloned node id.
 */
function remapNodeIdStrings(value: unknown, ids: Ids, protectedPaths?: string[][]): unknown {
  // A plugin can describe just one link. Leave that exact path to its policy
  // and continue rewriting undeclared siblings, including in the same record.
  if (protectedPaths?.some((path) => !path.length)) return structuredClone(value)
  const descend = (key: string) =>
    protectedPaths?.filter(([field]) => field === key || field === '*').map((path) => path.slice(1))
  if (typeof value === 'string') return ids.get(value) ?? value
  if (Array.isArray(value))
    return value.map((entry) => remapNodeIdStrings(entry, ids, descend('[]')))
  if (value && typeof value === 'object') {
    const keys = protectedPaths?.some(([field]) => field === '@key')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        keys ? key : (ids.get(key) ?? key),
        remapNodeIdStrings(entry, ids, descend(key)),
      ]),
    )
  }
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

/** Names the copied room as the owner of the wall face regions its dressing laid. */
export function remapWallDressRegionIds(node: AnyNode, ids: ReadonlyMap<string, string>): void {
  if (!isNativeWall(node) || !node.faceRegions?.length) return
  let changed = false
  const regions = node.faceRegions.map((region) => {
    const match = /^dress:([^:]+):(.+)$/.exec(region.id)
    const room = match && ids.get(match[1]!)
    if (!room) return region
    changed = true
    return { ...region, id: `dress:${room}:${match[2]}` }
  })
  if (changed) node.faceRegions = regions
}

/** Remap authored links; external shared types and owner-local keys survive. */
export function remapElementReferences(node: AnyNode, ids: ReadonlyMap<string, string>): void {
  copyLinks(node, ids, 'clone-nodes-into')
  remapWallDressRegionIds(node, ids)
}

// Older children arrays can include embedded objects. Both copy paths
// normalize those entries to ids before applying their external-link policy.
function remapTree(
  copy: AnyNode,
  ids: ReadonlyMap<string, string>,
  keepParent = false,
  keepChildren = false,
) {
  if (copy.parentId && typeof copy.parentId === 'string')
    copy.parentId = ids.get(copy.parentId) ?? (keepParent ? copy.parentId : null)
  if (!('children' in copy) || !Array.isArray(copy.children)) return
  const children = (copy.children as unknown[]).flatMap((child) => {
    const id = typeof child === 'string' ? child : (child as { id?: unknown } | null)?.id
    if (typeof id !== 'string') return []
    return ids.get(id) ?? (keepChildren ? id : [])
  })
  ;(copy as Record<string, unknown>).children = children
}

const copiedOwners = METADATA_REFERENCES.filter(
  (ref) => ref.namespace === 'node' && ref.role === 'internal' && /^metadata\.\w+$/.test(ref.path),
)

/** An element or a type names every link it has; any other text in it is the person's own. */
const namesAllLinks = (node: AnyNode) => isGeneralElement(node) || isElementType(node)

/** The identity and relationship rewrite shared by level and selection copies. */
export function copyNodeWithRelations(
  node: AnyNode,
  idMap: Map<string, string>,
  { keepExternalParent = false, keepExternalChildren = false, keepPeers = false } = {},
): AnyNode {
  const oldId = node.id
  const newId = idMap.get(oldId)! as AnyNodeId

  // JSON roundtrip: safely strips functions, Object3D, circular refs, etc.
  const cloned = JSON.parse(JSON.stringify(node)) as AnyNode
  ;(cloned as Record<string, unknown>).id = newId

  remapTree(cloned, idMap, keepExternalParent, keepExternalChildren)

  const record = cloned as Record<string, unknown>
  // A copied member joins a copied assembly. A single detached copy no
  // longer belongs to the source's automatic construction.
  if (!keepPeers && record.metadata)
    rewriteLinks(
      cloned,
      copiedOwners,
      (id, ref) => idMap.get(id) ?? (ref.onDelete === 'drop' ? undefined : id),
    )
  if (
    isNativeRoof(cloned) &&
    cloned.support?.kind === 'roof' &&
    !idMap.has(cloned.support.roofSegmentId)
  ) {
    cloned.support = { kind: 'level' }
    delete cloned.supportedBy
  }
  detachOpening(cloned, idMap)
  if (isNativeWindow(cloned) && cloned.corner && !keepPeers && !idMap.has(cloned.corner.partnerId))
    delete cloned.corner
  copyLinks(cloned, idMap, keepExternalChildren ? 'clone-level-subtree' : 'clone-nodes-into')
  remapWallDressRegionIds(cloned, idMap)
  if (isNativeSlab(cloned)) cloned.zoneIds?.sort()
  if (isNativeWall(cloned) && cloned.links)
    cloned.links = remapWallRow(cloned.links, idMap, !keepPeers)
  return remapPortLinks(cloned, idMap, !keepPeers)
}

/**
 * What no declaration names: a link of a plugin's kind, or one a plugin left in the metadata of
 * another. History, catalog keys and user-entered text can look like node IDs. Links keep the path
 * their declaration names; BIM metadata holds no other link.
 */
function remapUndeclaredLinks(node: AnyNode, ids: Ids): AnyNode {
  const { provenance, distribution, metadata, ...links } = node as AnyNode & {
    provenance?: unknown
    distribution?: unknown
  }
  const paths = presentReferences(node)
    .filter((ref) => ref.path !== 'parentId' && ref.path !== 'children[]')
    .map((ref) => ref.path.replaceAll('[]', '.[]').split('.'))
  paths.push(['type'], ['name'])
  const remapped = remapNodeIdStrings(links, ids, paths) as Record<string, unknown>
  if (provenance !== undefined) remapped.provenance = provenance
  if (distribution !== undefined) remapped.distribution = structuredClone(distribution)
  if (metadata === null) remapped.metadata = null
  else if (metadata !== undefined) {
    const { bim, presetId, ...extras } = metadata
    const linked = paths.filter(([field]) => field === 'metadata').map((path) => path.slice(1))
    const result = remapNodeIdStrings(extras, ids, linked) as Record<string, unknown>
    if (bim !== undefined) result.bim = structuredClone(bim)
    if (presetId !== undefined) result.presetId = presetId
    remapped.metadata = result
  }
  return remapped as AnyNode
}

/** The nodes a plugin's node is deleted with, so that it is copied only with them. */
export function neededNodes(node: AnyNode): string[] {
  return (capabilityOf(node, 'refs') ?? []).flatMap(({ onDelete, path }) =>
    onDelete === 'cascade' && path !== 'parentId' ? readReferenceIds(node, path) : [],
  )
}

/** Whether it names another node where nothing says so: a copy of it could not follow that. */
export function hasUndeclaredLink(node: AnyNode, isNode: (id: string) => boolean): boolean {
  let found = false
  const fields = { ...node, parentId: null, children: [] } as unknown as AnyNode
  remapUndeclaredLinks(fields, {
    get(id) {
      found ||= id !== node.id && isNode(id)
      return undefined
    },
  })
  return found
}

export function remapNodeReferences(
  node: AnyNode,
  ids: Map<string, string>,
  stripExternalLinks = true,
  wholeScene = false,
): AnyNode {
  node = remapPortLinks(node, ids, stripExternalLinks)
  if (namesAllLinks(node)) {
    const copy = structuredClone(node)
    copy.id = (ids.get(node.id) ?? node.id) as typeof copy.id
    if (isElementNode(copy)) {
      copy.parentId = copy.parentId ? (ids.get(copy.parentId) ?? copy.parentId) : null
      if ('children' in copy && Array.isArray(copy.children))
        (copy as Record<string, unknown>).children = copy.children.map(
          (id: string) => ids.get(id) ?? id,
        )
    }
    copyLinks(copy, ids, 'clone-scene-graph', wholeScene)
    return copy
  }
  const remapped = remapUndeclaredLinks(node, ids) as Record<string, unknown>
  copyLinks(remapped as AnyNode, ids, 'clone-scene-graph', wholeScene)
  remapWallDressRegionIds(remapped as AnyNode, ids)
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
  return remapped as AnyNode
}

function copiedFloorKeys(nodes: Record<AnyNodeId, AnyNode>, ids: Map<string, string>) {
  const keys = new Map<string, string>()
  const identity = (level: string, key: string) => JSON.stringify([level, key])
  for (const entry of Object.values(nodes)) {
    const node = entry?.type === 'zone' ? entry : undefined
    if (!node?.floor?.footprint || !node.parentId || !ids.has(node.parentId)) continue
    const old = identity(node.parentId, node.floor.footprint)
    if (!keys.has(old)) {
      const creatorId = floorFootprintCreatorId(node.floor.footprint)
      keys.set(old, mintFloorFootprintKey(creatorId ? ids.get(creatorId) : undefined))
    }
  }
  const plates = Object.values(nodes).filter(
    (node) => isNativeSlab(node) && node.plateRole === 'base',
  )
  for (const plate of plates) {
    if (!isNativeSlab(plate) || !plate.parentId || !ids.has(plate.id)) continue
    const room = (plate.zoneIds ?? [])
      .map((id) => roomById(nodes, id))
      .find((node) => node?.floor?.footprint)
    if (!room?.floor?.footprint) continue
    const key = keys.get(identity(plate.parentId, room.floor.footprint))
    if (!key) continue
    for (let component = 0; component <= plates.length; component++) {
      if (plate.id !== keyedFloorPlateId(plate.parentId, room.floor.footprint, component)) continue
      ids.set(plate.id, keyedFloorPlateId(ids.get(plate.parentId)!, key, component))
      break
    }
  }
  return (original: AnyNode, cloned: AnyNode) => {
    const source = original?.type === 'zone' ? original : undefined,
      copy = cloned?.type === 'zone' ? cloned : undefined
    if (!source || !copy || !source.parentId || !source.floor?.footprint) return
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
    const clonedNode = structuredClone({ ...node, id: newId }) as AnyNode

    remapTree(clonedNode, idMap)

    detachOpening(clonedNode, idMap)
    copyFloor(node, clonedNode)
    clonedNodes[newId] = remapNodeReferences(clonedNode, idMap, true, true)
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
 * @param into - the level the content goes to, in place of one with a fresh id
 * @returns clonedNodes - flat array of all cloned nodes (level + descendants)
 * @returns newLevelId - the ID of the cloned level node
 * @returns idMap - old ID → new ID mapping
 */
export function cloneLevelSubtree(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: AnyNodeId,
  into?: AnyNodeId,
): { clonedNodes: AnyNode[]; newLevelId: AnyNodeId; idMap: Map<string, string> } {
  const levelNode = levelById(nodes, levelId)
  if (!levelNode) {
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
      nodes[member.ownerId as AnyNodeId] &&
      !subtreeIds.has(member.ownerId as AnyNodeId)
    )
      subtreeIds.delete(id)
  }

  // Build ID mapping: old → new
  const idMap = new Map<string, string>()
  for (const oldId of subtreeIds) {
    idMap.set(oldId, oldId === levelId && into ? into : freshCopyId(nodes[oldId]!))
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
