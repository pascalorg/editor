import { validateStoredEdit } from '../ingress/stored-node'
import { settleIntentGraph } from '../intent/graph'
import { cutOpening, refuseCutOpening } from '../intent/roof-top'
import { cornerPair } from '../lib/corner-pair'
import { getDoorOpeningSize } from '../lib/door-opening'
import { openingHostFacing } from '../lib/opening-casing'
import { intersection } from '../lib/polygon-boolean'
import { pointInPolygon } from '../lib/polygon-relations'
import { distanceToSegment } from '../lib/room-topology-index'
import { editRules } from '../registry/edit-rules'
import { validateElementGraphChanges } from '../registry/validate-relations'
import { changedNodeKeys, editRecord } from '../runtime/record-edits'
import type { CutShape } from '../schema/cut'
import { ELEMENT_ACTIVATIONS, elementBaseKind, hasNativeTrait } from '../schema/element-base-kinds'
import { elementRole, isElementType } from '../schema/element-classes'
import type { WallNode } from '../schema/nodes/wall'
import type { WindowNode } from '../schema/nodes/window'
import type { PortLink } from '../schema/port-link'
import type { AnyNode } from '../schema/types'
import {
  pruneChangedPortLinks,
  removeDeletedPortLinks,
  validatePortLinkChanges,
} from '../services/port-links'
import { settleRoofRelations } from '../systems/roof/relationships'
import { settleStructuralRelations } from '../systems/structural-relations'
import { getWallCurveLength } from '../systems/wall/wall-curve'
import { followWallEdits, followWallReplacements } from '../systems/wall/wall-follow'
import { planWallJoinEdit } from '../systems/wall/wall-join-edit'
import { readWallJoins, type WallPort, wallJunction } from '../systems/wall/wall-joins'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { nativeBuildUpEdit, settleBuildUps } from './type-build-up'
import { nodeFields } from './values'

type Nodes = Record<string, unknown>
type Placement = { node: { id: string; parentId?: string | null }; position: number }
type RecordNode = { id: string; parentId?: string | null; children?: string[] }
type LinkedWall = WallNode & { links: PortLink[] }
export function isLinkedWall(node: unknown): node is LinkedWall {
  const value = node as Partial<LinkedWall> | undefined
  return (
    !!value &&
    !!elementBaseKind(value.type, ELEMENT_ACTIVATIONS)?.traits.includes('joins') &&
    Array.isArray(value.start) &&
    Array.isArray(value.end) &&
    Array.isArray(value.links)
  )
}

export function orderedLinkedWalls(get: (id: string) => unknown, level: unknown) {
  const ids = (level as RecordNode | undefined)?.children ?? []
  return ids.map(get).filter(isLinkedWall)
}

export function wallJoinsFor(walls: readonly LinkedWall[]) {
  return readWallJoins(walls, new Map(walls.map((wall) => [wall.id, wall.links])))
}

// Geometry-only edits preserve a previously validated clique. One end row
// contains its complete membership. A through row can reference several taps.
function checkMovedEnds(moved: LinkedWall[], get: (id: string) => unknown) {
  const visited = new Set<string>()
  const check = (wall: LinkedWall, end: 'start' | 'end') => {
    if (visited.has(wall.id + '/' + end)) return
    const peers = wall.links.filter((l) => l.port === end)
    if (!peers.length) return
    // An already validated end clique that still meets exactly needs
    // neither tolerance bounds nor the level's child order.
    if (
      peers.every((link) => {
        if (link.targetPort !== 'start' && link.targetPort !== 'end') return false
        const peer = get(link.target)
        if (!isLinkedWall(peer)) throw Error('Invalid wall link')
        const p = peer[link.targetPort]
        return p[0] === wall[end][0] && p[1] === wall[end][1]
      })
    ) {
      for (const link of peers) visited.add(link.target + '/' + link.targetPort)
      return
    }
    // Coincident ends agree on the meeting point regardless of child order.
    // Only non-exact legacy taps need an ordinal lookup.
    const ordered =
      peers.some((l) => l.targetPort === 'through') &&
      peers.some((link) => {
        if (link.targetPort === 'through') return false
        const other = get(link.target)
        return (
          isLinkedWall(other) &&
          !areSemanticValuesEqual(other[link.targetPort as 'start' | 'end'], wall[end])
        )
      })
    const children = ordered
      ? (get(wall.parentId ?? '') as RecordNode | undefined)?.children
      : undefined
    const members: WallPort[] = []
    function add(node: LinkedWall, port: WallPort['port']) {
      // Order only affects the meeting point of a tolerance cluster.
      const order =
        port === 'through'
          ? Infinity
          : 2 * (children?.indexOf(node.id) ?? 0) + (port === 'end' ? 1 : 0)
      if (port !== 'through') visited.add(node.id + '/' + port)
      members.push({ wall: node, port, order })
    }
    add(wall, end)
    for (const link of peers) {
      const target = get(link.target)
      if (!isLinkedWall(target)) throw Error('Invalid wall link')
      add(target, link.targetPort as WallPort['port'])
    }
    wallJunction(members)
  }
  for (const wall of moved) {
    check(wall, 'start')
    check(wall, 'end')
    for (const link of wall.links)
      if (link.port === 'through' && (link.targetPort === 'start' || link.targetPort === 'end')) {
        const other = get(link.target)
        if (!isLinkedWall(other)) throw Error('Invalid wall link')
        check(other, link.targetPort)
      }
  }
}

