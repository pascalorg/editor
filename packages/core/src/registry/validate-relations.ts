import { type ConstructionProfile, constructionProfile } from '../ingress/construction'
import { parseStoredNode } from '../ingress/stored-node'
import { resolveElementHost, validateElementSurfaceFrame } from '../lib/element-transform'
import { validatePlacementTable } from '../lib/placement-table'
import { validateTerrainBreakRelations } from '../lib/terrain-break-validation'
import { roofBehavior, roofFamily } from '../node-behaviors/roof-relations'
import { validateProceduralRelations } from '../procedural-items/query'
import { elementDependents, queryNodes } from '../runtime/node-queries'
import { recordBase } from '../runtime/record-edits'
import { parseNode } from '../schema/compiled-node-parsers'
import { constructionBranch } from '../schema/construction'
import {
  ELEMENT_BASE_KINDS,
  ELEMENT_RECIPES,
  elementBaseKind,
  hasNativeTrait,
  isNativeConstruction,
} from '../schema/element-base-kinds'
import {
  bimClassOf,
  ELEMENT_RELATION_KINDS,
  elementRole,
  isElementIn,
  isElementNode,
  isElementType,
} from '../schema/element-classes'
import { structuralBranches } from '../schema/element-construction'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { validatePortLinkChanges } from '../services/port-links'
import { isPortNode } from '../services/ports'
import type { SceneNodePatch } from '../store/use-scene'
import { validateCirculation } from '../systems/circulation'
import { structuralKinds } from '../systems/structural-relations'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { readElementType } from './element-host'
import { isKindKnown, nodeRegistry } from './registry'
import { validateRoofRelations } from './roofs'

const builtInRelationValidators = new Map<
  string,
  (node: AnyNode, next: Record<string, AnyNode>, before: Record<string, AnyNode>) => void
>([
  ['roof', validateRoofRelations],
  ['procedural-item', validateProceduralRelations],
])

/**
 * Validate the proposed graph before a mutation publishes it, including affected hosts. A kind's
 * validator (built in, or a plugin schema's `validateRelations` meta) receives the node and the
 * graphs after and before, so a host can refuse only what the mutation adds.
 */
export function validateNodeRelations(
  before: Record<AnyNodeId, AnyNode>,
  next: Record<AnyNodeId, AnyNode>,
  changedIds: Iterable<AnyNodeId>,
) {
  const affected = new Set(changedIds)
  validateTerrainBreakRelations(before, next, affected)
  validatePortLinkChanges(
    affected,
    (id) => next[id as AnyNodeId],
    (id) => before[id as AnyNodeId],
  )
  validateElementGraphChanges(before, next, affected)
  validateRegisteredRelations(before, next, affected)
}

/** The live document validates ports and element relationships on its final
 * indexed graph. Only registry validators need the store's sparse draft. */
export function validateRegisteredRelations(
  before: Record<AnyNodeId, AnyNode>,
  next: Record<AnyNodeId, AnyNode>,
  affected: Set<AnyNodeId>,
) {
  for (const id of [...affected]) {
    for (const node of [before[id], next[id]]) {
      if (node?.parentId) affected.add(node.parentId as AnyNodeId)
      if (node && 'children' in node && Array.isArray(node.children))
        for (const child of node.children as AnyNodeId[]) affected.add(child)
    }
  }
  for (const id of affected) {
    const node = next[id]
    if (!node) continue
    const definition = nodeRegistry.forNode(node)
    const validate =
      definition &&
      (definition.schema?.meta?.()?.validateRelations ?? builtInRelationValidators.get(node.type))
    if (typeof validate === 'function') validate(node, next, before)
  }
}

