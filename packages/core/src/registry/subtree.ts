import { supportsIntent } from '../intent/bindings'
import { positionCopiedNode, remapCopiedBindings, settleCopiedTop } from '../intent/copy'
import { ancestorOfKind } from '../intent/resolver'
import { isRoofAccessory, roofAccessoryRelations } from '../node-behaviors/roof-accessories'
import { isDrain, roofBehavior } from '../node-behaviors/roof-relations'
import { indexedNodeRecord } from '../runtime/node-queries'
import {
  hasNativeTrait,
  isNativeRoofSegment,
  isNativeWall,
  isNativeWindow,
} from '../schema/element-base-kinds'
import { elementRole, isElementNode, isElementType } from '../schema/element-classes'
import {
  matchingVentType,
  type RoofVentRecipe,
  roofVentRecipes,
  roofVentType,
} from '../schema/nodes/roof-vent'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { copyNodeWithRelations, freshCopyId } from '../utils/clone-scene-graph'
import { presentReferences, rewriteLinks } from '../utils/declared-references'
import { readReferenceIds } from '../utils/scene-reference-fields'
import {
  hostContainer,
  isSpatialContainer,
  readElementType,
  resolveElementHost,
} from './element-host'

// Generic, opinion-free primitives the host app composes to implement
// catalog / paste / duplicate / preset flows.
//
// Design intent (see pascalorg/editor#340 redesign):
//   - The editor exposes a *pure* live-scene walk + a generic clone-and-
//     insert helper. It owns nothing about storage shape, position
//     re-anchoring policy, or host-ref re-derivation.
//   - The host (community-app, embedders, etc.) decides whether to
//     persist the subtree as JSON, strip host fields before storage,
//     stamp a placement position, re-attach to a wall on drop, etc.
//
// What the editor uniquely knows is which schema fields on each kind
// are *host references* (e.g. `wallId` / `wallT` on a door hosted by a
// wall). That knowledge lives on `def.hostRefFields` — read it via
// `getHostRefFields(def)` and apply it at storage time. See
// `wiki/architecture/node-definitions.md` (host refs section).

/** A flat live-scene subtree rooted at `root`. */
export type Subtree = {
  /** The root node, exactly as stored in `useScene.nodes[rootId]`. */
  root: AnyNode
  /** Spatial descendants and their shared definitions, each included once. */
  descendants: AnyNode[]
}

/**
 * Where a copied descendant goes when the copy is displaced. Level-space elements take the whole
 * displacement. Parent-local parts (hosted or part of an assembly) move with their parent, so
 * only a binding that pins them in level space needs the shift: a plan binding for X/Z, a base
 * binding for height.
 */
function copiedPosition(
  node: AnyNode,
  displacement: number[] | undefined,
  copiedIds: ReadonlySet<string>,
): [number, number, number] | undefined {
  if (!displacement || !supportsIntent(node) || !('position' in node)) return undefined
  if ('surfaceBinding' in node && node.surfaceBinding)
    return copiedIds.has(node.surfaceBinding.target)
      ? undefined
      : (node.position.map(
          (value, axis) =>
            value + (node.parentId && copiedIds.has(node.parentId) ? 0 : displacement[axis]!),
        ) as [number, number, number])
  const local = !isElementNode(node) || Boolean(node.hostedBy || node.partOf)
  if (local && !('planBinding' in node && node.planBinding) && !(isElementNode(node) && node.base))
    return undefined
  return node.position.map((value, axis) => {
    const pinned =
      !local ||
      (axis === 1
        ? Boolean(isElementNode(node) && node.base)
        : Boolean('planBinding' in node && node.planBinding))
    return pinned ? value + displacement[axis]! : value
  }) as [number, number, number]
}

function copyReferences(node: AnyNode) {
  const ids: AnyNodeId[] =
    'children' in node && Array.isArray(node.children) ? [...node.children] : []
  if (isElementNode(node) && node.typeId) ids.push(node.typeId)
  if ('parts' in node && Array.isArray(node.parts))
    for (const part of node.parts) if (part.typeId) ids.push(part.typeId)
  return ids
}