/** Reconstruct only lost incidences. A geometry edit cannot silently release a tap. */
export function settleWallIncidences(
  before: (id: string) => unknown,
  after: (id: string) => unknown,
  changed: Iterable<string>,
  write: (id: string, links: PortLink[]) => void,
) {
  const levels = new Set<string>()
  const moved: LinkedWall[] = []
  const limit = 64 * 1024
  const checked = new Set<string>()
  const preflight = (wall: LinkedWall, get: (id: string) => unknown) => {
    // Each tap is independent even when one long wall participates in many.
    for (const end of ['start', 'end'] as const) {
      const peers = wall.links.filter((link) => link.port === end)
      if (peers.length < 16) continue
      const old = before(wall.id)
      if (
        isLinkedWall(old) &&
        peers.every((link) =>
          old.links.some(
            (other) =>
              other.port === end &&
              other.target === link.target &&
              other.targetPort === link.targetPort,
          ),
        )
      )
        continue
      const group = [wall.id, ...new Set(peers.map((link) => link.target))]
      const key = (get === before ? 'old' : 'next') + JSON.stringify(group.slice().sort())
      if (checked.has(key)) continue
      checked.add(key)
      const rows = group.map((id) => (get(id) as LinkedWall | undefined)?.links)
      if (new TextEncoder().encode(JSON.stringify(rows)).length > limit)
        throw RangeError('Wall junction exceeds the 64 KiB atomic edit limit.')
    }
  }
  for (const id of changed) {
    const was = before(id),
      next = after(id)
    if (isLinkedWall(was) || isLinkedWall(next)) {
      const prior = isLinkedWall(was) ? was : undefined,
        current = isLinkedWall(next) ? next : undefined
      const sameLinks = areSemanticValuesEqual(prior?.links, current?.links)
      if (!sameLinks) {
        if (current && current.links.length >= 16) preflight(current, after)
      } else if (prior && current && prior.parentId === current.parentId) {
        if (
          current.links.length &&
          (!areSemanticValuesEqual(prior.start, current.start) ||
            !areSemanticValuesEqual(prior.end, current.end) ||
            prior.curveOffset !== current.curveOffset)
        )
          moved.push(current)
        continue
      }
    }
    for (const node of [before(id), after(id)]) {
      if (isLinkedWall(node) && node.parentId) levels.add(node.parentId)
      else if (
        Array.isArray((node as RecordNode | undefined)?.children) &&
        (before(id) as RecordNode | undefined)?.children !==
          (after(id) as RecordNode | undefined)?.children
      )
        levels.add(id)
    }
  }
  checkMovedEnds(
    moved.filter((w) => !levels.has(w.parentId ?? '')),
    after,
  )
  for (const id of levels) {
    const old = orderedLinkedWalls(before, before(id))
    const walls = orderedLinkedWalls(after, after(id))
    const surviving = new Set(walls.map((w) => w.id))
    const retained = old.filter((w) => surviving.has(w.id))
    const order = new Set(retained.map((w) => w.id))
    if (
      old.length !== retained.length ||
      walls.filter((w) => order.has(w.id)).some((w, i) => w.id !== retained[i]?.id)
    ) {
      const original = wallJoinsFor(old)
      // Recheck the first surviving end in destination order, using the original
      // geometry. A simultaneous split/merge authors its own new halves.
      const byId = new Map(old.map((w) => [w.id as string, w]))
      const restricted = walls.flatMap((w) => byId.get(w.id) ?? [])
      const { forward } = planWallJoinEdit(original, restricted)
      for (const [key, links] of forward.links) {
        const wall = after(key)
        if (isLinkedWall(wall) && areSemanticValuesEqual(wall.links, byId.get(key)?.links))
          write(key, [...links])
      }
    }
    wallJoinsFor(orderedLinkedWalls(after, after(id)))
  }
}

