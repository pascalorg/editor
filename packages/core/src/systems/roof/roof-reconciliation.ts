import type { BatchReconciler, ReconciliationDraft } from '../../registry/batch-reconciliation'
import { queryNodes } from '../../runtime/node-queries'
import {
  type AnyNode,
  type AnyNodeId,
  createDefaultGuttersForSegment,
  createDefaultRidgeVentsForSegment,
  type DownspoutNode,
  DownspoutNode as DownspoutNodeSchema,
  defaultDownspoutMetadata,
  type GutterEaveSide,
  type GutterEdgeExclusion,
  type GutterNode,
  generateId,
  getDefaultGutterSide,
  isAutoGutterEnabled,
  isAutoRidgeVentEnabled,
  isDefaultDownspoutNode,
  isDefaultGutterNode,
  isDefaultRidgeVentNode,
  type LeanToExtensionNode,
  type RoofNode,
  type RoofSegmentNode,
} from '../../schema'
import { downspoutLink, downspoutMount, outletLink } from '../../schema/nodes/downspout'
import { roofVentType } from '../../schema/nodes/roof-vent'
import {
  planAutomaticDownspouts,
  resolveAutomaticDownspoutLength,
} from '../../systems/roof/automatic-downspout'

const DEFAULT_RIDGE_VENT_REFRESH_FIELDS = new Set<string>([
  'roofSystem',
  'roofType',
  'width',
  'depth',
  'pitch',
  'overhang',
  'gableOverhang',
  'wallThickness',
  'shingleThickness',
  'gambrelLowerWidthRatio',
  'mansardSteepWidthRatio',
  'dutchHipWidthRatio',
  'dutchWaistLengthRatio',
  'dutchGabletRake',
])

const DEFAULT_GUTTER_REFRESH_FIELDS = new Set<string>([
  'metadata',
  'position',
  'rotation',
  'roofType',
  'width',
  'depth',
  'wallHeight',
  'pitch',
  'overhang',
  'gableOverhang',
  'wallThickness',
  'trim',
])

export function shouldRefreshDefaultRidgeVents(data: Partial<AnyNode>) {
  return Object.keys(data).some((key) => DEFAULT_RIDGE_VENT_REFRESH_FIELDS.has(key))
}

function refreshDefaultRidgeVentsForSegment(
  nextNodes: Record<AnyNodeId, AnyNode>,
  segment: RoofSegmentNode,
  addedRoots: AnyNodeId[],
): AnyNodeId[] {
  const childIds = Array.isArray(segment.children) ? (segment.children as AnyNodeId[]) : []
  if (!isAutoRidgeVentEnabled(segment, nextNodes)) return []

  const defaultIds = childIds.filter((childId) =>
    isDefaultRidgeVentNode(nextNodes[childId], segment.id),
  )
  const first = defaultIds[0] && nextNodes[defaultIds[0]]
  let typeId = first && 'typeId' in first ? first.typeId : undefined
  const defaultIdSet = new Set(defaultIds)
  for (const id of defaultIds) {
    delete nextNodes[id]
  }

  const nextVents = createDefaultRidgeVentsForSegment(segment)
  const created: AnyNodeId[] = []
  // A flat roof can acquire its first ridge in this edit.
  if (nextVents.length && !typeId) {
    const type = roofVentType(
      'ridge-vent',
      (id) => nextNodes[id],
      queryNodes(nextNodes, { type: 'element-type' }),
    )
    typeId = type.id
    if (!nextNodes[type.id]) {
      nextNodes[type.id] = type
      addedRoots.push(type.id)
      created.push(type.id)
    }
  }
  for (const vent of nextVents) {
    created.push(vent.id)
    nextNodes[vent.id as AnyNodeId] = {
      ...vent,
      typeId,
      parentId: segment.id,
    } as AnyNode
  }

  nextNodes[segment.id as AnyNodeId] = {
    ...segment,
    children: [
      ...childIds.filter((childId) => !defaultIdSet.has(childId)),
      ...nextVents.map((vent) => vent.id as AnyNodeId),
    ],
  } as AnyNode

  return created
}