/**
 * Collect the subtree of nodes rooted at `rootId` from the live scene.
 *
 * - BFS walk via children and referenced types — order is stable and matches
 *   declaration order on container kinds.
 * - Returns the live node references (not clones). Cheap; the caller
 *   chooses whether to deep-clone for persistence.
 * - A rejected node prunes its branch. Missing or excluded roots return null.
 */
export function collectSubtree(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  rootId: AnyNodeId,
  include?: (node: AnyNode) => boolean,
): Subtree | null {
  const root = nodes[rootId]
  if (!root || (include && !include(root))) return null

  const descendants: AnyNode[] = []
  const seen = new Set<AnyNodeId>([rootId])
  const queue: AnyNodeId[] = copyReferences(root)
  let head = 0
  while (head < queue.length) {
    const id = queue[head++]!
    if (seen.has(id)) continue
    const node = nodes[id]
    if (!node || (include && !include(node))) continue
    seen.add(id)
    descendants.push(node)
    for (const childId of copyReferences(node)) queue.push(childId)
  }

  return { root, descendants }
}

export type CloneNodesIntoOptions = {
  /** Committing a placement replaces its temporary identity, including peer links. */
  replaceDraft?: boolean
  /** Each independent root can have a different spatial destination. */
  parents?: ReadonlyMap<AnyNodeId, AnyNodeId>
  /** A batch may allocate identities once across several copied roots. */
  idMap?: ReadonlyMap<AnyNodeId, AnyNodeId>
  /**
   * The id of the root node within `nodes` (i.e. the node whose
   * `parentId` becomes `parentId` in the destination instead of being
   * remapped to a sibling's fresh id). Required because `nodes` is a
   * flat array — there's no other way to mark which one is the root.
   */
  rootId: AnyNodeId
  /**
   * Parent for the cloned root in the destination scene. When omitted,
   * the root is inserted as a scene root (its `parentId` becomes the
   * preserved value, often `null`).
   */
  parentId?: AnyNodeId | null
  /**
   * Optional override for the cloned root's `position` (most placement
   * flows stamp the cursor / target point here). When omitted, the
   * root's own `position` field is preserved verbatim. Level-space and bound
   * descendants receive the same displacement; parent-local positions stay unchanged.
   */
  position?: readonly [number, number, number]
}

export type CloneNodesIntoResult = {
  /** Fresh id assigned to the root in the destination scene. */
  rootId: AnyNodeId
  /** Every cloned node, root first, ready to feed into `createNodes`. */
  nodes: AnyNode[]
  /** Original id → fresh id map, mostly useful for tests and host-side bookkeeping. */
  idMap: Map<AnyNodeId, AnyNodeId>
}

function attachCopiedCut(cloned: AnyNode, destination: AnyNode) {
  if (hasNativeTrait(cloned, 'wallCut') && isNativeWall(destination)) {
    cloned.wallId = destination.id
    delete cloned.roofSegmentId
    delete cloned.roofFace
    if (isNativeWindow(cloned)) {
      delete cloned.dormerId
      delete cloned.dormerFace
    }
    cloned.hostedBy = {
      hostId: destination.id,
      surfaceId: cloned.side === 'back' ? 'b' : 'a',
      cutMode: 'through',
    }
  }
}

/**
 * Clone a flat array of nodes with fresh IDs and rewired references,
 * ready to insert via `useScene.createNodes`.
 *
 * Transformations applied:
 *   1. Deep-clone each node via JSON round-trip (strips three.js refs,
 *      functions, circular links — same trick `cloneLevelSubtree` uses).
 *   2. Mint a fresh id for every node, preserving the prefix
 *      (`wall_…`, `door_…`, etc.) so logs and lookups stay readable.
 *   3. Rewrite `parentId`, `children[]` to use the fresh ids.
 *   4. Apply the requested root displacement to level-space and bound positions.
 *   5. Set the root's `parentId` to `opts.parentId` when supplied.
 *
 * Element relationships are remapped here; an element destination requires
 * `getDestination` when moving to a new parent so containment comes from that graph. Legacy
 * host refs (`wallId`/`wallT` etc.) must be stripped or re-derived by the caller
 * before / after calling this function. See `getHostRefFields(def)`.
 */