type OpeningRecord = {
  id: string
  typeId?: string
  parentId?: string
  wallId?: string
  hostedBy?: { hostId: string }
  partOf?: { assemblyId: string }
  params?: Record<string, unknown>
  position?: number[]
  rotation?: [number, number, number]
  width?: number
  height?: number
  parts?: { typeId?: string; localPosition?: number[] }[]
  aperture?: CutShape
}

type CutBounds = { left: number; right: number; bottom: number; top: number; shapes: CutShape[] }

function cutsIntersect(a: CutShape, b: CutShape): boolean {
  if (a.kind === 'polygon') {
    if (b.kind === 'circle') return cutsIntersect(b, a)
    return intersection(a.ring, b.ring).length > 0
  }
  if (b.kind === 'circle')
    return (
      Math.hypot(a.center[0] - b.center[0], a.center[1] - b.center[1]) < a.radius + b.radius - 1e-8
    )
  return (
    pointInPolygon(a.center, b.ring) ||
    b.ring.some(
      (point, i) =>
        distanceToSegment(a.center, point, b.ring[(i + 1) % b.ring.length]!) < a.radius - 1e-8,
    )
  )
}

function openingBounds(
  opening: OpeningRecord,
  get: (id: string) => unknown,
  check?: (u: number) => void,
) {
  const stack = new Set<string>()
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity
  const shapes: CutShape[] = []
  let cutsWall = hasNativeTrait(opening as AnyNode, 'wallCut')
  const include = (u: number, v: number) => {
    left = Math.min(left, u)
    right = Math.max(right, u)
    bottom = Math.min(bottom, v)
    top = Math.max(top, v)
  }
  const visit = (node: OpeningRecord, x: number, y: number) => {
    if (stack.has(node.id)) throw Error('Opening type cycle')
    stack.add(node.id)
    const type = node.typeId ? (get(node.typeId) as OpeningRecord | undefined) : undefined
    const width = node.params?.width ?? type?.params?.width ?? node.width
    const height = node.params?.height ?? type?.params?.height ?? node.height
    const cut = node.aperture ?? type?.aperture
    if (typeof width === 'number') {
      const h = typeof height === 'number' ? height : 0
      const size = getDoorOpeningSize({ ...node, width, height: h })
      const centerX = x - size.leafOffsetX * openingHostFacing(node)
      const u = centerX - size.width / 2,
        v = y - h / 2
      include(u, v)
      include(u + size.width, v + size.height)
      if (!cut && size.height > 0)
        shapes.push({
          kind: 'polygon',
          ring: [
            [u, v],
            [u + size.width, v],
            [u + size.width, v + size.height],
            [u, v + size.height],
          ],
        })
    }
    if (cut) cutsWall = true
    if (cut?.kind === 'circle') {
      shapes.push({ ...cut, center: [x + cut.center[0], y + cut.center[1]] })
      include(x + cut.center[0]! - cut.radius, y + cut.center[1]! - cut.radius)
      include(x + cut.center[0]! + cut.radius, y + cut.center[1]! + cut.radius)
    } else if (cut) {
      const ring = cut.ring.map(([u, v]): [number, number] => [x + u, y + v])
      for (const [u, v] of ring) include(u, v)
      shapes.push({ kind: 'polygon', ring })
    }
    for (const part of type?.parts ?? node.parts ?? []) {
      const target = part.typeId && (get(part.typeId) as OpeningRecord | undefined)
      if (target)
        visit(target, x + (part.localPosition?.[0] ?? 0), y + (part.localPosition?.[1] ?? 0))
    }
    stack.delete(node.id)
  }
  visit(opening, opening.position?.[0] ?? 0, opening.position?.[1] ?? 0)
  // Only a cut has to stay in its wall: a fixture hung on it may stand out past the end.
  if (cutsWall && left !== Infinity) {
    check?.(left)
    check?.(right)
  }
  return cutsWall && left < right && bottom < top ? { left, right, bottom, top, shapes } : undefined
}

function overlaps(a: CutBounds, b: CutBounds) {
  return (
    a.left < b.right - 1e-8 &&
    b.left < a.right - 1e-8 &&
    a.bottom < b.top - 1e-8 &&
    b.bottom < a.top - 1e-8 &&
    a.shapes.some((left) => b.shapes.some((right) => cutsIntersect(left, right)))
  )
}

/** Opening cuts are reads of the final wall chart. A type may be several
 * assembly levels away from the only occurrence that owns the cut. */
