import type { IntentGet } from '../intent/derived'
import type { NodePatch } from '../intent/resolver'
import { spatialOwner } from '../registry/element-host'
import { indexedNodeRecord } from '../runtime/node-queries'
import { hasNativeTrait, isNativeConstruction } from '../schema/element-base-kinds'
import type { ElevatorNode } from '../schema/nodes/elevator'
import type { StairNode } from '../schema/nodes/stair'
import type { AnyNode } from '../schema/types'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import {
  defaultElevatorStop,
  resolveElevatorBuildingLevels,
  resolveElevatorLevels,
  resolveElevatorServiceLevels,
} from './elevator/elevator-service'
import { stairBaseElevation } from './stair/stair-base-elevation'
import { resolveStairTotalRise, syncStairRises } from './stair/stair-rise-query'

type Member = StairNode | ElevatorNode
type Nodes = Record<string, AnyNode>
export function ownsVerticalExtent(node: unknown): node is Member {
  return isNativeConstruction(node) && hasNativeTrait(node as AnyNode, 'verticalTravel')
}

export function circulationTargets(node: AnyNode): string[] {
  if (!ownsVerticalExtent(node)) return []
  return [
    node.fromLevelId,
    node.toLevelId,
    ...(hasNativeTrait(node, 'assembly')
      ? [node.deckSlabId, node.supportSlabId, node.destinationSurfaceId]
      : [
          node.defaultLevelId,
          ...(node.servedLevelIds ?? []),
          ...(node.disabledLevelIds ?? []),
          ...(node.serviceOnlyLevelIds ?? []),
        ]),
  ].filter((id): id is string => !!id && id !== 'ground')
}

function level(id: string | null | undefined, get: IntentGet) {
  const target = id ? get(id) : undefined
  return spatialOwner(target, 'storey')
}

function stairTargets(node: StairNode, get: IntentGet) {
  const source = level(node.fromLevelId ?? node.parentId, get)
  const arrival = level(node.toLevelId, get)
  const support = get(node.supportSlabId ?? '')
  const deck = get(node.deckSlabId ?? '')
  const base =
    hasNativeTrait(support, 'polygon') && support.parentId === node.parentId
      ? support.id
      : node.fromLevelId === node.parentId
        ? source?.id
        : undefined
  const top =
    node.totalRise !== undefined
      ? undefined
      : hasNativeTrait(deck, 'polygon') && deck.parentId === node.parentId
        ? deck.id
        : arrival && source && arrival.parentId === source.parentId && arrival.level > source.level
          ? arrival.id
          : undefined
  return { base, top }
}

function liftTargets(node: ElevatorNode, nodes: Nodes) {
  const stops = resolveElevatorServiceLevels(node, nodes)
  return {
    base: node.shaftBaseY == null ? stops[0]?.id : undefined,
    top: node.shaftTopY == null ? stops.at(-1)?.id : undefined,
  }
}

function policy(node: ElevatorNode, nodes: Nodes) {
  const stops = resolveElevatorServiceLevels(node, nodes)
  const served = new Set<string>(stops.map((stop) => stop.id))
  const inside = (ids: string[] = []) => [...new Set(ids.filter((id) => served.has(id)))]
  const disabledLevelIds = inside(node.disabledLevelIds)
  const serviceOnlyLevelIds = inside(node.serviceOnlyLevelIds).filter(
    (id) => !disabledLevelIds.includes(id),
  )
  const defaultLevelId =
    node.defaultLevelId == null ? null : (defaultElevatorStop(node, stops)?.id ?? null)
  return {
    disabledLevelIds,
    serviceOnlyLevelIds,
    defaultLevelId,
    ...(node.servedLevelIds && { servedLevelIds: inside(node.servedLevelIds) }),
  }
}

/** A binding edit and the existing arrival/stop controls address the same
 * relationship. Conflicting edits to both representations are rejected. */