export function shouldRefreshDefaultGutters(data: Partial<AnyNode>) {
  return Object.keys(data).some((key) => DEFAULT_GUTTER_REFRESH_FIELDS.has(key))
}

function getLeanToGutterExclusions(
  nodes: Record<AnyNodeId, AnyNode>,
  segmentId: RoofSegmentNode['id'],
): GutterEdgeExclusion[] {
  return queryNodes<LeanToExtensionNode>(nodes, { type: 'lean-to-extension' }).flatMap((node) => {
    if (
      node.connectionMode !== 'auto' ||
      node.hostRoofSegmentId !== segmentId ||
      !node.hostRoofEdge
    ) {
      return []
    }
    const range = node.hostRoofEdgeRange ?? [0, 1]
    return [{ side: node.hostRoofEdge, from: range[0], to: range[1] }]
  })
}

type DefaultGutterRefreshResult = {
  dirtyIds: AnyNodeId[]
  deletedIds: AnyNodeId[]
}

// When an eave carries several default gutter runs on the same side (e.g. a run
// split by a lean-to exclusion), reuse the existing node whose plan position is
// closest to the desired run rather than an arbitrary queue order — otherwise
// the runs swap positions and their downspouts follow the wrong segment.
function takeNearestGutterId(
  candidateIds: AnyNodeId[],
  desired: GutterNode,
  nodes: Record<AnyNodeId, AnyNode>,
): AnyNodeId | undefined {
  if (candidateIds.length === 0) return undefined
  let bestIndex = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let i = 0; i < candidateIds.length; i++) {
    const node = nodes[candidateIds[i]!]
    const position =
      node && 'position' in node ? (node.position as number[] | undefined) : undefined
    const dx = (position?.[0] ?? 0) - desired.position[0]
    const dz = (position?.[2] ?? 0) - desired.position[2]
    const distance = dx * dx + dz * dz
    if (distance < bestDistance) {
      bestDistance = distance
      bestIndex = i
    }
  }
  return candidateIds.splice(bestIndex, 1)[0]
}

function refreshDefaultGuttersForSegment(
  nextNodes: Record<AnyNodeId, AnyNode>,
  segment: RoofSegmentNode,
  roofSegments: readonly RoofSegmentNode[],
): DefaultGutterRefreshResult {
  const childIds = Array.isArray(segment.children) ? (segment.children as AnyNodeId[]) : []
  const existingIds = childIds.filter((childId) =>
    isDefaultGutterNode(nextNodes[childId], segment.id),
  )
  if (!isAutoGutterEnabled(segment, nextNodes) && existingIds.length === 0) {
    return { dirtyIds: [], deletedIds: [] }
  }

  const existingBySide = new Map<GutterEaveSide, AnyNodeId[]>()
  for (const id of existingIds) {
    const side = getDefaultGutterSide(nextNodes[id], segment.id)
    if (!side) continue
    const ids = existingBySide.get(side) ?? []
    ids.push(id)
    existingBySide.set(side, ids)
  }

  const desiredGutters = isAutoGutterEnabled(segment, nextNodes)
    ? createDefaultGuttersForSegment(
        segment,
        roofSegments,
        getLeanToGutterExclusions(nextNodes, segment.id),
      )
    : []
  const desiredChildIds: AnyNodeId[] = []
  const dirtyIds: AnyNodeId[] = []

  for (const desired of desiredGutters) {
    const side = getDefaultGutterSide(desired, segment.id)
    if (!side) continue
    const matchingIds = existingBySide.get(side)
    const existingId = matchingIds
      ? takeNearestGutterId(matchingIds, desired, nextNodes)
      : undefined

    if (existingId) {
      const existing = nextNodes[existingId] as GutterNode
      nextNodes[existingId] = {
        ...existing,
        parentId: segment.id,
        roofSegmentId: segment.id,
        position: desired.position,
        rotation: desired.rotation,
        length: desired.length,
      } as AnyNode
      desiredChildIds.push(existingId)
      dirtyIds.push(existingId)
      continue
    }

    const desiredId = desired.id as AnyNodeId
    nextNodes[desiredId] = { ...desired, parentId: segment.id } as AnyNode
    desiredChildIds.push(desiredId)
    dirtyIds.push(desiredId)
  }

  const retainedIdSet = new Set(desiredChildIds)
  const deletedIds = existingIds.filter((id) => !retainedIdSet.has(id))
  const deletedGutterIds = new Set(deletedIds)
  for (const nodeId of childIds) {
    const node = nextNodes[nodeId]
    if (
      node?.type === 'downspout' &&
      downspoutMount(node).gutterId &&
      deletedGutterIds.has(downspoutMount(node).gutterId as AnyNodeId)
    ) {
      deletedIds.push(nodeId)
    }
  }

  const deletedIdSet = new Set(deletedIds)
  for (const id of deletedIds) delete nextNodes[id]

  // Replaying an already settled update must not move retained gutters
  // past their downspouts. Only a newly created run needs a new slot.
  const present = new Set(childIds)
  nextNodes[segment.id as AnyNodeId] = {
    ...segment,
    children: [
      ...childIds.filter((childId) => !deletedIdSet.has(childId)),
      ...desiredChildIds.filter((childId) => !present.has(childId)),
    ],
  } as AnyNode

  return { dirtyIds, deletedIds }
}