export function validateWallOpeningSpans(
  get: (id: string) => unknown,
  changed: Iterable<string>,
  byType: (id: string) => Iterable<string>,
  previous?: (id: string) => unknown,
  restoring?: () => { nodes: Nodes },
  /** 'restored': an undo brings back a pair that overlapped before. */
  checkOverlap: boolean | 'restored' = false,
) {
  const work = new Set(changed)
  const hosts = new Set<LinkedWall>()
  const typed = new Set<string>()
  for (const key of work) {
    const node = get(key) as OpeningRecord | undefined
    if (!node) continue
    if (isElementType(node as AnyNode))
      for (const user of byType(key)) {
        work.add(user)
        typed.add(user)
      }
    if (node.partOf?.assemblyId) work.add(node.partOf.assemblyId)
    if (isLinkedWall(node)) hosts.add(node)
    const host = get(node.hostedBy?.hostId ?? node.wallId ?? node.parentId ?? '')
    if (isLinkedWall(host)) hosts.add(host)
  }
  for (const host of hosts) {
    const length = getWallCurveLength(host)
    const cuts: (CutBounds & { id: string; changed: boolean })[] = []
    for (const child of host.children ?? []) {
      const opening = get(child) as OpeningRecord | undefined
      if (!opening || (!opening.wallId && !opening.hostedBy)) continue
      const unchangedCut = (read: (id: string) => unknown) => {
        const oldHost = read(host.id)
        const old = read(child) as OpeningRecord | undefined
        return (
          old &&
          isLinkedWall(oldHost) &&
          getWallCurveLength(oldHost) === length &&
          oldHost.children.includes(child) &&
          [
            'position',
            'rotation',
            'hostedBy',
            'wallId',
            'parentId',
            'typeId',
            'width',
            'height',
            'doorType',
            'openingKind',
            'source',
            'transomHeight',
            'params',
            'parts',
            'aperture',
            'sidelightLeft',
            'sidelightRight',
            'side',
          ].every((key) =>
            areSemanticValuesEqual(
              (old as Record<string, unknown>)[key],
              (opening as Record<string, unknown>)[key],
            ),
          )
        )
      }
      const unchanged = previous && !typed.has(child) && unchangedCut(previous)
      if (unchanged && !checkOverlap) continue
      const center = opening.position?.[0]
      if (center === undefined) continue
      const check = (u: number) => {
        if (unchanged) return
        if (!Number.isFinite(u) || u < -1e-8 || u > length + 1e-8) {
          // History can restore a surveyed overrun. Read the retained
          // destination only on failure, and never excuse a changed cut.
          if (restoring && !typed.has(child) && unchangedCut((id) => restoring().nodes[id])) return
          throw Error(`Opening "${child}" exceeds wall "${host.id}".`)
        }
      }
      const cut = openingBounds(opening, get, check)
      if (checkOverlap && cut) cuts.push({ ...cut, id: child, changed: !unchanged })
    }
    cuts.sort((a, b) => a.left - b.left)
    for (const [i, a] of cuts.entries()) {
      for (let j = i + 1; j < cuts.length; j++) {
        const b = cuts[j]!
        if (b.left >= a.right - 1e-8) break
        if (!(a.changed || b.changed) || !overlaps(a, b)) continue
        // Surveyed openings can already intersect. Reject introducing a
        // collision, without preventing edits or undo on that existing pair.
        if (checkOverlap === 'restored' && previous && !previous(a.id) && !previous(b.id)) continue
        const prior = previous?.(host.id)
        if (
          previous &&
          isLinkedWall(prior) &&
          prior.children.includes(a.id) &&
          prior.children.includes(b.id)
        ) {
          const oldA = previous(a.id) as OpeningRecord | undefined
          const oldB = previous(b.id) as OpeningRecord | undefined
          const ca = oldA && openingBounds(oldA, previous)
          const cb = oldB && openingBounds(oldB, previous)
          if (ca && cb && overlaps(ca, cb)) continue
        }
        throw Object.assign(
          Error(`Openings "${a.id}" and "${b.id}" overlap on wall "${host.id}".`),
          { code: 'opening_overlap' },
        )
      }
    }
  }
}

/** Whether the wall an opening goes on can take its cut, by the checks every write of one passes. */
export function openingFitsWall(opening: AnyNode, nodes: Nodes): boolean {
  const { hostedBy, wallId } = opening as OpeningRecord
  // One in hand is parented to its new wall while its other links still name the old one.
  const host = [opening.parentId, hostedBy?.hostId, wallId]
    .map((id) => nodes[id ?? ''])
    .find(isLinkedWall)
  if (!host) return true
  const wall = { ...host, children: [opening.id] }
  try {
    validateWallOpeningSpans(
      (id) => (id === opening.id ? opening : id === wall.id ? wall : nodes[id]),
      [wall.id],
      () => [],
      (id) => nodes[id],
    )
  } catch {
    return false
  }
  const before = nodes as Record<string, AnyNode>
  const after = editRecord(before)
  after[opening.id] = opening
  return !cutOpening([before], after, [opening.id])
}