function readBindingEdit(node: Member, old: Member | undefined, get: IntentGet) {
  const assign = (key: string, value: unknown) => {
    const fields = node as Record<string, unknown>
    if (areSemanticValuesEqual(fields[key], value)) return
    const previous = (old as Record<string, unknown> | undefined)?.[key]
    if (old ? !areSemanticValuesEqual(previous, fields[key]) : fields[key] != null)
      throw new Error('Contradictory vertical targets')
    fields[key] = value
  }
  for (const key of ['base', 'top'] as const) {
    const binding = node[key]
    if (!binding || binding.target === old?.[key]?.target) continue
    const projected = hasNativeTrait(node, 'assembly')
      ? stairTargets(node, get)
      : liftTargets(node, memberGraph(get))
    if (binding.target === projected[key]) continue
    const target = get(binding.target)
    if (!target) throw new Error('Missing vertical target')
    if (hasNativeTrait(node, 'assembly')) {
      if (hasNativeTrait(target, 'polygon')) {
        assign(key === 'base' ? 'supportSlabId' : 'deckSlabId', target.id)
        if (key === 'base') assign('supportedBy', { nodeId: target.id })
      } else if (spatialOwner(target, 'storey')) {
        assign(key === 'base' ? 'fromLevelId' : 'toLevelId', target.id)
        assign(key === 'base' ? 'supportSlabId' : 'deckSlabId', undefined)
        if (key === 'base') assign('supportedBy', undefined)
      } else throw new Error('Invalid stair target')
      if (key === 'top') assign('totalRise', undefined)
    } else {
      if (!spatialOwner(target, 'storey')) throw new Error('Invalid shaft target')
      assign(key === 'base' ? 'fromLevelId' : 'toLevelId', target.id)
      assign(key === 'base' ? 'shaftBaseY' : 'shaftTopY', undefined)
    }
  }
  if (hasNativeTrait(node, 'assembly') && node.base) {
    const previous = old && hasNativeTrait(old, 'assembly') ? old : undefined
    if (
      previous &&
      node.base.offset !== previous.base?.offset &&
      node.position[1] === previous.position[1]
    )
      node.position = [node.position[0], node.base.offset, node.position[2]]
    else if (node.base.offset !== node.position[1])
      node.base = { ...node.base, offset: node.position[1] }
  }
}

function project(node: Member, nodes: Nodes, old?: Member) {
  const fields: Partial<Member> = {}
  const get = (id: string) => nodes[id]
  const targets = hasNativeTrait(node, 'assembly')
    ? stairTargets(node, get)
    : liftTargets(node, nodes)
  for (const key of ['base', 'top'] as const) {
    const target = node.surfaceBinding ? undefined : targets[key]
    const current = node[key]
    const feature =
      target && hasNativeTrait(get(target), 'polygon')
        ? 'surface'
        : key === 'top' && !hasNativeTrait(node, 'assembly')
          ? 'top'
          : 'elevation'
    if (current?.target === target) {
      if (current && !current.feature) fields[key] = { ...current, feature }
      else if (current && current.feature !== feature) throw new Error(`Invalid ${key} feature`)
      continue
    }
    if (current && (!old || !areSemanticValuesEqual(current, old[key])))
      throw new Error(`Contradictory ${key} binding`)
    fields[key] = target
      ? {
          target,
          feature,
          offset: key === 'base' && hasNativeTrait(node, 'assembly') ? node.position[1] : 0,
        }
      : undefined
  }
  return fields
}

/** Ingress and writers share the same projection. Detached fragments have no storey context. */
export function upgradeCirculation(node: AnyNode, nodes: Nodes) {
  if (!ownsVerticalExtent(node) || !node.parentId || !nodes[node.parentId]) return
  if (!hasNativeTrait(node, 'assembly')) {
    const levels = resolveElevatorBuildingLevels(node, nodes)
    const present = new Set<string>(levels.map((level) => level.id))
    const stops = resolveElevatorServiceLevels(node, nodes)
    if (node.fromLevelId && !present.has(node.fromLevelId)) node.fromLevelId = stops[0]?.id ?? null
    if (node.toLevelId && !present.has(node.toLevelId)) node.toLevelId = stops.at(-1)?.id ?? null
    Object.assign(node, policy(node, nodes))
  } else {
    // Old templates can name a storey or deck outside the saved graph. Keep
    // that source information without installing a dangling live relation.
    const historical: Record<string, string> = {}
    const container = nodes[node.parentId]
    for (const key of ['fromLevelId', 'toLevelId'] as const) {
      const id = node[key]
      if (!id) continue
      const target = nodes[id]
      if (target && spatialOwner(target, 'storey') && target.parentId === container?.parentId)
        continue
      historical[key] = id
      node[key] = null
    }
    for (const key of ['deckSlabId', 'supportSlabId'] as const) {
      const id = node[key]
      if (!id || id === 'ground') continue
      const target = nodes[id]
      if (hasNativeTrait(target, 'polygon') && target.parentId === node.parentId) continue
      historical[key] = id
      delete node[key]
      if (key === 'supportSlabId') delete node.supportedBy
    }
    if (Object.keys(historical).length)
      node.metadata = { ...node.metadata, legacyStairTargets: historical }
  }
  Object.assign(node, project(node, nodes))
}