/** Shared by store writers and SceneDocument's indexed transaction boundary. */
export function validateElementRelations(
  node: AnyNode,
  get: (id: AnyNodeId) => AnyNode | undefined,
  profile?: ConstructionProfile,
  previous?: AnyNode,
  patch?: SceneNodePatch,
): void {
  const kinds = profile?.kinds ?? ELEMENT_BASE_KINDS
  if (!elementRole(node, kinds)) return
  // Agent previews can contain unupgraded native fragments. Validate new
  // relations, while leaving an unchanged, pre-ingress projection alone.
  if (
    previous === node &&
    isNativeConstruction(node) &&
    'containedIn' in node &&
    node.containedIn === null &&
    node.parentId
  )
    return
  const unchanged = !!previous && sameAttachment(previous, node)
  const schema = (
    profile ?? (Object.keys(kinds).length ? constructionProfile(kinds) : undefined)
  )?.schemas.get(node.type)
  // Historical payloads can retain fields that would fail on creation.
  // Validate edits to independent fields without reparsing those values.
  if (
    previous === node ||
    (schema &&
      previous &&
      previous.type === node.type &&
      isNativeConstruction(previous) &&
      isNativeConstruction(node) &&
      previous.shapeSource.recipeId === node.shapeSource.recipeId &&
      validNativeEdit(schema, previous, node, patch))
  ) {
    validateParsedElementRelations(node, get, profile, false, unchanged)
    return
  }
  const parsed = schema
    ? schema.safeParse(node)
    : parseNode(isElementNode(node) && node.placements ? { ...node, placements: undefined } : node)
  if (!parsed.success) {
    if (!parseStoredNode(node, get, { profile }))
      throw new Error(`Invalid ${node.type} ${node.id}: ${parsed.error.message}`)
  }
  validateParsedElementRelations(node, get, profile, false, unchanged)
}

const sameAttachment = (before: AnyNode, after: AnyNode) =>
  (['hostedBy', 'surfaceBinding', 'position'] as const).every((key) =>
    areSemanticValuesEqual(
      (before as Record<string, unknown>)[key],
      (after as Record<string, unknown>)[key],
    ),
  )

function validNativeEdit(
  schema: Parameters<typeof constructionBranch>[0],
  before: AnyNode,
  node: AnyNode,
  patch?: SceneNodePatch,
) {
  const branch = constructionBranch(schema, node)
  if (!structuralBranches.has(branch)) return false
  const a = before as Record<string, unknown>
  const b = node as Record<string, unknown>
  if (
    a.parentId !== b.parentId ||
    a.containedIn !== b.containedIn ||
    a.hostedBy !== b.hostedBy ||
    a.partOf !== b.partOf
  )
    return false
  const fields = branch.shape
  // The document has already computed the exact forward patch for history.
  // A structured sub-field still needs validation against its parent schema.
  if (patch && !patch.removeFields.length) {
    const keys = Object.keys(patch.data)
    if (keys.every((key) => Object.hasOwn(fields, key)))
      return keys.every((key) => fields[key].safeParse(b[key]).success)
  }
  for (const key in b) {
    if (Object.is(a[key], b[key]) && Object.hasOwn(a, key)) continue
    if (!Object.hasOwn(fields, key) || !fields[key].safeParse(b[key]).success) return false
  }
  for (const key in a)
    if (
      !Object.hasOwn(b, key) &&
      (!Object.hasOwn(fields, key) || !fields[key].safeParse(undefined).success)
    )
      return false
  return true
}