function typeUsers(nodes: Nodes) {
  let index: Map<string, string[]> | undefined
  return (key: string) => {
    if (!index) {
      index = new Map()
      for (const id in nodes) {
        const node = nodes[id] as OpeningRecord
        const parts = Array.isArray(node.parts) ? node.parts : []
        for (const ref of [node.typeId, ...parts.map((p) => p.typeId)])
          if (ref) {
            const users = index.get(ref) ?? []
            users.push(id)
            index.set(ref, users)
          }
      }
    }
    return index.get(key) ?? []
  }
}

function children(nodes: Nodes, parent: string | null, roots: readonly string[]) {
  if (parent === null) return roots
  if (isElementType(nodes[parent] as AnyNode))
    throw Error('Element types cannot contain spatial children')
  const ids = (nodes[parent] as RecordNode | undefined)?.children
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string'))
    throw Error(`Parent "${parent}" does not expose a child list.`)
  return ids
}

/** Plan against a single immutable before image. Field candidates are already parsed by
 * the caller (including any registered schemas). Only the private draft is written. */
export function planSceneOperationGraph(
  before: { nodes: Nodes; rootNodeIds: readonly string[] },
  staged: Nodes,
  plan: {
    creates: readonly Placement[]
    deletes: readonly Placement[]
    updates: Iterable<string>
    childLists: ReadonlySet<string>
    requirePairedTransfers?: boolean
    checkOverlap?: boolean | 'restored'
    /** Validate an already settled operation without running any edit followers. */
    complete?: boolean
    /** Joined walls may be brought together: the caller reads what that wrote. */
    repairs?: boolean
  },
) {
  const nodes = staged
  const created = new Set(plan.creates.map((c) => c.node.id))
  const deleted = new Set(plan.deletes.map((c) => c.node.id))
  if (created.size !== plan.creates.length || deleted.size !== plan.deletes.length)
    throw Error('Duplicate structural identity')
  const changed = new Set(plan.updates)
  const parents = new Set<string | null>()
  const arrivals = new Map<string | null, Map<string, number | undefined>>()
  const departures = new Set(deleted)
  const transfers = new Set<string | null>()
  const arrive = (id: string, parent: string | null, position?: number) => {
    parents.add(parent)
    let list = arrivals.get(parent)
    if (!list) {
      list = new Map()
      arrivals.set(parent, list)
    }
    if (list.has(id)) throw Error(`Duplicate child "${id}"`)
    list.set(id, position)
  }
  for (const id of changed) {
    const old = before.nodes[id] as RecordNode | undefined
    const next = nodes[id] as RecordNode | undefined
    if (!old || !next || deleted.has(id) || created.has(id))
      throw Error(`Missing update target "${id}"`)
    if (old.parentId === next.parentId) continue
    const from = old.parentId ?? null,
      to = next.parentId ?? null
    if (!children(before.nodes, from, before.rootNodeIds).includes(id))
      throw Error('Transfer source does not own child')
    transfers.add(from)
    transfers.add(to)
    parents.add(from)
    departures.add(id)
    arrive(id, to)
  }
  for (const { node, position } of plan.deletes) {
    const parent = node.parentId ?? null
    if (children(before.nodes, parent, before.rootNodeIds)[position] !== node.id)
      throw Error(`Invalid deletion position for "${node.id}"`)
    parents.add(parent)
    if (Array.isArray((before.nodes[node.id] as RecordNode)?.children)) parents.add(node.id)
    changed.add(node.id)
  }
  for (const { node, position } of plan.creates) {
    if (!Number.isSafeInteger(position) || position < 0) throw Error('Invalid child position')
    arrive(node.id, node.parentId ?? null, position)
    if (Array.isArray((nodes[node.id] as RecordNode)?.children)) parents.add(node.id)
    changed.add(node.id)
  }
  for (const parent of plan.childLists) {
    if (
      plan.requirePairedTransfers &&
      !transfers.has(parent) &&
      !hasNativeTrait(nodes[parent] as AnyNode, 'assembly')
    )
      throw Error('Unpaired child list')
    parents.add(parent)
  }
  let rootNodeIds = [...before.rootNodeIds]
  for (const parent of parents) {
    const wasCreated = parent !== null && created.has(parent)
    const wasDeleted = parent !== null && deleted.has(parent)
    const original =
      wasCreated && !wasDeleted ? [] : children(before.nodes, parent, before.rootNodeIds)
    const incoming = arrivals.get(parent) ?? new Map<string, number | undefined>()
    if (
      new Set(original).size !== original.length ||
      original.some((id) => (before.nodes[id] as RecordNode | undefined)?.parentId !== parent)
    )
      throw Error('Invalid original child ownership')
    const retained = original.filter((id) => !departures.has(id))
    if (wasDeleted && !wasCreated) {
      if (retained.length || incoming.size)
        throw Error(`Deleting node "${parent}" must also delete or transfer its children.`)
      continue
    }
    const explicit = wasCreated || (parent !== null && plan.childLists.has(parent))
    if (plan.requirePairedTransfers && transfers.has(parent) && !explicit)
      throw Error('Missing paired child list')
    const final = explicit ? children(nodes, parent, rootNodeIds) : undefined
    const slots = new Array<string>(retained.length + incoming.size)
    const indices = new Map(final?.map((id, index) => [id, index]))
    let tail = slots.length - 1
    for (const [id, position] of incoming) {
      const index = position ?? indices.get(id)
      if (index === undefined && !explicit) continue
      if (index === undefined || index >= slots.length || slots[index] !== undefined)
        throw Error(`Node "${id}" has an invalid position in parent "${parent}".`)
      slots[index] = id
    }
    // Local unpositioned moves append in plan order. Wire moves always name final slots.
    if (!explicit)
      for (const [id, position] of [...incoming].reverse()) {
        if (position !== undefined) continue
        while (slots[tail] !== undefined) tail--
        slots[tail--] = id
      }
    let cursor = 0
    for (let i = 0; i < slots.length; i++) slots[i] ??= retained[cursor++]!
    if (final && !areSemanticValuesEqual(slots, final)) {
      if (
        (plan.requirePairedTransfers &&
          (!parent || !hasNativeTrait(nodes[parent] as AnyNode, 'assembly'))) ||
        wasCreated ||
        transfers.has(parent) ||
        indices.size !== slots.length ||
        final.length !== slots.length ||
        slots.some((id) => !indices.has(id))
      )
        throw Error(`Inconsistent final child positions for "${parent}"`)
      // A local document reorder is an explicit operation, never inferred from a transfer.
      for (const [id, index] of incoming)
        if (index !== undefined && final[index] !== id) throw Error('Invalid child position')
      continue
    }
    if (parent === null) rootNodeIds = slots
    else {
      if (!final) nodes[parent] = { ...(nodes[parent] as object), children: slots }
      changed.add(parent)
    }
  }
  const proposed = new Map(plan.complete ? [] : [...changed].map((id) => [id, nodes[id]] as const))
  const result = settleSceneEdit(before.nodes, nodes, changed, undefined, undefined, {
    editRules: false,
    complete: plan.complete,
    checkOverlap: plan.checkOverlap,
  })
  if (
    !(plan.complete || plan.repairs) &&
    [...result.repaired].some(
      (id) =>
        isLinkedWall(result.nodes[id]) &&
        (!areSemanticValuesEqual(
          ((proposed.get(id) ?? before.nodes[id]) as WallNode | undefined)?.start,
          (result.nodes[id] as WallNode).start,
        ) ||
          !areSemanticValuesEqual(
            ((proposed.get(id) ?? before.nodes[id]) as WallNode | undefined)?.end,
            (result.nodes[id] as WallNode).end,
          )),
    )
  )
    throw Error('Unobserved wall movement')
  return { ...result, rootNodeIds }
}

