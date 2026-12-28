import { sceneDependencies } from '../ingress/normalize-scene'
import { finishSteps, pauseDue } from '../ingress/steps'
import { resolveAllSteps } from '../intent/graph'
import { isNativeSlab } from '../schema/element-base-kinds'
import { isElementNode } from '../schema/element-classes'
import type { LevelNode } from '../schema/nodes/level'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { computeSceneBoundsXZ, type SceneBoundsXZ } from '../utils/scene-bounds'

/** Later packets contain new records and changed orders only. Rank is the original dictionary order. */
export type LoadBatch = {
  snapshot: SceneSnapshot
  rank: Record<string, number>
  final: boolean
  /** With the first of several packets: where the whole scene lies, to frame it once. */
  bounds?: SceneBoundsXZ
}
/**
 * A packet costs every reader of the scene a pass whatever it carries, so packets grow with what
 * is already there, up to the size one commit still handles without a visible stall.
 */
const FIRST_PACKET_NODES = 512
const LARGEST_PACKET_NODES = 2048
const packetNodes = (published: number) =>
  Math.min(LARGEST_PACKET_NODES, Math.max(FIRST_PACKET_NODES, published >> 2))
const spatialContainers = new Set(['site', 'building', 'level'])

function* dependencies(node: AnyNode): Generator<unknown> {
  yield node.parentId
  yield* sceneDependencies(node)
  const fields = node as Record<string, unknown>
  for (const key of [
    'wallId',
    'roofSegmentId',
    'dormerId',
    'deckSlabId',
    'supportSurfaceNodeId',
    'hostSlabId',
    'hostZoneId',
    'zoneId',
    'ownerId',
    'fromLevelId',
    'toLevelId',
    'hostRoofId',
    'hostRoofSegmentId',
  ])
    yield fields[key]
  for (const key of [
    'zoneIds',
    'boundaryWallIds',
    'boundarySeparatorIds',
    'openingIds',
    'members',
    'showOnLevels',
  ]) {
    const list = fields[key]
    if (Array.isArray(list)) yield* list
  }
  yield (fields.corner as { partnerId?: unknown })?.partnerId
  yield (fields.floor as { sourceSlabId?: unknown })?.sourceSlabId
  if (Array.isArray(fields.links)) for (const link of fields.links) yield link?.target
  if (Array.isArray(fields.holeMetadata))
    for (const entry of fields.holeMetadata) {
      yield entry?.openingId
      yield entry?.stairId
      yield entry?.elevatorId
    }
  // Hosts, their openings and assembly parts publish together. Spatial containers project order.
  if (!spatialContainers.has(node.type) && 'children' in node && Array.isArray(node.children))
    yield* node.children
}