function memberGraph(get: IntentGet) {
  // The service range is ordered by the owning building's child list.
  return indexedNodeRecord(
    get,
    () => [],
    () => [],
  )
}

/** Re-aim an owned copy in the same pass that remaps its bindings and parts. */
export function retargetCirculationCopy(node: Member, get: IntentGet) {
  if (!node.parentId) return
  const nodes = memberGraph(get)
  const parent = get(node.parentId)
  if (hasNativeTrait(node, 'assembly')) {
    const storey = spatialOwner(parent, 'storey')
    if (parent && !storey) return
    const building = parent?.parentId ? spatialOwner(get(parent.parentId), 'building') : undefined
    const lostDeck = node.deckSlabId && get(node.deckSlabId)?.parentId !== node.parentId
    const lostSurface =
      node.destinationSurfaceId && get(node.destinationSurfaceId)?.parentId !== node.parentId
    if (lostDeck || lostSurface) {
      if (node.totalRise == null && node.top?.value != null)
        node.totalRise = node.top.value - (node.base?.value ?? node.position[1])
      node.toLevelId = null
      delete node.top
    }
    // A local stair with no named limits follows its enclosing storey implicitly.
    // Copying it must not invent an authored binding (including on replay).
    if (
      (node.fromLevelId && node.fromLevelId !== node.parentId) ||
      (node.toLevelId &&
        (!level(node.toLevelId, get) || level(node.toLevelId, get)?.parentId !== parent?.parentId))
    ) {
      if (node.fromLevelId) node.fromLevelId = node.parentId
      const siblings = building?.children.map((id) => level(id, get)) ?? []
      node.toLevelId =
        lostDeck || lostSurface || node.totalRise != null
          ? null
          : (siblings
              .filter((l) => l && storey && l.level > storey.level)
              .sort((a, b) => a!.level - b!.level)[0]?.id ?? null)
    }
    if (node.deckSlabId && get(node.deckSlabId)?.parentId !== node.parentId) delete node.deckSlabId
    if (lostSurface) delete node.destinationSurfaceId
    if (
      node.supportSlabId &&
      node.supportSlabId !== 'ground' &&
      get(node.supportSlabId)?.parentId !== node.parentId
    ) {
      delete node.supportSlabId
      delete node.supportedBy
    }
  } else {
    if (!parent || !spatialOwner(parent, 'building')) return
    const levels = resolveElevatorBuildingLevels(node, nodes)
    const ids = [
      ...new Set(
        [node.fromLevelId, ...(node.servedLevelIds ?? []), ...circulationTargets(node)].filter(
          (id): id is string => !!id && id !== node.toLevelId,
        ),
      ),
    ]
    if (node.toLevelId) ids.push(node.toLevelId)
    const map = (id: string) => {
      const source = level(id, get)
      if (source?.parentId === parent.id) return id
      return (levels.find((l) => l.level === source?.level) ?? levels[ids.indexOf(id)])?.id
    }
    const mapped = (ids: string[]) => ids.flatMap((id) => map(id) ?? [])
    if (node.fromLevelId) node.fromLevelId = map(node.fromLevelId) ?? null
    if (node.toLevelId) node.toLevelId = map(node.toLevelId) ?? null
    if (node.defaultLevelId) node.defaultLevelId = map(node.defaultLevelId) ?? null
    if (node.servedLevelIds) node.servedLevelIds = mapped(node.servedLevelIds)
    node.disabledLevelIds = mapped(node.disabledLevelIds)
    node.serviceOnlyLevelIds = mapped(node.serviceOnlyLevelIds)
    Object.assign(node, policy(node, nodes))
  }
  const previous = { ...node }
  Object.assign(node, project(node, nodes, previous))
  for (const key of ['base', 'top'] as const) {
    const binding = node[key]
    if (binding && previous[key]) binding.offset = previous[key].offset
  }
}