export function cloneNodesInto(
  nodes: ReadonlyArray<AnyNode>,
  opts: CloneNodesIntoOptions,
  getDestination?: (id: AnyNodeId) => AnyNode | undefined,
): CloneNodesIntoResult {
  // Phase 1 — mint fresh ids for every node, preserving the prefix.
  const idMap = new Map<AnyNodeId, AnyNodeId>(opts.idMap)
  const adopted = new Set<string>()
  for (const node of nodes) {
    const recipe =
      'shapeSource' in node && node.shapeSource?.kind === 'native'
        ? node.shapeSource.recipeId
        : undefined
    if (
      getDestination &&
      node.id !== opts.rootId &&
      recipe &&
      Object.hasOwn(roofVentRecipes, recipe) &&
      matchingVentType(node, recipe)
    ) {
      const same = matchingVentType(getDestination(node.id), recipe)
      const target =
        same ?? roofVentType(recipe as RoofVentRecipe, (id) => getDestination(id as AnyNodeId))
      idMap.set(node.id, target.id)
      if (getDestination(target.id)) adopted.add(node.id)
    } else if (node.id !== opts.rootId && !node.parentId && isElementType(node)) {
      // A definition travels with a selection as a reference, not a new
      // one-off. Its stable id also finds a previous paste after local edits.
      let id = node.id
      if (!getDestination) adopted.add(id)
      for (let suffix = 1; getDestination; suffix++) {
        const existing = readElementType({ get: getDestination }, id)
        if (!existing && !getDestination(id)) break
        if (
          existing &&
          existing.bimClass === node.bimClass &&
          (existing.shapeSource?.kind === 'native' ? existing.shapeSource.recipeId : undefined) ===
            recipe
        ) {
          adopted.add(node.id)
          break
        }
        id = `${node.id}-${suffix}`
      }
      idMap.set(node.id, id)
    }
    if (!idMap.has(node.id)) idMap.set(node.id, freshCopyId(node))
  }

  const rootFreshId = idMap.get(opts.rootId)
  if (!rootFreshId) {
    throw new Error(`cloneNodesInto: rootId "${opts.rootId}" not found in supplied nodes array`)
  }

  // Phase 2 — clone each node + rewire references.
  const out: AnyNode[] = []
  let root: AnyNode | null = null
  for (const original of nodes) {
    if (adopted.has(original.id)) continue
    const destinationId =
      opts.parents?.get(original.id) ?? (original.id === opts.rootId ? opts.parentId : undefined)
    const cloned = copyNodeWithRelations(original, idMap, {
      keepExternalParent: original.id === opts.rootId,
      keepPeers: opts.replaceDraft,
    })
    if (destinationId !== undefined) {
      cloned.parentId = destinationId
      if (opts.parents?.has(original.id))
        for (const key of ['wallId', 'roofSegmentId', 'roofFace', 'dormerId', 'dormerFace'])
          delete (cloned as Record<string, unknown>)[key]
    }
    // A type remains a root definition, even when a caller supplies a destination parent.
    if (elementRole(cloned) === 'definition') cloned.parentId = null
    if (isElementNode(cloned) && destinationId) {
      const destination = getDestination?.(destinationId)
      if (
        /^(level|building|site)_/.test(destinationId) ||
        (destination && ['level', 'building', 'site'].includes(destination.type)) ||
        opts.parents?.has(original.id)
      ) {
        cloned.containedIn = destinationId as typeof cloned.containedIn
        delete cloned.partOf
        delete cloned.hostedBy
      } else if (destination && !isElementNode(destination) && cloned.hostedBy && getDestination) {
        cloned.hostedBy.hostId = destination.id
        const surface = resolveElementHost(getDestination, cloned.hostedBy)
        cloned.containedIn = hostContainer(destination, getDestination)
        Object.assign(cloned, surface.fields)
        delete cloned.partOf
      } else if (isElementNode(destination)) {
        cloned.containedIn = destination.containedIn
        attachCopiedCut(cloned, destination)
        if (isRoofAccessory(cloned))
          Object.assign(cloned, roofAccessoryRelations(cloned, destination))
        if (cloned.hostedBy) {
          cloned.hostedBy.hostId = destination.id
          const placementId = cloned.hostedBy.hostPlacementId
          if (
            !destination.placements?.rows.some(
              (row) => row.placementId === placementId && !row.suppressed,
            )
          )
            delete cloned.hostedBy.hostPlacementId
          delete cloned.partOf
        } else if (cloned.partOf) cloned.partOf.assemblyId = destination.id
        else throw new Error('Pasting onto an element requires a hostedBy or partOf relationship')
      } else if (
        !(
          destination === undefined &&
          destinationId === original.parentId &&
          (cloned.hostedBy?.hostId === destinationId || cloned.partOf?.assemblyId === destinationId)
        )
      )
        throw new Error(
          'Element paste requires a spatial container or a resolved element destination',
        )
    }
    if (original.id === opts.rootId) {
      root = cloned
    } else {
      out.push(cloned)
    }
  }

  if (root && (opts.parentId || opts.parents)) {
    const byId = new Map([root, ...out].map((node) => [node.id, node]))
    const destinations = new Map(
      [...(opts.parents ?? [])].map(([id, target]) => [idMap.get(id), target]),
    )
    const containerOf = (node: AnyNode) => {
      const seen = new Set<string>()
      let current: AnyNode | undefined = node
      while (current && !seen.has(current.id)) {
        seen.add(current.id)
        if (isSpatialContainer(current)) return current.id
        const destination = destinations.get(current.id)
        if (destination) return destination
        if (current === root) {
          if (isElementNode(root)) return root.containedIn
          // A root that is no element (a dormer) stands on one: its container is the host's.
          const host = opts.parentId ? getDestination?.(opts.parentId) : undefined
          return host && getDestination && !isSpatialContainer(host)
            ? hostContainer(host, getDestination)
            : opts.parentId
        }
        current = current.parentId ? byId.get(current.parentId) : undefined
      }
      return opts.parentId
    }
    const internalIds = new Set(idMap.values())
    for (const node of out)
      if (isElementNode(node)) {
        node.containedIn = (containerOf(node) ?? null) as typeof node.containedIn
        if (node.partOf && !internalIds.has(node.partOf.assemblyId)) {
          const assembly = getDestination?.(node.partOf.assemblyId)
          if (!isElementNode(assembly) || assembly.containedIn !== node.containedIn)
            delete node.partOf
        }
        if (node.hostedBy && !internalIds.has(node.hostedBy.hostId)) {
          const host = getDestination?.(node.hostedBy.hostId)
          if (!host || !getDestination || hostContainer(host, getDestination) !== node.containedIn)
            delete node.hostedBy
        }
        // Older subtrees can express a cut only through the parent edge.
        // Recover it only when its actual host travels with the copy.
        if (!node.hostedBy && !node.partOf && node.parentId) {
          const parent = byId.get(node.parentId)
          if (parent) attachCopiedCut(node, parent)
        }
        node.parentId = node.hostedBy?.hostId ?? node.partOf?.assemblyId ?? node.containedIn
      }
  }
  if (!root) {
    throw new Error('cloneNodesInto: root node missing after clone')
  }

  const copies = [root, ...out]
  for (const node of copies)
    if (hasNativeTrait(node, 'wallCut') && !node.hostedBy && node.parentId === node.containedIn)
      for (const field of ['wallId', 'roofSegmentId', 'roofFace', 'dormerId', 'dormerFace'])
        delete (node as Record<string, unknown>)[field]
  const copyMap = new Map(copies.map((node) => [node.id, node]))
  const originals = new Map([...idMap].map(([source, copy]) => [copy, source]))
  const get = (id: string) => copyMap.get(id) ?? getDestination?.(originals.get(id) ?? id)
  const destinationBuilding = ancestorOfKind(get, root, 'building') ?? null
  // A top may have no stored height. Read its original storeys and surfaces
  // only when the copy needs them, once per building in this operation.
  const sources = new Map(nodes.map((n) => [n.id, n]))
  const graphs = new Map<string, Record<string, AnyNode>>()
  const graph = (building: string) => {
    let record = graphs.get(building)
    if (!record) {
      const tree = collectSubtree(
        indexedNodeRecord(
          get,
          () => [],
          () => [],
        ),
        building as AnyNodeId,
      )
      record = tree
        ? Object.fromEntries([tree.root, ...tree.descendants].map((n) => [n.id, n]))
        : {}
      if (building === destinationBuilding) for (const copy of copies) record[copy.id] = copy
      graphs.set(building, record)
    }
    return record
  }
  const displacement =
    opts.position && 'position' in root
      ? opts.position.map((value, axis) => value - root.position[axis]!)
      : undefined
  const copiedIds = new Set(idMap.values())
  for (const node of copies) {
    // Removing an external outlet can change a downspout's host surface.
    // Reproject from the copied peers while retaining the new containment.
    if (isDrain(node) && node.parentId && isNativeRoofSegment(get(node.parentId)))
      Object.assign(node, roofBehavior(node)?.project(node, get(node.parentId), get))
    // Classify before remapping can freeze bindings and erase their coordinate intent.
    const position = node === root ? opts.position : copiedPosition(node, displacement, copiedIds)
    remapCopiedBindings(node, idMap, destinationBuilding, get)
    if (position) positionCopiedNode(node, position, get)
  }
  for (const node of copies)
    settleCopiedTop(node, sources.get(originals.get(node.id)!)!, get, graph)
  return { rootId: rootFreshId, nodes: copies, idMap }
}

