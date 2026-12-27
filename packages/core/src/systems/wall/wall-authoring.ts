import { queryNodes } from '../../runtime/node-queries'
import type { AnyNode, AnyNodeId, DoorNode, WallNode, WindowNode } from '../../schema'
import { hasNativeTrait } from '../../schema/element-base-kinds'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'
import { applyWallJoinPatch, planWallJoinEdit, type WallJoinEdit } from './wall-join-edit'
import {
  deriveWallLinks,
  encodeWallJunctions,
  levelPorts,
  readWallJoins,
  type WallPort,
  wallJunction,
} from './wall-joins'
import { pointOnWallSegment } from './wall-mitering'
import type { WallTopologyChanges } from './wall-topology'

export function levelWalls(nodes: Record<AnyNodeId, AnyNode>, parentId: string | null) {
  const walls = queryNodes(nodes, { type: 'wall', ...(parentId ? { parentId } : {}) }).filter(
    (node): node is WallNode => hasNativeTrait(node, 'joins') && node.parentId === parentId,
  )
  const level = parentId ? nodes[parentId as AnyNodeId] : undefined
  if (!level || !('children' in level)) return walls
  const order = new Map<string, number>((level.children ?? []).map((id, i) => [id, i]))
  return walls.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
}

/** Stage topology against the command's final pieces. Only newly drawn vertices
 * request snaps. Moving, pasting or loading a touching wall never comes here. */
export function planDrawnJoins(
  walls: WallNode[],
  parentId: string,
  splits: readonly (readonly [string, { create: WallNode[] }])[],
  drawn: WallNode[],
  rejoin?: { wall: WallNode; end: 'start' | 'end' },
  /** What a new end is not joined to. */
  apart?: ReadonlySet<string>,
): WallTopologyChanges['update'] {
  const incoming = [...splits.flatMap(([, split]) => split.create), ...drawn]
  // Scratch operations may temporarily exclude the dragged wall or a removed boundary.
  const source = rejoin ? [...walls, rejoin.wall] : walls
  const present = new Set<string>(source.map((w) => w.id))
  const original = new Map(
    source.map((w) => [w.id, (w.links ?? []).filter((link) => present.has(link.target))]),
  )
  let index = readWallJoins(source, original)
  const placed = (w: WallNode) => ({ ...w, parentId })
  const step = (next: readonly WallNode[], edit: WallJoinEdit) => {
    index = applyWallJoinPatch(index, planWallJoinEdit(index, next, edit).forward)
  }
  for (const [id, { create }] of splits) {
    step([...index.walls.filter((w) => w.id !== id), ...create.map(placed)], {
      change: { kind: 'split', id, pieces: create.map((w) => w.id) },
    })
  }
  if (drawn.length) {
    const targets = index.walls.filter((w) => w.id !== rejoin?.wall.id)
    if (rejoin) {
      // Preserve the unmoved port, even if another free end shares its point.
      const moved = { ...rejoin.wall, start: drawn[0]!.start, end: drawn.at(-1)!.end }
      step([...targets, moved], { release: [[moved.id, rejoin.end]] })
      if (drawn.length > 1)
        step([...targets, ...drawn.map(placed)], {
          change: { kind: 'split', id: moved.id, pieces: drawn.map((w) => w.id) },
        })
    } else step([...targets, ...drawn.map(placed)], {})
    for (let i = 0; i <= drawn.length; i++) {
      if (rejoin && i === (rejoin.end === 'end' ? 0 : drawn.length)) continue
      const a = drawn[i - 1],
        b = drawn[i]
      const point = b?.start ?? a!.end
      const join: [string, 'start' | 'end'][] = []
      if (a) join.push([a.id, 'end'])
      if (b) join.push([b.id, 'start'])
      const choices = new Map<object, [string, 'start' | 'end']>()
      for (const wall of targets) {
        if (apart?.has(wall.id)) continue
        for (const end of ['start', 'end'] as const) {
          if (Math.hypot(wall[end][0] - point[0], wall[end][1] - point[1]) > 1e-9) continue
          const group = index.atEnd(wall.id, end)
          choices.set(group ?? wall[end], [wall.id, end])
        }
      }
      if (choices.size === 1) {
        const hit = choices.values().next().value!
        const target = targets.find((w) => w.id === hit[0])![hit[1]]
        if (a) a.end = target
        if (b) b.start = target
        join.push(hit)
      }
      if (join.length > 1) step([...targets, ...drawn.map(placed)], { join })
    }
  }
  for (const w of incoming) w.links = [...(index.links.get(w.id) ?? [])]
  return walls.flatMap(({ id, links: prior }) => {
    const links = index.links.get(id)
    return links && !areSemanticValuesEqual(links, prior ?? [])
      ? [{ id, data: { links: [...links] } }]
      : []
  })
}