export function validateCirculation(node: AnyNode, get: IntentGet, stored = false) {
  if (
    hasNativeTrait(node, 'flight') &&
    node.parentId &&
    !(
      hasNativeTrait(get(node.parentId), 'verticalTravel') &&
      hasNativeTrait(get(node.parentId), 'assembly')
    )
  )
    throw new Error('Invalid flight assembly')
  if (!ownsVerticalExtent(node) || !node.parentId) return
  const parent = get(node.parentId)
  if (hasNativeTrait(node, 'assembly')) {
    const targets = stairTargets(node, get)
    for (const key of ['base', 'top'] as const)
      if (node[key] && node[key]?.target !== targets[key]) throw new Error(`Invalid stair ${key}`)
    for (const id of [node.fromLevelId, node.toLevelId])
      if (id && (level(id, get)?.parentId !== parent?.parentId || !level(id, get)))
        throw new Error('Invalid stair storey')
    for (const id of [node.deckSlabId, node.supportSlabId])
      if (
        id &&
        id !== 'ground' &&
        (!hasNativeTrait(get(id), 'polygon') || get(id)?.parentId !== node.parentId)
      )
        throw new Error('Invalid stair slab')
  } else {
    // A saved crop can have lost both the building's child order and the
    // storey's parent link. Preserve the old local lift until it has an owner.
    if (stored && parent && !parent.parentId && spatialOwner(parent, 'storey')) return
    if (!spatialOwner(parent, 'building')) throw new Error('A lift belongs to a building')
    const nodes = memberGraph(get)
    const expected = policy(node, nodes)
    for (const key of Object.keys(expected) as (keyof typeof expected)[])
      if (!areSemanticValuesEqual(node[key], expected[key])) throw new Error(`Invalid lift ${key}`)
    const targets = liftTargets(node, nodes)
    for (const key of ['base', 'top'] as const)
      if (node[key] && node[key]?.target !== targets[key]) throw new Error(`Invalid lift ${key}`)
    for (const id of [node.fromLevelId, node.toLevelId])
      if (id && level(id, get)?.parentId !== node.parentId) throw new Error('Invalid lift storey')
  }
}

