import { sceneDependencies } from '../ingress/normalize-scene'
import { finishSteps } from '../ingress/steps'
import { resolveAllSteps } from '../intent/graph'
import { isNativeSlab } from '../schema/element-base-kinds'
import { isElementNode } from '../schema/element-classes'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'

/** Later packets contain new records and changed orders only. Rank is the original dictionary order. */
export type LoadBatch = { snapshot: SceneSnapshot; rank: Record<string, number>; final: boolean }
const BATCH_NODES = 512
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
  const levels: Extract<AnyNode, { type: 'level' }>[] = []
  const order = new Map<string, number>()
  for (const id in nodes) {
    yield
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
    yield
    levelById.set(level.id, level)
    levelOf.set(level.id, level.id)
  }
  const pending = new Map<string, AnyNodeId[]>()
  const visible: AnyNodeId[] = []
  const above = levels
    .filter((l) => l.parentId === active.parentId && l.level > active.level)
    .sort((a, b) => a.level - b.level)[0]
  for (const id of order.keys()) {
    yield
    const node = nodes[id as AnyNodeId]!
    let cur: AnyNode | undefined = node
    const path = new Set<string>()
    while (cur && !levelOf.has(cur.id) && !path.has(cur.id)) {
      yield
      path.add(cur.id)
      const parent: string | null = isElementNode(cur)
        ? (cur.containedIn ?? cur.parentId)
        : cur.parentId
      cur = parent ? nodes[parent as AnyNodeId] : undefined
    }
    const level = cur ? (levelOf.get(cur.id) ?? null) : null
    for (const key of path) {
      yield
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
      (isNativeSlab(node) && level === above?.id) ||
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
  const published = new Set<AnyNodeId>()
  let first = true
  const batch = new Set<AnyNodeId>()
  const include = function* (seed: AnyNodeId) {
    const stack = [seed]
    while (stack.length) {
      yield
      const id = stack.pop()!
      if (published.has(id) || batch.has(id)) continue
      batch.add(id)
      for (const target of dependencies(nodes[id]!)) {
        yield
        if (typeof target === 'string' && Object.hasOwn(nodes, target))
          stack.push(target as AnyNodeId)
      }
    }
  }
  function* flush() {
    if (!batch.size) return
    const changed = new Set<AnyNodeId>()
    for (const id of batch) {
      yield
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
      yield
      const node = nodes[id]!
      rank[id] = order.get(id)! - order.size
      if ('children' in node && Array.isArray(node.children)) {
        const children: AnyNodeId[] = []
        for (const child of node.children) {
          yield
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
        yield
        if (batch.has(id)) affected = true
        if (published.has(id)) nodeIds.push(id)
      }
      if (affected) packet.collections[collection.id] = { ...collection, nodeIds }
    }
    packet.rootNodeIds = snapshot.rootNodeIds.filter((id) => published.has(id))
    batch.clear()
    first = false
    yield { snapshot: packet, rank, final: published.size === order.size }
  }
  for (const id of visible) yield* include(id)
  // Each publication mounts its renderers. A large floor plus a modest remainder (typically a
  // roof) publishes once; large later floors keep the preview.
  if (
    batch.size >= 2000 &&
    batch.size >= order.size * 0.65 &&
    order.size - batch.size <= 2500 &&
    batch.size < order.size
  )
    for (const ids of pending.values()) for (const id of ids) yield* include(id)
  yield* flush()
  for (const ids of pending.values()) {
    for (const id of ids) {
      yield* include(id)
      if (batch.size >= BATCH_NODES) yield* flush()
    }
    yield* flush()
  }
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