export function mergeWallRows(walls: WallNode[], result: WallNode, absorb: string) {
  const before = readWallJoins(walls, new Map(walls.map((w) => [w.id, w.links ?? []])))
  const next = walls.filter((w) => w.id !== absorb).map((w) => (w.id === result.id ? result : w))
  return planWallJoinEdit(before, next, { change: { kind: 'merge', keep: result.id, absorb } })
    .forward.links
}

/** Complete a newly generated layout, once, in the generator's placement order.
 * Only pass fresh products, never existing neighbours or a restored scene. */
export function initializeWallLayout(products: Iterable<unknown>) {
  const levels = new Map<string, WallNode[]>()
  const hosts = new Map<string, WallNode>()
  const openings: Array<DoorNode | WindowNode> = []
  for (const value of products) {
    const node = value as AnyNode
    if (hasNativeTrait(node, 'joins') && node.parentId) {
      const group = levels.get(node.parentId) ?? []
      group.push(node)
      levels.set(node.parentId, group)
      hosts.set(node.id, node)
      Object.assign(node, {
        shapeSource: { kind: 'native', recipeId: node.type },
        containedIn: node.parentId,
        params: node.params ?? {},
        ...(node.supportSlabId ? { supportedBy: { nodeId: node.supportSlabId } } : {}),
      })
    } else if (hasNativeTrait(node, 'wallCut')) openings.push(node)
  }
  for (const walls of levels.values()) {
    const rows = deriveWallLinks(walls)
    for (const wall of walls) wall.links = rows.get(wall.id)!
  }
  for (const node of openings) {
    const host = hosts.get(node.parentId ?? '')
    if (!host) continue
    Object.assign(node, {
      shapeSource: { kind: 'native', recipeId: node.type },
      params: node.params ?? {},
      containedIn: host.parentId,
      wallId: host.id,
      hostedBy: {
        hostId: host.id,
        surfaceId: node.side === 'back' ? 'b' : 'a',
        cutMode: 'through',
      },
    })
  }
}

/** A room drop can divide, duplicate and absorb multiple segments in a single
 * command. Project each source group onto its surviving and moved pieces separately.
 * Only a cut through a known source can introduce a new seam. */
export function projectRoomJoins(
  before: Record<string, AnyNode>,
  after: Record<string, AnyNode>,
  levelId: string,
  replacements: Record<string, string[]>,
  transform: (point: WallNode['start']) => WallNode['start'],
) {
  const old = levelWalls(before, levelId),
    walls = levelWalls(after, levelId)
  const present = new Set<string>(old.map((w) => w.id))
  const index = readWallJoins(
    old,
    new Map(old.map((w) => [w.id, (w.links ?? []).filter((l) => present.has(l.target))])),
  )
  const ports = levelPorts(walls)
  const groups = new Map<WallPort, Set<WallPort>>()
  const collect = (members: WallPort[]) => {
    const ends = members.filter((p) => p.port !== 'through')
    if (!ends.length || members.length < 2) return
    const group = new Set(members)
    for (const end of ends) for (const other of groups.get(end) ?? []) group.add(other)
    for (const port of group) if (port.port !== 'through') groups.set(port, group)
  }
  const endpoints = ['start', 'end'] as const
  const matches = (a: WallNode['start'], b: WallNode['start']) =>
    Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6
  for (const junction of index.junctions)
    for (const moved of [false, true]) {
      const members: WallPort[] = []
      for (const { wall, endType } of junction.connectedWalls) {
        const ids = replacements[wall.id]
        if (moved && !ids) continue
        const point: WallNode['start'] =
          endType === 'passthrough'
            ? [junction.meetingPoint.x, junction.meetingPoint.y]
            : wall[endType]
        const expected = moved ? transform(point) : point
        for (const id of new Set([...(moved ? [] : [wall.id]), ...(ids ?? [])])) {
          const piece = ports.get(id)
          if (!piece) continue
          const end = endpoints.find((e) => matches(piece[e].wall[e], expected))
          if (end) members.push(piece[end])
          else if (
            endType === 'passthrough' &&
            pointOnWallSegment({ x: expected[0], y: expected[1] }, piece.through.wall)
          )
            members.push(piece.through)
        }
      }
      collect(members)
    }
  for (const source of old) {
    const pieces = (replacements[source.id] ?? []).flatMap((id) => ports.get(id) ?? [])
    for (const [i, a] of pieces.entries())
      for (const b of pieces.slice(i + 1)) {
        for (const e of endpoints)
          for (const f of endpoints) if (matches(a[e].wall[e], b[f].wall[f])) collect([a[e], b[f]])
      }
  }
  const junctions = [...new Set(groups.values())].flatMap(
    (group) => wallJunction([...group], {}) ?? [],
  )
  const rows = encodeWallJunctions(walls, junctions, Number.MAX_SAFE_INTEGER)
  for (const wall of walls) {
    const links = rows.get(wall.id)!
    if (!areSemanticValuesEqual(wall.links, links)) after[wall.id] = { ...wall, links }
  }
}