export function settleCirculation(
  node: AnyNode,
  old: AnyNode | undefined,
  nodes: Nodes,
  previous: Nodes,
  lost: ReadonlySet<string>,
): NodePatch | undefined {
  if (!ownsVerticalExtent(node) || !node.parentId) return
  const prior = ownsVerticalExtent(old) ? old : undefined
  const next = { ...node }
  readBindingEdit(next, prior, (id) => nodes[id])
  const missing = (id?: string | null) => !!id && lost.has(id)
  const detached = (key: 'base' | 'top') =>
    prior?.[key] && (!node[key] || missing(node[key]?.target))
  if (hasNativeTrait(next, 'assembly')) {
    if (missing(next.fromLevelId)) next.fromLevelId = null
    if (missing(next.toLevelId)) next.toLevelId = null
    if (missing(next.destinationSurfaceId)) delete next.destinationSurfaceId
    // A surface landing names the storey it belongs to, even when it is
    // on the departure storey. Its fitted rise remains independent.
    if (next.destinationSurfaceId && !next.toLevelId) {
      const destination = nodes[next.destinationSurfaceId]
      const storey = level(destination?.parentId, (id) => nodes[id])
      if (storey && storey.parentId === nodes[next.parentId!]?.parentId) next.toLevelId = storey.id
    }
    if (missing(next.deckSlabId)) delete next.deckSlabId
    if (missing(next.supportSlabId)) {
      delete next.supportSlabId
      delete next.supportedBy
    }
    if (prior && hasNativeTrait(prior, 'assembly')) {
      if (
        detached('top') &&
        (next.fromLevelId === prior.fromLevelId || missing(prior.top?.target)) &&
        next.totalRise === undefined &&
        (!next.deckSlabId || next.deckSlabId === prior.deckSlabId) &&
        (!next.toLevelId || next.toLevelId === prior.toLevelId)
      ) {
        next.totalRise = resolveStairTotalRise(prior, previous)
        if (!next.top && prior.top?.target === next.deckSlabId) delete next.deckSlabId
      }
      // A replay includes the projection disappearing as well as the new
      // departure. Only a standalone detach freezes the former binding.
      if (
        detached('base') &&
        (next.fromLevelId === prior.fromLevelId || missing(prior.base?.target))
      ) {
        const base = prior.base?.value ?? stairBaseElevation(prior, previous, prior.parentId)
        if (!next.base) {
          delete next.supportSlabId
          delete next.supportedBy
        }
        const offset = base - stairBaseElevation(next, nodes, next.parentId)
        next.position = [next.position[0], next.position[1] + offset, next.position[2]]
        if (!next.base) next.fromLevelId = null
      }
    }
  } else {
    if (prior && !hasNativeTrait(prior, 'assembly')) {
      if (!areSemanticValuesEqual(next.servedLevelIds, prior.servedLevelIds)) {
        if (next.shaftBaseY === prior.shaftBaseY) delete next.shaftBaseY
        if (next.shaftTopY === prior.shaftTopY) delete next.shaftTopY
      }
      const stops = resolveElevatorServiceLevels(prior, previous).filter(
        (stop) => !missing(stop.id),
      )
      if (missing(next.fromLevelId)) next.fromLevelId = stops[0]?.id ?? null
      if (missing(next.toLevelId)) next.toLevelId = stops.at(-1)?.id ?? null
      if (detached('base'))
        next.shaftBaseY = prior.base?.value ?? resolveElevatorLevels(prior, previous).shaftBaseY
      else if (next.fromLevelId !== prior.fromLevelId) delete next.shaftBaseY
      if (detached('top'))
        next.shaftTopY = prior.top?.value ?? resolveElevatorLevels(prior, previous).shaftTopY
      else if (next.toLevelId !== prior.toLevelId) delete next.shaftTopY
    }
    // A range change may narrow the policy. Never normalize an explicitly
    // authored duplicate or foreign stop into an apparently successful no-op.
    for (const ids of [
      next.servedLevelIds,
      next.disabledLevelIds,
      next.serviceOnlyLevelIds,
      next.defaultLevelId ? [next.defaultLevelId] : [],
    ]) {
      if (!ids) continue
      if (
        new Set(ids).size !== ids.length ||
        ids.some((id) => !missing(id) && level(id, (key) => nodes[key])?.parentId !== next.parentId)
      )
        throw new Error('Invalid lift stop')
    }
    Object.assign(next, policy(next, nodes))
  }
  Object.assign(next, project(next, nodes, prior))
  const data: Record<string, unknown> = {}
  const removeFields = []
  for (const key of new Set([...Object.keys(next), ...Object.keys(node)])) {
    const value = (next as Record<string, unknown>)[key]
    if (areSemanticValuesEqual(value, (node as Record<string, unknown>)[key])) continue
    if (value === undefined) removeFields.push(key)
    else data[key] = value
  }
  return Object.keys(data).length || removeFields.length
    ? { id: node.id, data, removeFields }
    : undefined
}

/** The stored Y is the placement offset. The binding cache records the actual limits. */
export function circulationExtent(node: Member, nodes: Nodes, baseFor = stairBaseElevation) {
  if (hasNativeTrait(node, 'assembly')) {
    const base = baseFor(node, nodes, node.parentId)
    return { base, top: base + resolveStairTotalRise(node, nodes, () => base) }
  }
  const { shaftBaseY, shaftTopY } = resolveElevatorLevels(node, nodes)
  return { base: shaftBaseY, top: shaftTopY }
}

/** A building-owned shaft already resolves in the building frame. A flight's
 * base and arrival are local to the stair's support storey. */
export function circulationMembership(node: Member, nodes: Nodes) {
  const extent = circulationExtent(node, nodes)
  if (hasNativeTrait(node, 'assembly'))
    return { ...extent, level: node.parentId, origin: undefined }
  return {
    ...extent,
    level: resolveElevatorServiceLevels(node, nodes)[0]?.id,
    origin: node.position[1],
  }
}

export function circulationFlights(node: AnyNode, nodes: Nodes, baseFor = stairBaseElevation) {
  return ownsVerticalExtent(node) && hasNativeTrait(node, 'assembly')
    ? syncStairRises(nodes, baseFor, false, [node])
    : []
}