/** Ingress has already parsed the selected construction, including its stored-data tolerances. */
export function validateParsedElementRelations(
  node: AnyNode,
  get: (id: AnyNodeId) => AnyNode | undefined,
  profile?: ConstructionProfile,
  stored = false,
  unchanged = stored,
): void {
  const kinds = profile?.kinds ?? ELEMENT_BASE_KINDS
  if (!isElementIn(node, kinds) && !isElementType(node)) return
  assertElementWriteShape(node, kinds)
  if (!stored && (node.layerSet || ('typeId' in node && node.typeId))) {
    const parent =
      'typeId' in node && node.typeId ? readElementType({ get }, node.typeId) : undefined
    const shape = node.shapeSource ?? parent?.shapeSource
    if (
      (node.layerSet === undefined ? parent?.layerSet : node.layerSet) &&
      shape?.kind !== 'script'
    ) {
      const layered =
        shape?.kind === 'native'
          ? elementBaseKind(
              'bimClass' in node && node.bimClass ? node.bimClass : node.type,
              kinds,
            )?.traits.includes('layered')
          : shape?.kind === 'recipe' &&
            shape.version === 1 &&
            ELEMENT_RECIPES[shape.recipeId]?.layers
      if (!layered) throw new Error('This construction does not accept layers')
    }
  }
  if (isElementIn(node, kinds) && node.placements) validatePlacementTable(node.placements)
  const requireType = (id: AnyNodeId, expected: string, occurrence?: AnyNode) => {
    const type = get(id)
    // Historical general occurrences could override the class of a shared
    // type, or outlive it. Preserve the authored reference until it is edited.
    const legacy = stored && !isNativeConstruction(node) && !isNativeConstruction(type)
    if (legacy && !type) return
    if (!isElementType(type)) throw new Error(`Missing element type: ${id}`)
    // Older generic graphs allowed proxy occurrences of composite types.
    // The stricter class contract starts at the shared element activation.
    if (!legacy && (profile?.active ?? Object.keys(kinds).length > 0) && type.bimClass !== expected)
      throw new Error(`Element type class mismatch: ${id}`)
    const recipe = (value: unknown) =>
      isNativeConstruction(value) ? value.shapeSource.recipeId : undefined
    if (recipe(type) !== recipe(occurrence))
      throw new Error(`Element type construction mismatch: ${id}`)
  }
  for (const surface of node.contracts?.hostsOpening ?? [])
    validateElementSurfaceFrame(surface.frame)
  const surfaces = node.contracts?.hostsOpening ?? []
  if (surfaces.length > 1 && new Set(surfaces.map((s) => s.surfaceId)).size !== surfaces.length)
    throw new Error('Duplicate element surfaceId')
  if (isElementType(node)) {
    for (const part of node.parts ?? []) if (part.typeId) requireType(part.typeId, part.bimClass)
    rejectReferenceCycle(node.id, get, 'parts', kinds)
    return
  }
  if (node.partOf) rejectReferenceCycle(node.id, get, 'partOf', kinds)
  if (node.supportedBy) rejectReferenceCycle(node.id, get, 'supportedBy', kinds)
  if (node.typeId) requireType(node.typeId, bimClassOf(node, kinds), node)
  if (node.containedIn !== null) {
    const container = get(node.containedIn)
    if (!container || !['level', 'building', 'site'].includes(container.type))
      throw new Error(`Invalid element containedIn: ${node.containedIn}`)
  }
  for (const id of [node.partOf?.assemblyId]) {
    if (!id) continue
    const parent = get(id)
    // Native members may be children of an existing procedural or lean-to assembly.
    if (
      parent &&
      isNativeConstruction(node) &&
      structuralKinds.has(node.type) &&
      !isElementIn(parent, kinds) &&
      !isElementType(parent)
    )
      continue
    if (!isElementIn(parent, kinds)) throw new Error(`Missing element host or assembly: ${id}`)
    if (parent.containedIn !== node.containedIn)
      throw new Error(`Element containedIn disagrees with parent: ${node.id}`)
  }
  if (node.supportedBy && node.supportedBy.nodeId !== 'ground') {
    const support = get(node.supportedBy.nodeId as AnyNodeId)
    const historicalSupport =
      !support &&
      stored &&
      isNativeConstruction(node) &&
      structuralKinds.has(node.type) &&
      'supportSlabId' in node &&
      node.supportSlabId === node.supportedBy.nodeId
    if (!historicalSupport && (!support || isElementType(support)))
      throw new Error(`Invalid element support: ${node.supportedBy.nodeId}`)
  }
  let ancestor = node.parentId ? get(node.parentId as AnyNodeId) : undefined
  const ancestry = new Set<AnyNodeId>([node.id])
  let spatial: string | null = null
  while (ancestor && ancestor.type !== 'level') {
    if (ancestor.type === 'building' || ancestor.type === 'site') spatial ??= ancestor.id
    if (ancestry.has(ancestor.id)) throw new Error('Element parent cycle')
    ancestry.add(ancestor.id)
    ancestor = ancestor.parentId ? get(ancestor.parentId as AnyNodeId) : undefined
  }
  if (
    (spatial ?? ancestor?.id ?? null) !== node.containedIn ||
    (ancestor && ancestor.id !== node.containedIn)
  )
    throw new Error(`Element byLevel contradicts containedIn: ${node.id}`)
  // What an unknown host already holds stays (`isKindKnown`); nothing new goes on it.
  const host = node.hostedBy && get(node.hostedBy.hostId as AnyNodeId)
  if (node.hostedBy && !(unchanged && host && !isKindKnown(host))) {
    const surface = resolveElementHost(get, node.hostedBy, kinds)
    validateElementSurfaceFrame(surface.frame)
    if (isNativeConstruction(node)) {
      const record = node as Record<string, unknown>
      for (const [key, value] of Object.entries(surface.fields))
        if (record[key] !== value) throw new Error(`Contradictory host projection: ${key}`)
    }
  }
  if (isNativeConstruction(node)) {
    const record = node as Record<string, unknown>
    roofBehavior(node)?.validate(node, get)
    validateCirculation(node, get, stored)
    // Standalone distribution graphs can have explicitly rooted, level-local runs.
    // A missing reference is never an invitation to promote an orphan to a root.
    if (
      !node.containedIn &&
      !roofFamily.has(node.type) &&
      !structuralKinds.has(node.type) &&
      !hasNativeTrait(node, 'wallCut') &&
      !(node.parentId === null && isPortNode(node))
    )
      throw new Error('Native element requires a spatial container')
    if (hasNativeTrait(node, 'wallCut') && node.hostedBy && node.hostedBy.cutMode !== 'through')
      throw new Error('An opening must cut through its host')
    if (
      node.hostedBy &&
      node.surfaceBinding &&
      (node.surfaceBinding.target !== node.hostedBy.hostId ||
        node.surfaceBinding.feature !== node.hostedBy.surfaceId)
    )
      throw new Error('Contradictory surface binding')
    for (const field of ['wallId', 'dormerId', 'roofSegmentId'])
      if (record[field] != null && record[field] !== node.hostedBy?.hostId)
        throw new Error(`Contradictory host projection: ${field}`)
    if (record.supportSlabId != null && record.supportSlabId !== node.supportedBy?.nodeId)
      throw new Error('Contradictory slab support')
  }
}