// A valid incidence is a complete group. Removing individual pairs from a
// tolerance junction can leave A linked to B and B linked to C without A–C.
export function survivingJoins(
  nodes: Record<string, AnyNode>,
  seeds: WallNode[],
  moved: ReadonlySet<string>,
) {
  // A rigid move with intact exact endpoint groups needs no projection.
  // Avoid traversing the component for the common pointer-edit path.
  if (
    seeds.every((w) =>
      (w.links ?? []).every(({ port, target, targetPort }) => {
        const peer = nodes[target]
        if (
          !hasNativeTrait(peer, 'joins') ||
          (port !== 'start' && port !== 'end') ||
          (targetPort !== 'start' && targetPort !== 'end')
        )
          return false
        return (
          w[port][0] === peer[targetPort][0] &&
          w[port][1] === peer[targetPort][1] &&
          peer.links.some(
            (row) => row.target === w.id && row.targetPort === port && row.port === targetPort,
          )
        )
      }),
    )
  )
    return seeds
  const included = new Map<string, WallNode>(seeds.map((w) => [w.id, w]))
  for (const wall of included.values())
    for (const link of wall.links ?? []) {
      const peer = nodes[link.target]
      if (hasNativeTrait(peer, 'joins') && peer.parentId === wall.parentId)
        included.set(peer.id, peer)
    }
  const walls = [...included.values()]
  if (!walls.some((w) => w.links?.length)) return walls
  const ports = levelPorts(walls)
  const taken = new Set<WallPort>()
  const groups = []
  for (const wall of walls)
    for (const end of ['start', 'end'] as const) {
      const seed = ports.get(wall.id)![end]
      if (taken.has(seed)) continue
      const candidates = [seed]
      for (const link of wall.links ?? []) {
        if (link.port !== end) continue
        const peer = ports.get(link.target)?.[link.targetPort as WallPort['port']]
        if (
          peer &&
          !taken.has(peer) &&
          peer.wall.links.some(
            (row) => row.port === peer.port && row.target === wall.id && row.targetPort === end,
          )
        )
          candidates.push(peer)
      }
      if (candidates.length === 1) continue
      candidates.sort(
        (a, b) => Number(moved.has(a.wall.id)) - Number(moved.has(b.wall.id)) || a.order - b.order,
      )
      const members: WallPort[] = []
      for (const candidate of candidates) {
        if (candidate.port === 'through') {
          members.push(candidate)
          continue
        }
        const [x, y] = candidate.wall[candidate.port]
        if (
          members.some(
            (p) =>
              p.port !== 'through' &&
              (Math.abs(x - p.wall[p.port][0]) > 0.001 || Math.abs(y - p.wall[p.port][1]) > 0.001),
          )
        )
          continue
        members.push(candidate)
        taken.add(candidate)
      }
      const group = wallJunction(members, {})
      if (group) groups.push(group)
    }
  const rows = encodeWallJunctions(walls, groups, Number.MAX_SAFE_INTEGER)
  for (const wall of walls) {
    const links = rows.get(wall.id)!
    if (!areSemanticValuesEqual(wall.links ?? [], links)) nodes[wall.id] = { ...wall, links }
  }
  return walls
}