function roofSegmentsOf(nodes: Record<AnyNodeId, AnyNode>, id: AnyNodeId) {
  const roof = nodes[id]
  if (roof?.type !== 'roof') return []
  return roof.children.map((child) => nodes[child]).filter((n) => n?.type === 'roof-segment')
}

function refreshDefaultDownspoutsForRoof(
  nextNodes: Record<AnyNodeId, AnyNode>,
  roofSegments: readonly RoofSegmentNode[],
): DefaultGutterRefreshResult {
  const gutters = roofSegments.flatMap((current) => {
    return (current.children ?? [])
      .map((childId) => nextNodes[childId as AnyNodeId])
      .filter((node): node is GutterNode => isDefaultGutterNode(node, current.id))
  })
  const gutterById = new Map<string, GutterNode>(gutters.map((gutter) => [gutter.id, gutter]))
  const downspouts = roofSegments
    .flatMap((segment) => (segment.children ?? []).map((id) => nextNodes[id as AnyNodeId]))
    .filter(
      (node): node is DownspoutNode =>
        node?.type === 'downspout' && gutterById.has(downspoutMount(node).gutterId ?? ''),
    )
  const generated = downspouts.filter((downspout) => {
    if (!isDefaultDownspoutNode(downspout)) return false
    const { gutterId, outletId } = downspoutMount(downspout)
    const gutter = gutterId ? gutterById.get(gutterId) : undefined
    return gutter?.outlets.some(
      (outlet) => outlet.id === outletId && outlet.generatedBy === 'default-downspout',
    )
  })
  const generatedIds = new Set(generated.map((downspout) => downspout.id))
  const manual = downspouts.filter((downspout) => !generatedIds.has(downspout.id))
  const placements = planAutomaticDownspouts({
    segments: roofSegments,
    gutters,
    downspouts: manual,
  })
  const segmentById = new Map<string, RoofSegmentNode>(
    roofSegments.map((segment) => [segment.id, segment]),
  )
  const availableByGutter = new Map<string, DownspoutNode[]>()
  for (const downspout of generated) {
    const { gutterId } = downspoutMount(downspout)
    if (!gutterId) continue
    const available = availableByGutter.get(gutterId) ?? []
    available.push(downspout)
    availableByGutter.set(gutterId, available)
  }

  const retainedIds = new Set<AnyNodeId>()
  const retainedOutletIds = new Set<string>()
  const dirtyIds = new Set<AnyNodeId>()
  const deletedIds: AnyNodeId[] = []
  const linksByGutter = new Map(
    gutters.map((g) => [
      g.id,
      (g.links ?? []).filter((l) => !generatedIds.has(l.target as DownspoutNode['id'])),
    ]),
  )
  const outletsByGutter = new Map(gutters.map((gutter) => [gutter.id, [...(gutter.outlets ?? [])]]))

  for (const placement of placements) {
    const gutter = gutterById.get(placement.gutterId)
    if (!gutter?.roofSegmentId) continue
    const segment = segmentById.get(gutter.roofSegmentId)
    if (!segment) continue
    const outlets = outletsByGutter.get(gutter.id) ?? []
    const available = availableByGutter.get(gutter.id) ?? []
    let bestIndex = -1
    let bestDistance = Number.POSITIVE_INFINITY
    for (let index = 0; index < available.length; index++) {
      const candidate = available[index]!
      const outlet = outlets.find((entry) => entry.id === downspoutMount(candidate).outletId)
      const distance = outlet ? Math.abs(outlet.offset - placement.offset) : 0
      if (distance < bestDistance) {
        bestDistance = distance
        bestIndex = index
      }
    }

    const existing = bestIndex >= 0 ? available.splice(bestIndex, 1)[0] : undefined
    const outletId = (existing && downspoutMount(existing).outletId) ?? generateId('outlet')
    const outletIndex = outlets.findIndex((outlet) => outlet.id === outletId)
    const outlet = {
      id: outletId,
      offset: placement.offset,
      diameter: 0.07,
      generatedBy: 'default-downspout' as const,
    }
    if (outletIndex >= 0) outlets[outletIndex] = { ...outlets[outletIndex]!, ...outlet }
    else outlets.push(outlet)
    outletsByGutter.set(gutter.id, outlets)
    retainedOutletIds.add(outletId)

    const length = resolveAutomaticDownspoutLength(nextNodes, segment, gutter, placement.offset)
    const downspout = existing
      ? ({
          ...existing,
          parentId: segment.id,
          links: [downspoutLink(gutter.id, outletId)],
          length: existing.lengthMode === 'manual' ? existing.length : length,
          lengthMode: existing.lengthMode === 'manual' ? 'manual' : 'to-ground',
        } as DownspoutNode)
      : DownspoutNodeSchema.parse({
          name: 'Downspout',
          parentId: segment.id,
          links: [downspoutLink(gutter.id, outletId)],
          length,
          lengthMode: 'to-ground',
          diameter: outlet.diameter,
          metadata: defaultDownspoutMetadata(),
        })
    nextNodes[downspout.id as AnyNodeId] = downspout as AnyNode
    linksByGutter.get(gutter.id)!.push(outletLink(downspout.id, outletId))
    retainedIds.add(downspout.id as AnyNodeId)
    dirtyIds.add(downspout.id as AnyNodeId)

    const currentSegment = segmentById.get(segment.id)!
    const updated = {
      ...currentSegment,
      children: Array.from(new Set([...currentSegment.children, downspout.id])),
    } as RoofSegmentNode
    nextNodes[segment.id] = updated
    segmentById.set(segment.id, updated)
    dirtyIds.add(segment.id)
  }

  for (const [gutterId, outlets] of outletsByGutter) {
    const gutter = gutterById.get(gutterId)!
    nextNodes[gutterId as AnyNodeId] = {
      ...gutter,
      links: linksByGutter.get(gutter.id)!,
      outlets: outlets.filter(
        (outlet) => outlet.generatedBy !== 'default-downspout' || retainedOutletIds.has(outlet.id),
      ),
    } as AnyNode
    dirtyIds.add(gutterId as AnyNodeId)
  }

  for (const downspout of generated) {
    const downspoutId = downspout.id as AnyNodeId
    if (retainedIds.has(downspoutId)) continue
    // Unretained generated outlets were already removed above.
    const parent = segmentById.get(downspout.parentId ?? '')
    if (parent) {
      const updated = { ...parent, children: parent.children.filter((id) => id !== downspout.id) }
      segmentById.set(parent.id, updated)
      nextNodes[parent.id] = updated
      dirtyIds.add(parent.id)
    }
    delete nextNodes[downspoutId]
    deletedIds.push(downspoutId)
  }

  return { dirtyIds: [...dirtyIds], deletedIds }
}