export function* sceneLoadSteps(
  source: SceneSnapshot,
  activeLevel?: string,
  single = false,
  // biome-ignore lint/suspicious/noConfusingVoidType: Delegated ingress passes yield void between packets.
): Generator<void | LoadBatch> {
  const nodes = yield* resolveAllSteps(source.nodes)
  const snapshot = { ...source, nodes }
  const levels: LevelNode[] = []
  const order = new Map<string, number>()
  for (const id in nodes) {
    if (pauseDue()) yield
    const node = nodes[id as AnyNodeId]!
    order.set(id, order.size)
    if (node.type === 'level') levels.push(node)
  }
  const active =
    levels.find((node) => node.id === activeLevel) ??
    levels.find((node) => node.level === 0) ??
    levels[0]
  if (single || !active || levels.length === 1) {
    yield { snapshot, rank: {}, final: true }
    return
  }
  const levelById = new Map<string, typeof active>()
  const levelOf = new Map<string, string | null>()
  for (const level of levels) {
    if (pauseDue()) yield
    levelById.set(level.id, level)
    levelOf.set(level.id, level.id)
  }
  const pending = new Map<string, AnyNodeId[]>()
  const visible: AnyNodeId[] = []
  const above = levels
    .filter((l) => l.parentId === active.parentId && l.level > active.level)
    .sort((a, b) => a.level - b.level)[0]
  for (const id of order.keys()) {
    if (pauseDue()) yield
    const node = nodes[id as AnyNodeId]!
    let cur: AnyNode | undefined = node
    const path = new Set<string>()
    while (cur && !levelOf.has(cur.id) && !path.has(cur.id)) {
      if (pauseDue()) yield
      path.add(cur.id)
      const parent: string | null = isElementNode(cur)
        ? (cur.containedIn ?? cur.parentId)
        : cur.parentId
      cur = parent ? nodes[parent as AnyNodeId] : undefined
    }
    const level = cur ? (levelOf.get(cur.id) ?? null) : null
    for (const key of path) {
      if (pauseDue()) yield
      levelOf.set(key, level)
    }
    // A wall or element can cross this storey even when neither end belongs to it.
    const top = node.type === 'wall' || isElementNode(node) ? node.top : undefined
    const target = top && levelById.get(top.target)
    const base = level && levelById.get(level)
    const crossesActive =
      base &&
      base.parentId === active.parentId &&
      base.level < active.level &&
      target &&
      target.parentId === active.parentId &&
      target.level >= active.level
    if (
      !level ||
      level === active.id ||
      levelById.has(id) ||
      crossesActive ||
      top?.target === active.id ||
      ('showOnLevels' in node && node.showOnLevels?.includes(active.id)) ||
      (node.type === 'floor-opening' && level === above?.id)
    )
      visible.push(node.id)
    else {
      let ids = pending.get(level)
      if (!ids) {
        ids = []
        pending.set(level, ids)
      }
      ids.push(node.id)
    }
  }
  yield* loadPackets(snapshot, order, levels, visible, pending.values())
}

/**
 * Per level: its own floors and those of the storey above. For the first look only, so that most
 * is built once; what else a build reads is settled after the last packet by the compiler.
 */
function* storeyFloors(nodes: SceneSnapshot['nodes'], levels: readonly LevelNode[]) {
  const floors = new Map<string, AnyNodeId[]>()
  for (const id in nodes) {
    if (pauseDue()) yield
    const node = nodes[id as AnyNodeId]!
    if (isNativeSlab(node) && node.parentId) {
      const own = floors.get(node.parentId)
      if (own) own.push(node.id)
      else floors.set(node.parentId, [node.id])
    }
  }
  const result = new Map<string, AnyNodeId[]>()
  const upper = new Map<string | null, string>()
  for (const level of [...levels].sort((a, b) => b.level - a.level)) {
    const above = upper.get(level.parentId)
    result.set(level.id, [...(floors.get(level.id) ?? []), ...((above && floors.get(above)) || [])])
    upper.set(level.parentId, level.id)
  }
  return result
}

/**
 * The opening packet, then the rest as packets fill. A record always arrives with everything it
 * refers to and with the floors its storey is measured by, so the order of the seeds never changes
 * what is loaded.
 */
