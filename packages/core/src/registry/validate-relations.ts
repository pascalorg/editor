import { elementContracts, validateElementSurfaceFrame } from '../lib/element-transform'
import { validatePlacementTable } from '../lib/placement-table'
import { validateProceduralRelations } from '../procedural-items/query'
import { queryNodes } from '../runtime/node-queries'
import { parseNode } from '../schema/compiled-node-parsers'
import { ELEMENT_ROOT_KINDS, isElementNode } from '../schema/element-classes'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { validatePortLinkChanges } from '../services/port-links'
import { nodeRegistry } from './registry'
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
  validatePortLinkChanges(
    affected,
    (id) => next[id as AnyNodeId],
    (id) => before[id as AnyNodeId],
  )
  validateElementGraphChanges(before, next, affected)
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
    const definition = nodeRegistry.get(node.type)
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
): void {
  if (!isElementNode(node) && node.type !== 'element-type') return
  assertElementWriteShape(node)
  if (isElementNode(node) && node.placements) validatePlacementTable(node.placements)
  const parsed = parseNode(
    isElementNode(node) && node.placements ? { ...node, placements: undefined } : node,
  )
  if (!parsed.success) throw new Error(`Invalid ${node.type} ${node.id}: ${parsed.error.message}`)
  // Parsing checks the proposed record without normalizing the persisted write.
  const requireType = (id: AnyNodeId) => {
    if (get(id)?.type !== 'element-type') throw new Error(`Missing element type: ${id}`)
  }
  for (const surface of node.contracts?.hostsOpening ?? [])
    validateElementSurfaceFrame(surface.frame)
  const surfaces = node.contracts?.hostsOpening ?? []
  if (new Set(surfaces.map((s) => s.surfaceId)).size !== surfaces.length)
    throw new Error('Duplicate element surfaceId')
  if (node.type === 'element-type') {
    for (const part of node.parts ?? []) if (part.typeId) requireType(part.typeId)
    rejectReferenceCycle(node.id, get, 'parts')
    return
  }
  rejectReferenceCycle(node.id, get, 'partOf')
  rejectReferenceCycle(node.id, get, 'supportedBy')
  if (node.typeId) requireType(node.typeId)
  if (node.containedIn !== null) {
    const container = get(node.containedIn)
    if (!container || !['level', 'building', 'site'].includes(container.type))
      throw new Error(`Invalid element containedIn: ${node.containedIn}`)
  }
  for (const id of [node.partOf?.assemblyId, node.hostedBy?.hostId]) {
    if (!id) continue
    const parent = get(id)
    if (!isElementNode(parent)) throw new Error(`Missing element host or assembly: ${id}`)
    if (parent.containedIn !== node.containedIn)
      throw new Error(`Element containedIn disagrees with parent: ${node.id}`)
  }
  if (node.supportedBy && node.supportedBy.nodeId !== 'ground') {
    const support = get(node.supportedBy.nodeId as AnyNodeId)
    if (!support || support.type === 'element-type')
      throw new Error(`Invalid element support: ${node.supportedBy.nodeId}`)
  }
  let ancestor = node.parentId ? get(node.parentId as AnyNodeId) : undefined
  const ancestry = new Set<AnyNodeId>([node.id])
  while (ancestor && ancestor.type !== 'level') {
    if (ancestry.has(ancestor.id)) throw new Error('Element parent cycle')
    ancestry.add(ancestor.id)
    ancestor = ancestor.parentId ? get(ancestor.parentId as AnyNodeId) : undefined
  }
  const expectedLevel =
    node.containedIn && get(node.containedIn)?.type === 'level' ? node.containedIn : null
  if ((ancestor?.id ?? null) !== expectedLevel)
    throw new Error(`Element byLevel contradicts containedIn: ${node.id}`)
  if (node.hostedBy) {
    const ref = node.hostedBy
    const host = get(ref.hostId)
    if (!isElementNode(host)) throw new Error(`Missing element host: ${ref.hostId}`)
    if (
      ref.hostPlacementId !== undefined &&
      !host.placements?.rows.some(
        (row) => row.placementId === ref.hostPlacementId && !row.suppressed,
      )
    )
      throw new Error(`Missing host placement: ${ref.hostPlacementId}`)
    const surface = elementContracts({ get }, host)?.hostsOpening?.find(
      (s) => s.surfaceId === ref.surfaceId,
    )
    if (!surface) throw new Error(`Unknown element surface: ${ref.surfaceId}`)
    validateElementSurfaceFrame(surface.frame)
  }
}

export function assertElementWriteShape(node: AnyNode): void {
  if (!isElementNode(node) && node.type !== 'element-type') return
  if ('scale' in node) throw new Error('Element transforms do not support scale')
  if (node.type === 'element-type' && 'children' in node)
    throw new Error('Element types cannot contain spatial children')
}

/** One reverse-reference closure and rule set for indexed transactions and record writers. */
export function validateAffectedElementRelations(
  changed: Iterable<AnyNodeId>,
  get: (id: AnyNodeId) => AnyNode | undefined,
  dependents: (id: AnyNodeId) => Iterable<AnyNodeId>,
): void {
  const affected = new Set(changed)
  for (const id of affected) for (const dependent of dependents(id)) affected.add(dependent)
  for (const id of affected) {
    const node = get(id)
    if (isElementNode(node) || node?.type === 'element-type') validateElementRelations(node, get)
  }
}

export function validateElementGraphChanges(
  before: Record<AnyNodeId, AnyNode>,
  next: Record<AnyNodeId, AnyNode>,
  changed: Iterable<AnyNodeId>,
): void {
  const elements = queryNodes(next, { type: [...ELEMENT_ROOT_KINDS] })
  if (!elements.length) return
  const affected = new Set(changed)
  const topology = new Set<AnyNodeId>()
  for (const id of [...affected]) {
    if (before[id]?.parentId !== next[id]?.parentId || before[id]?.type !== next[id]?.type)
      topology.add(id)
    for (const parent of [before[id]?.parentId, next[id]?.parentId])
      if (parent && next[parent as AnyNodeId]?.type === 'element-type')
        affected.add(parent as AnyNodeId)
  }
  const reverse = new Map<AnyNodeId, Set<AnyNodeId>>()
  for (const node of elements) {
    const refs =
      node.type === 'element-type'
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
  )
}

function rejectReferenceCycle(
  start: AnyNodeId,
  get: (id: AnyNodeId) => AnyNode | undefined,
  relation: 'parts' | 'partOf' | 'supportedBy',
): void {
  const active = new Set<AnyNodeId>()
  const done = new Set<AnyNodeId>()
  const visit = (id: AnyNodeId) => {
    if (active.has(id)) throw new Error(`Element ${relation} cycle: ${id}`)
    if (done.has(id)) return
    active.add(id)
    const node = get(id)
    if (node?.type === 'element-type' && relation === 'parts') {
      for (const part of node.parts ?? []) if (part.typeId) visit(part.typeId)
    } else if (isElementNode(node)) {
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