type IndexedEdit = {
  get(id: string): AnyNode | undefined
  write(id: string, fields: Record<string, unknown>): void
  byType(id: string): Iterable<string>
  supported(id: string): Iterable<string>
  intent(changed: Set<string>): Iterable<string>
  validate(): void
  replay: boolean
  received?: boolean
  restoring?: () => { nodes: Nodes }
}

/** Write what the edit rules bring along into a detached draft. Returns the ids written. */
function applyEditRules(
  before: Record<string, AnyNode>,
  draft: Record<string, AnyNode>,
  changed: ReadonlySet<string>,
  partial: boolean,
): string[] {
  const written = new Set<string>()
  const patch = (id: string, fields: Readonly<Record<string, unknown>>) => {
    if (!draft[id]) return
    const next = { ...draft[id], ...fields } as Record<string, unknown>
    for (const key in fields) if (fields[key] === undefined) delete next[key]
    draft[id] = next as AnyNode
    written.add(id)
  }
  const list = (id: string | null | undefined, edit: (children: string[]) => string[]) => {
    const parent = id ? (draft[id] as RecordNode | undefined) : undefined
    if (parent) patch(parent.id, { children: edit(parent.children ?? []) })
  }
  for (const rule of editRules()) {
    const changes = rule.settle({ before, after: draft, changed, partial })
    if (!changes || (partial && (changes.create?.length || changes.remove?.length))) continue
    for (const { id, data } of changes.update ?? []) patch(id, data)
    for (const { node, parentId } of changes.create ?? []) {
      if (draft[node.id] || !draft[parentId]) throw Error('Invalid edit rule placement')
      draft[node.id] = { ...node, parentId } as AnyNode
      written.add(node.id)
      list(parentId, (children) => [...children.filter((id) => id !== node.id), node.id])
    }
    for (const id of changes.remove ?? []) {
      list(draft[id]?.parentId, (children) => children.filter((child) => child !== id))
      delete draft[id]
      written.add(id)
    }
  }
  return [...written]
}