export function* loadPackets(
  snapshot: SceneSnapshot,
  order: ReadonlyMap<string, number>,
  levels: readonly LevelNode[],
  opening: Iterable<AnyNodeId>,
  rest: Iterable<Iterable<AnyNodeId>>,
  size = packetNodes,
  // biome-ignore lint/suspicious/noConfusingVoidType: Delegated ingress passes yield void between packets.
): Generator<void | LoadBatch> {
  const { nodes } = snapshot
  const floors = yield* storeyFloors(nodes, levels)
  const published = new Set<AnyNodeId>()
  let first = true
  const batch = new Set<AnyNodeId>()
  const include = function* (seed: AnyNodeId) {
    const stack = [seed]
    // For the record itself, not for what it refers to: floors refer to walls and rooms, and one
    // storey would pull in the whole building.
    const storey = nodes[seed]!.parentId
    if (storey && floors.has(storey)) {
      stack.push(...floors.get(storey)!)
      floors.delete(storey)
    }
    while (stack.length) {
      if (pauseDue()) yield
      const id = stack.pop()!
      if (published.has(id) || batch.has(id)) continue
      batch.add(id)
      for (const target of dependencies(nodes[id]!)) {
        if (pauseDue()) yield
        if (typeof target === 'string' && Object.hasOwn(nodes, target))
          stack.push(target as AnyNodeId)
      }
    }
  }
  function* flush() {
    if (!batch.size) return
    const changed = new Set<AnyNodeId>()
    for (const id of batch) {
      if (pauseDue()) yield
      const parent = nodes[id]!.parentId as AnyNodeId | null
      if (parent && published.has(parent)) changed.add(parent)
      changed.add(id)
      published.add(id)
    }

    const packet: SceneSnapshot = {
      ...snapshot,
      nodes: {},
      collections: {},
      materials: first ? snapshot.materials : {},
    }
    if (!first) delete packet.quarantine
    const rank: Record<string, number> = {}
    for (const id of changed) {
      if (pauseDue()) yield
      const node = nodes[id]!
      rank[id] = order.get(id)! - order.size
      if ('children' in node && Array.isArray(node.children)) {
        const children: AnyNodeId[] = []
        for (const child of node.children) {
          if (pauseDue()) yield
          if (published.has(child as AnyNodeId)) children.push(child as AnyNodeId)
        }
        packet.nodes[id] =
          children.length === node.children.length ? node : ({ ...node, children } as AnyNode)
      } else packet.nodes[id] = node
    }
    for (const collection of Object.values(snapshot.collections)) {
      const nodeIds: AnyNodeId[] = []
      let affected = first
      for (const id of collection.nodeIds) {
        if (pauseDue()) yield
        if (batch.has(id)) affected = true
        if (published.has(id)) nodeIds.push(id)
      }
      if (affected) packet.collections[collection.id] = { ...collection, nodeIds }
    }
    packet.rootNodeIds = snapshot.rootNodeIds.filter((id) => published.has(id))
    batch.clear()
    const final = published.size === order.size
    const bounds = first && !final ? computeSceneBoundsXZ(nodes) : null
    first = false
    yield { snapshot: packet, rank, final, ...(bounds ? { bounds } : {}) }
  }
  for (const id of opening) yield* include(id)
  // Each publication mounts its renderers. A large floor plus a modest remainder (typically a
  // roof) publishes once; large later floors keep the preview.
  if (
    batch.size >= 2000 &&
    batch.size >= order.size * 0.65 &&
    order.size - batch.size <= 2500 &&
    batch.size < order.size
  )
    for (const ids of rest) for (const id of ids) yield* include(id)
  yield* flush()
  for (const ids of rest) {
    for (const id of ids) {
      yield* include(id)
      if (batch.size >= size(published.size)) yield* flush()
    }
  }
  yield* flush()
}

/** Stop preparing as soon as one packet is closed. Backpressure comes from the publisher. */
export function* nextLoadBatch(
  work: ReturnType<typeof sceneLoadSteps>,
): Generator<void, LoadBatch | undefined> {
  for (;;) {
    const step = work.next()
    if (step.done) return
    if (step.value) return step.value
    yield
  }
}

/** Public synchronous snapshots for callers inspecting stages. The loader consumes deltas directly. */
export function sceneLoadStages(snapshot: SceneSnapshot, activeLevel?: string): SceneSnapshot[] {
  let current: SceneSnapshot = snapshot
  const stages: SceneSnapshot[] = []
  const work = sceneLoadSteps(snapshot, activeLevel)
  for (;;) {
    const batch = finishSteps(nextLoadBatch(work))
    if (!batch) return stages
    const stage = batch.snapshot
    current = !stages.length
      ? stage
      : {
          ...current,
          rootNodeIds: stage.rootNodeIds,
          nodes: { ...current.nodes, ...stage.nodes },
          collections: { ...current.collections, ...stage.collections },
        }
    stages.push(current)
  }
}