/**
 * The existing nodes the default gutter refresh of `roofIds` may keep, move or
 * replace: each roof's default gutters and the downspouts on them. Which of
 * them survive depends on the gutters the refresh mints, whose ids are random.
 * `hosts` receives the roof segments whose `children` the refresh rewrites.
 */
function collectRefreshedDefaults(
  nodes: Record<AnyNodeId, AnyNode>,
  roofIds: Iterable<AnyNodeId>,
  out: Set<AnyNodeId>,
  hosts: Set<AnyNodeId>,
) {
  const gutterIds = new Set<AnyNodeId>()
  for (const roofId of new Set(roofIds)) {
    for (const segment of roofSegmentsOf(nodes, roofId)) {
      hosts.add(segment.id as AnyNodeId)
      for (const childId of segment.children ?? []) {
        if (isDefaultGutterNode(nodes[childId as AnyNodeId], segment.id)) {
          gutterIds.add(childId as AnyNodeId)
        }
      }
    }
  }
  for (const id of gutterIds) out.add(id)
  if (gutterIds.size > 0) {
    for (const node of queryNodes<DownspoutNode>(nodes, { type: 'downspout' })) {
      if (
        downspoutMount(node).gutterId &&
        gutterIds.has(downspoutMount(node).gutterId as AnyNodeId)
      ) {
        out.add(node.id as AnyNodeId)
      }
    }
  }
}