export function assertElementWriteShape(node: AnyNode, kinds = ELEMENT_BASE_KINDS): void {
  const role = elementRole(node, kinds)
  if (!role) return
  if ('scale' in node) throw new Error('Element transforms do not support scale')
  if (role === 'definition' && 'children' in node)
    throw new Error('Element types cannot contain spatial children')
}

/** One reverse-reference closure and rule set for indexed transactions and record writers. */
export function validateAffectedElementRelations(
  changed: Iterable<AnyNodeId>,
  get: (id: AnyNodeId) => AnyNode | undefined,
  dependents: (id: AnyNodeId) => Iterable<AnyNodeId>,
  profile?: ConstructionProfile,
  prior?: (id: AnyNodeId) => AnyNode | undefined,
  patch?: (id: AnyNodeId) => SceneNodePatch | undefined,
): void {
  const affected = new Set(changed)
  for (const id of affected) for (const dependent of dependents(id)) affected.add(dependent)
  for (const id of affected) {
    const node = get(id)
    if (node) validateElementRelations(node, get, profile, prior?.(id), patch?.(id))
  }
}

export function validateElementGraphChanges(
  before: Record<AnyNodeId, AnyNode>,
  next: Record<AnyNodeId, AnyNode>,
  changed: Iterable<AnyNodeId>,
): void {
  const affected = new Set(changed)
  const topology = new Set<AnyNodeId>()
  for (const id of [...affected]) {
    if (before[id]?.parentId !== next[id]?.parentId || before[id]?.type !== next[id]?.type)
      topology.add(id)
    for (const parent of [before[id]?.parentId, next[id]?.parentId])
      if (parent && isElementType(next[parent as AnyNodeId])) affected.add(parent as AnyNodeId)
  }
  // Sparse drafts can add edges only from changed nodes, already included above.
  const base = (nodes: typeof next) => {
    let source = nodes
    while (recordBase(source)) source = recordBase(source)!
    return source
  }
  const old = base(before),
    current = base(next)
  if (elementDependents(old, '') && elementDependents(current, '')) {
    const descendants = new Set(topology)
    for (const id of descendants) {
      for (const nodes of [before, next]) {
        const node = nodes[id]
        if (node && 'children' in node && Array.isArray(node.children))
          for (const child of node.children) descendants.add(child as AnyNodeId)
      }
      affected.add(id)
    }
    validateAffectedElementRelations(
      affected,
      (id) => next[id],
      (id) => {
        const node = next[id]
        if (node && ['site', 'building', 'level'].includes(node.type) && !topology.has(id))
          return []
        const users = elementDependents(old, id)!
        return old === current
          ? (users as Iterable<AnyNodeId>)
          : ([...users, ...elementDependents(current, id)!] as AnyNodeId[])
      },
      undefined,
      (id) => before[id],
    )
    return
  }
  const elements = queryNodes(next, { type: [...ELEMENT_RELATION_KINDS] })
  if (!elements.length) return
  const reverse = new Map<AnyNodeId, Set<AnyNodeId>>()
  for (const node of elements) {
    const refs = isElementType(node)
      ? (node.parts?.map((part) => part.typeId) ?? [])
      : isElementNode(node)
        ? [
            node.typeId,
            node.hostedBy?.hostId,
            node.partOf?.assemblyId,
            node.supportedBy?.nodeId,
            node.containedIn,
          ]
        : []
    for (const ref of refs) {
      if (!ref || ref === 'ground') continue
      const id = ref as AnyNodeId
      let bucket = reverse.get(id)
      if (!bucket) {
        bucket = new Set()
        reverse.set(id, bucket)
      }
      bucket.add(node.id)
    }
    // An ancestor reparent may change byLevel without changing any element record.
    const seen = new Set<AnyNodeId>()
    let parent = node.parentId as AnyNodeId | null
    while (parent && !seen.has(parent)) {
      if (topology.has(parent)) {
        affected.add(node.id)
        break
      }
      seen.add(parent)
      parent = next[parent]?.parentId as AnyNodeId | null
    }
  }
  validateAffectedElementRelations(
    affected,
    (id) => next[id],
    (id) => {
      const node = next[id]
      if (node && ['site', 'building', 'level'].includes(node.type) && !topology.has(id)) return []
      return reverse.get(id) ?? []
    },
    undefined,
    (id) => before[id],
  )
}

function rejectReferenceCycle(
  start: AnyNodeId,
  get: (id: AnyNodeId) => AnyNode | undefined,
  relation: 'parts' | 'partOf' | 'supportedBy',
  kinds = ELEMENT_BASE_KINDS,
): void {
  const active = new Set<AnyNodeId>()
  const done = new Set<AnyNodeId>()
  const visit = (id: AnyNodeId) => {
    if (active.has(id)) throw new Error(`Element ${relation} cycle: ${id}`)
    if (done.has(id)) return
    active.add(id)
    const node = get(id)
    if (isElementType(node) && relation === 'parts') {
      for (const part of node.parts ?? []) if (part.typeId) visit(part.typeId)
    } else if (isElementIn(node, kinds)) {
      const target =
        relation === 'partOf'
          ? node.partOf?.assemblyId
          : relation === 'supportedBy'
            ? node.supportedBy?.nodeId
            : undefined
      if (target && target !== 'ground') visit(target as AnyNodeId)
    }
    active.delete(id)
    done.add(id)
  }
  visit(start)
}
