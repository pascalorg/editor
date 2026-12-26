import { spatialContainer } from '../registry/element-host'
import { surfaceHostOf } from '../registry/surface-host'
import { hasNativeTrait, isNativeConstruction } from '../schema/element-base-kinds'
import type { AnyNode } from '../schema/types'
import { areSemanticValuesEqual } from '../utils/semantic-equal'

type Read = (id: string) => AnyNode | undefined
export const structuralKinds = new Set([
  'stair',
  'stair-segment',
  'elevator',
  'slab',
  'column',
  'beam',
  'wall',
])

/** Native geometry uses the parent's coordinates even inside a placed assembly. */
export function structuralRelations(node: AnyNode, get: Read) {
  const containedIn = spatialContainer(node, get)
  return {
    containedIn,
    partOf:
      node.parentId && node.parentId !== containedIn
        ? { assemblyId: node.parentId, partId: node.id }
        : undefined,
  }
}

export function slabSupport(node: { supportSlabId?: string; supportedBy?: { nodeId: string } }) {
  const id = node.supportSlabId
  if (node.supportedBy?.nodeId !== id) return { supportedBy: id ? { nodeId: id } : undefined }
}

/** Settle against the final graph, after multi-create, reparent and support election. */
export function settleStructuralRelations(
  before: Read,
  after: Read,
  changed: Iterable<string>,
  write: (id: string, patch: Record<string, unknown>) => void,
) {
  const moved = new Set<string>()
  const work = new Set(changed)
  for (const id of work) {
    const node = after(id)
    if (!node) continue
    const old = before(id)
    const reparent = moved.has(id) || old?.parentId !== node.parentId
    if (
      (reparent || (hasNativeTrait(node, 'joins') && !hasNativeTrait(old, 'joins'))) &&
      'children' in node
    )
      for (const child of node.children ?? []) {
        moved.add(child)
        work.add(child)
      }
    if (
      !isNativeConstruction(node) ||
      !(structuralKinds.has(node.type) || hasNativeTrait(node, 'wallCut'))
    )
      continue
    // A change of path alone cannot alter containment or support.
    if (
      !reparent &&
      hasNativeTrait(node, 'joins') &&
      hasNativeTrait(old, 'joins') &&
      node.containedIn === node.parentId &&
      node.supportSlabId === old.supportSlabId
    )
      continue
    const patch: Record<string, unknown> = {}
    const project = (field: string, value: unknown) => {
      const current = (node as Record<string, unknown>)[field]
      if (areSemanticValuesEqual(current, value)) {
        delete patch[field]
        return
      }
      if (
        current != null &&
        !areSemanticValuesEqual(current, (old as Record<string, unknown> | undefined)?.[field])
      )
        throw new Error(`Contradictory structural relationship: ${field}`)
      patch[field] = value
    }
    if (hasNativeTrait(node, 'wallCut')) {
      const container = spatialContainer(node, after)
      project('containedIn', container)
      const parent = node.parentId && node.parentId !== container ? after(node.parentId) : undefined
      if (reparent && old) {
        for (const field of ['wallId', 'roofSegmentId', 'dormerId', 'dormerFace', 'roofFace'])
          if (
            areSemanticValuesEqual(
              (node as Record<string, unknown>)[field],
              (old as Record<string, unknown>)[field],
            ) &&
            (node as Record<string, unknown>)[field] != null
          )
            patch[field] = undefined
      }
      if (parent) {
        const surface = surfaceHostOf(parent)
        const field = 'dormerFace' in node ? node.dormerFace : undefined
        const side = node.side === 'back' ? 1 : 0
        const surfaceId =
          ('dormerFace' in patch ? undefined : field) ??
          ('roofFace' in patch ? undefined : node.roofFace) ??
          node.surfaceBinding?.feature ??
          surface?.opening?.features(parent)[side] ??
          surface?.features?.(parent, after)[side] ??
          node.hostedBy?.surfaceId
        if (!surfaceId) throw new Error('Missing opening host surface')
        const fields = surface?.opening?.fields?.(parent, surfaceId)
        if (fields) for (const [key, value] of Object.entries(fields)) project(key, value)
        const ref = node.hostedBy
        if (
          ref?.hostId === parent.id &&
          ref.cutMode === 'through' &&
          !old &&
          node.wallId === parent.id &&
          (ref.surfaceId === 'a' || ref.surfaceId === 'b')
        ) {
          if (ref.surfaceId !== surfaceId) patch.hostedBy = { ...ref, surfaceId }
        } else if (
          ref?.hostId !== parent.id ||
          ref.surfaceId !== surfaceId ||
          ref.cutMode !== 'through'
        )
          project('hostedBy', { hostId: parent.id, surfaceId, cutMode: 'through' })
      } else if (node.hostedBy) project('hostedBy', undefined)
      if (Object.keys(patch).length) write(id, patch)
      continue
    }
    if (
      !node.hostedBy &&
      (reparent ||
        !node.containedIn ||
        node.parentId !== (node.partOf?.assemblyId ?? node.containedIn))
    ) {
      const { containedIn, partOf } = structuralRelations(node, after)
      project('containedIn', containedIn)
      if (!node.partOf || node.partOf.assemblyId !== partOf?.assemblyId) project('partOf', partOf)
    }
    if (hasNativeTrait(node, 'slabSupport')) {
      const prior = hasNativeTrait(old, 'slabSupport') ? old.supportSlabId : undefined
      const support = prior !== node.supportSlabId && slabSupport(node)
      if (support) project('supportedBy', support.supportedBy)
    }
    if (Object.keys(patch).length) write(id, patch)
  }
}