/**
 * What the default gutter refresh of `roofIds` would touch, without running
 * it: the existing default gutters and downspouts it may keep or replace, and
 * the roof segments whose `children` it rewrites. For previews of edits that
 * trigger the refresh (a roof segment update, a delete).
 */
export function previewDefaultGutterRefresh(
  nodes: Record<AnyNodeId, AnyNode>,
  roofIds: Iterable<AnyNodeId>,
): { unsettledIds: Set<AnyNodeId>; regeneratedHostIds: Set<AnyNodeId> } {
  const unsettledIds = new Set<AnyNodeId>()
  const regeneratedHostIds = new Set<AnyNodeId>()
  collectRefreshedDefaults(nodes, roofIds, unsettledIds, regeneratedHostIds)
  return { unsettledIds, regeneratedHostIds }
}

function drain(roofId: AnyNodeId, { nodes, dirty, deleted, preview }: ReconciliationDraft) {
  if (preview) {
    collectRefreshedDefaults(nodes, [roofId], preview.unsettledIds, preview.regeneratedHostIds)
    return
  }
  const segments = roofSegmentsOf(nodes, roofId)
  if (!segments.length) return
  const collect = (result: DefaultGutterRefreshResult) => {
    for (const id of result.dirtyIds) dirty.add(id)
    for (const id of result.deletedIds) deleted.add(id)
  }
  for (const segment of segments) collect(refreshDefaultGuttersForSegment(nodes, segment, segments))
  collect(refreshDefaultDownspoutsForRoof(nodes, roofSegmentsOf(nodes, roofId)))
}
export const segmentReconciliation: BatchReconciler = {
  plan({ before, after, data, defer }) {
    if (before && !after)
      defer('detach-support', ({ nodes: nextNodes, deleted, dirty }) => {
        for (const roof of queryNodes<RoofNode>(nextNodes, { type: 'roof' })) {
          if (
            deleted.has(roof.id) ||
            roof.support?.kind !== 'roof' ||
            !deleted.has(roof.support.roofSegmentId)
          )
            continue
          const { supportedBy: _, ...placed } = roof
          nextNodes[roof.id] = { ...placed, support: { kind: 'level' } }
          dirty.add(roof.id)
        }
      })
    if (before && after && data && shouldRefreshDefaultRidgeVents(data))
      defer('ridge:' + after.id, ({ nodes, roots, dirty }) => {
        const segment = nodes[after.id]
        if (segment?.type !== 'roof-segment') return
        for (const id of refreshDefaultRidgeVentsForSegment(nodes, segment, roots)) dirty.add(id)
      })
    if (
      !before ||
      !after ||
      before.parentId !== after.parentId ||
      (data && shouldRefreshDefaultGutters(data))
    )
      for (const id of [before?.parentId, after?.parentId])
        if (id) defer('drain:' + id, (draft) => drain(id as AnyNodeId, draft))
  },
}
export const canopyReconciliation: BatchReconciler = {
  plan({ before, after, nodes, defer }) {
    for (const node of [before, after]) {
      if (node?.type !== 'lean-to-extension' || !node.hostRoofSegmentId) continue
      const id = nodes[node.hostRoofSegmentId]?.parentId ?? node.hostRoofId
      if (id) defer('drain:' + id, (draft) => drain(id as AnyNodeId, draft))
    }
  },
}