/** Finish one staged edit. The document supplies indexed reads and transactional
 * writes. Detached callers own the staged record, never the before image. */
export function settleSceneEdit(
  original: Nodes,
  staged: Nodes,
  written: Iterable<string>,
  indexed?: IndexedEdit,
  derive?: (nodes: Record<string, AnyNode>) => Record<string, AnyNode>,
  options: {
    editRules?: boolean | 'partial'
    checkOverlap?: boolean | 'restored'
    complete?: boolean
  } = {},
): {
  nodes: Record<string, AnyNode>
  changed: Set<string>
  repaired: Set<string>
  patches: ReturnType<typeof settleIntentGraph>['patches']
} {
  const previous = original as Record<string, AnyNode>
  let draft = staged as Record<string, AnyNode>
  const before = (id: string) => previous[id]
  const get = indexed?.get ?? ((id: string) => draft[id])
  const changed = new Set<string>()
  let deleted: Set<string> | undefined
  for (const id of written) {
    if (!get(id)) {
      if (!before(id)) continue
      deleted ??= new Set()
      deleted.add(id)
    }
    changed.add(id)
  }
  const repaired = new Set<string>()
  const write = (id: string, fields: Record<string, unknown>) => {
    if (indexed) indexed.write(id, fields)
    else {
      const next = { ...draft[id], ...fields } as Record<string, unknown>
      for (const key in fields) if (fields[key] === undefined) delete next[key]
      draft[id] = next as AnyNode
    }
    changed.add(id)
    repaired.add(id)
  }
  const byType = indexed?.byType ?? typeUsers(draft)
  if (!indexed)
    for (const id of changed) {
      const old = before(id),
        next = get(id)
      if (
        !old ||
        !next ||
        !(
          'typeId' in old ||
          'layerSet' in old ||
          'profileSet' in old ||
          hasNativeTrait(old, 'roofSurface')
        )
      )
        continue
      if (
        ('typeId' in old && old.typeId && changed.has(old.typeId)) ||
        (hasNativeTrait(old, 'roofSurface') && old.parentId && changed.has(old.parentId))
      )
        continue
      const delta = nodeFields(old, next)
      const override = nativeBuildUpEdit(
        old,
        delta.data as Record<string, unknown>,
        delta.removeFields,
        before,
      )
      if (override) write(id, override)
    }
  settleBuildUps(before, get, changed, byType, write)
  if (!options.complete && !indexed?.replay) {
    followWallEdits(before, get, changed, write)
    if (deleted) followWallReplacements(before, get, changed, write)
  }
  if (!options.complete && !indexed) {
    if (deleted) for (const id of removeDeletedPortLinks(draft, deleted)) repaired.add(id)
    for (const id of pruneChangedPortLinks(draft, previous, changed)) repaired.add(id)
    for (const id of repaired) changed.add(id)
  }
  const patches: ReturnType<typeof settleIntentGraph>['patches'] = []
  if (indexed) {
    for (const id of indexed.intent(changed)) changed.add(id)
  } else {
    const result = settleIntentGraph(previous, draft, changed)
    draft = result.nodes
    patches.push(...result.patches)
    for (const patch of patches) changed.add(patch.id)
  }
  if (!options.complete && !indexed?.replay) {
    settleStructuralRelations(before, get, changed, write)
    let supports: Map<string, string[]> | undefined
    const supported = (id: string) => {
      if (!supports) {
        supports = new Map()
        for (const key in draft) {
          const ref = (draft[key] as { supportedBy?: { nodeId?: string } }).supportedBy?.nodeId
          if (!ref) continue
          const ids = supports.get(ref) ?? []
          ids.push(key)
          supports.set(ref, ids)
        }
      }
      return supports.get(id) ?? []
    }
    settleRoofRelations(before, get, changed, write, indexed?.supported ?? supported)
  }
  settleWallIncidences(before, get, changed, (id, links) => {
    if (options.complete) throw Error('Incomplete wall incidence change')
    write(id, { links })
  })
  if (indexed) draft = new Proxy({} as Record<string, AnyNode>, { get: (_, id) => get(String(id)) })
  // An untouched reciprocal partner follows a deletion or explicit unwrap.
  // A newly authored one-sided corner is a contradictory proposal.
  if (!indexed?.received) {
    let corners: Set<string> | undefined
    for (const id of changed) {
      const old = (previous[id] as WindowNode | undefined)?.corner
      const host = get(id)
      const next = (host as WindowNode | undefined)?.corner
      if (old && old.partnerId !== next?.partnerId) {
        const partner = get(old.partnerId) as WindowNode | undefined
        if (
          partner?.corner?.partnerId === id &&
          areSemanticValuesEqual(
            partner.corner,
            (previous[old.partnerId] as WindowNode | undefined)?.corner,
          )
        ) {
          if (options.complete) throw Error('Incomplete corner change')
          write(partner.id, { corner: undefined })
          repaired.add(partner.id)
        }
      }
      // Local legacy clipboard records can predate today's span rules. Only
      // enforce geometry there once the host has explicit wall incidences.
      if (next && isLinkedWall(get(host?.parentId ?? ''))) {
        corners ??= new Set()
        corners.add(id)
      }
      if (isLinkedWall(host))
        for (const key of host.children ?? [])
          if ((get(key) as WindowNode | undefined)?.corner) {
            corners ??= new Set()
            corners.add(key)
          }
    }
    if (corners)
      for (const id of corners) {
        const window = draft[id] as WindowNode
        if (window?.corner && !cornerPair(draft, window)) {
          const old = previous[id] as WindowNode | undefined
          const peer = draft[window.corner.partnerId] as WindowNode | undefined
          if (
            !old?.corner ||
            !areSemanticValuesEqual(old.corner, window.corner) ||
            (peer &&
              !areSemanticValuesEqual(
                peer.corner,
                (previous[peer.id] as WindowNode | undefined)?.corner,
              ))
          )
            throw Error('Invalid corner partner')
          if (options.complete) throw Error('Invalid corner partner')
          for (const member of [window, peer])
            if (member) {
              write(member.id, { corner: undefined })
              repaired.add(member.id)
            }
        }
      }
  }
  // Detached writers use the same document passes as the live transaction.
  // Their writes settle in the document and join the outer validation set.
  if (derive) {
    const settled = derive(draft)
    for (const id of changedNodeKeys(draft, settled)) {
      changed.add(id)
      repaired.add(id)
    }
    draft = settled
  }
  // The document runs the rules itself, once its settlers are done.
  if (!indexed && options.editRules !== false) {
    const brought = applyEditRules(previous, draft, changed, options.editRules === 'partial')
    if (brought.length) {
      const result = settleSceneEdit(
        original,
        draft,
        [...changed, ...brought],
        undefined,
        undefined,
        { ...options, editRules: false },
      )
      refuseCutOpening([previous], result.nodes, result.changed)
      return {
        ...result,
        repaired: new Set([...repaired, ...brought, ...result.repaired]),
        patches: [...patches, ...result.patches],
      }
    }
  }
  if (!indexed && options.editRules !== false) refuseCutOpening([previous], draft, changed)
  validateWallOpeningSpans(get, changed, byType, before, indexed?.restoring, options.checkOverlap)
  validatePortLinkChanges(changed, get, before)
  // Element validation below also checks the construction schema. Other
  // kinds, including edits staged directly by tools, need the same read
  // contract here before a transaction can publish an unreadable record.
  for (const id of changed) {
    const node = get(id)
    const previousNode = before(id)
    if (node && previousNode && node.type === previousNode.type && !elementRole(node))
      validateStoredEdit(node, previousNode, get)
  }
  if (indexed) indexed.validate()
  else {
    const relations = [...changed].filter((id) => {
      const old = previous[id]
      const next = draft[id]
      if (!old || !next) return true
      // A detached legacy fragment may only carry the tree projection.
      // Removing a child does not turn the remaining parent into a new element.
      if (
        !('shapeSource' in old) &&
        !('containedIn' in old) &&
        areSemanticValuesEqual({ ...old, children: undefined }, { ...next, children: undefined })
      )
        return false
      return (
        !isElementType(old) ||
        !areSemanticValuesEqual({ ...old, name: undefined }, { ...next, name: undefined })
      )
    })
    if (relations.length) validateElementGraphChanges(previous, draft, relations)
  }
  return { nodes: draft, changed, repaired, patches }
}