/**
 * A deep copy of `node` as a preset stores it, without its source identity
 * (D5): the whole `provenance` (refs and lineage) and every other source
 * reference the inventory strips on preset. A placed preset is a new element,
 * so it must never claim the source elements of the node it was saved from.
 * Host references stay the host's call (`getHostRefFields`).
 */
export function withoutSourceIdentity<T extends AnyNode>(node: T): T {
  const copy = JSON.parse(JSON.stringify(node)) as T & { provenance?: unknown }
  delete copy.provenance
  // Capture can include both ends of an internal link. Source identity
  // is removed on every member; the host strips the root's placement.
  const refs = presentReferences(node).filter((ref) => ref.onPreset === 'strip')
  for (const ref of refs) if (ref.namespace === 'source') deleteReferenceField(copy, ref.path)
  rewriteLinks(
    copy,
    refs.filter((ref) => !ref.remaps && ref.namespace === 'node' && ref.role !== 'hierarchy'),
    () => undefined,
  )
  return copy
}

/**
 * Deletes the field a `ReferencePath` names in every container it resolves
 * to. A trailing `[]`, `*` or `@key` deletes the whole array or record.
 */
function deleteReferenceField(target: unknown, path: string): void {
  const segments = path.replace(/\[\]/g, '.[]').split('.')
  while (['[]', '*', '@key'].includes(segments.at(-1) ?? '')) segments.pop()
  const field = segments.pop()
  if (!field) return
  let containers: unknown[] = [target]
  for (const segment of segments) {
    containers = containers.flatMap((value) => {
      if (value === null || typeof value !== 'object') return []
      if (segment === '[]') return Array.isArray(value) ? value : []
      if (segment === '*' || segment === '@key') return Object.values(value)
      return [(value as Record<string, unknown>)[segment]]
    })
  }
  for (const container of containers) {
    if (container !== null && typeof container === 'object' && !Array.isArray(container))
      delete (container as Record<string, unknown>)[field]
  }
}

/**
 * Whether `node` holds any inventoried node-namespace reference to `targetId`
 * (excluding structural `children[]` lists and author-scene bookkeeping).
 */
export function nodeReferencesTarget(
  node: AnyNode,
  targetId: string,
  targetKind?: string,
): boolean {
  if (node.id === targetId) return false
  for (const row of presentReferences(node)) {
    if (
      row.namespace !== 'node' ||
      row.prefix ||
      row.path === 'children[]' ||
      row.path.startsWith('metadata.authorScene')
    )
      continue
    if (targetKind && row.targetKinds && !row.targetKinds.includes(targetKind)) continue
    if (readReferenceIds(node, row.path).includes(targetId)) return true
  }
  return false
}
