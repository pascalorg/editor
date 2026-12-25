import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  FloorOpeningNode,
  LevelNode,
  SeparatorNode,
  WallNode,
  ZoneNode,
} from '../../schema'
import { reconcileCirculationOpenings } from '../../systems/document-reconcile'
import { initializeWallLayout } from '../../systems/wall/wall-authoring'
import { planStableStructureWrites } from '../../utils/structure-id'
import type { NodePatch, SceneNodes } from '../structure-kernel'

export type Nodes = Record<string, AnyNode>

/** A repeatable source of numbers in [0, 1). */
export function numbers(seed: number) {
  let state = seed * 7919 + 17
  return () => {
    state = (state * 16807) % 2147483647
    return state / 2147483647
  }
}

export function applied(nodes: SceneNodes, patches: readonly NodePatch[]): Nodes {
  const result = { ...nodes }
  for (const patch of patches) {
    if (patch.op === 'delete') delete result[patch.id]
    else if (patch.op === 'create') result[patch.node.id] = patch.node
    else {
      const node = { ...result[patch.id], ...patch.data } as Record<string, unknown>
      for (const [key, value] of Object.entries(patch.data))
        if (value === undefined) delete node[key]
      result[patch.id] = node as AnyNode
    }
  }
  return result
}

export const settle = (nodes: Nodes, previousNodes?: Nodes) =>
  applied(nodes, planStableStructureWrites({ nodes, previousNodes }).patches)

/** What an opening is tied to goes from it with that, as the document has it. */
function untied(nodes: Nodes): Nodes {
  let next = nodes
  for (const node of Object.values(nodes)) {
    if (node.type !== 'floor-opening') continue
    const own = { ...node }
    if (own.surfaceId && !nodes[own.surfaceId]) delete own.surfaceId
    for (const key of ['legacyPlateCuts', 'legacyCeilingCuts'] as const)
      if (own[key])
        own[key] = Object.fromEntries(Object.entries(own[key]).filter(([id]) => nodes[id]))
    if (JSON.stringify(own) !== JSON.stringify(node))
      next = { ...(next === nodes ? { ...nodes } : next), [node.id]: own }
  }
  return next
}

/** `settle`, and the openings the stairs and lifts have in what came of it. */
export function settleAll(nodes: Nodes, previousNodes: Nodes = {}): Nodes {
  let now = untied(settle(nodes, previousNodes))
  let [stairsFrom, elevatorsFrom] = [previousNodes, previousNodes]
  for (let round = 0; round < 8; round += 1) {
    const start = now
    ;({ stairsFrom, elevatorsFrom } = reconcileCirculationOpenings(
      stairsFrom,
      elevatorsFrom,
      () => now,
      () => now,
      (rises) => {
        now = applied(
          now,
          rises.map((rise) => ({ op: 'update' as const, ...rise })),
        )
      },
      (changes) => {
        // As `reconcileOwnedFloorOpeningChanges` does: over the whole storey.
        if (changes.length) now = untied(settle(untied(applied(now, changes))))
      },
    ) as { stairsFrom: Nodes; elevatorsFrom: Nodes })
    if (now === start) break
  }
  return now
}

/** Storeys of rooms on an uneven grid, with whatever a drawing may hold. */
export function randomPlan(seed: number): { nodes: Nodes; random: () => number } {
  const random = numbers(seed)
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
  const id = (kind: string) =>
    `${kind}_${Array.from({ length: 12 }, () => pick([...'0123456789abcdefghijklmnopqrstuvwxyz'])).join('')}`
  const nodes: Nodes = {}
  const building = BuildingNode.parse({ id: id('building') })
  nodes[building.id] = building
  for (let storey = 0; storey < (random() < 0.3 ? 2 : 1); storey += 1) {
    const level = LevelNode.parse({ id: id('level'), level: storey, parentId: building.id })
    const children: AnyNode[] = []
    const turn = pick([0, 0, 0.3, Math.PI / 4])
    const at = (x: number, z: number): [number, number] => [
      x * Math.cos(turn) - z * Math.sin(turn),
      x * Math.sin(turn) + z * Math.cos(turn),
    ]
    const lines = () => {
      const stops = [0]
      for (let i = 0; i < 2 + Math.floor(random() * 2); i += 1)
        stops.push(stops.at(-1)! + 2 + Math.round(random() * 25) / 10)
      return stops
    }
    const xs = lines()
    const zs = lines()
    const sides = ['interior', 'exterior', 'unknown'] as const
    const wall = (start: [number, number], end: [number, number]) =>
      WallNode.parse({
        id: id('wall'),
        parentId: level.id,
        start,
        end,
        thickness: pick([0.1, 0.15, 0.2, 0.24, 0.4]),
        frontSide: pick(sides),
        backSide: pick(sides),
        ...(random() < 0.15 ? { height: 1 + random() } : {}),
        ...(random() < 0.15 ? { justification: pick(['a', 'b'] as const) } : {}),
        ...(random() < 0.08 ? { curveOffset: 0.3 } : {}),
      })
    const along = (from: [number, number], to: [number, number], outer: boolean) => {
      const chance = random()
      if (outer || chance < 0.6) children.push(wall(from, to))
      else if (chance < 0.65)
        children.push(
          SeparatorNode.parse({ id: id('separator'), parentId: level.id, start: from, end: to }),
        )
    }
    for (const [i, x] of xs.entries())
      for (const [j, z] of zs.entries()) {
        if (i + 1 < xs.length)
          along(at(x, z), at(xs[i + 1]!, z), (j === 0 || j === zs.length - 1) && random() < 0.95)
        if (j + 1 < zs.length)
          along(at(x, z), at(x, zs[j + 1]!), (i === 0 || i === xs.length - 1) && random() < 0.95)
      }
    // A wall across a room at some slant.
    if (random() < 0.4) children.push(wall(at(xs[0]!, zs[0]!), at(xs[1]!, zs[1]!)))
    const patch = (size: number): [number, number][] => {
      const x = random() * xs.at(-1)!
      const z = random() * zs.at(-1)!
      return [at(x, z), at(x + size, z), at(x + size, z + size), at(x, z + size)]
    }
    if (random() < 0.25)
      children.push(
        ZoneNode.parse({ id: id('zone'), parentId: level.id, name: 'Drawn', polygon: patch(3) }),
      )
    if (random() < 0.15)
      children.push(CeilingNode.parse({ id: id('ceiling'), parentId: level.id, polygon: patch(2) }))
    if (random() < 0.25)
      children.push(
        FloorOpeningNode.parse({ id: id('floor-opening'), parentId: level.id, polygon: patch(1) }),
      )
    initializeWallLayout(children.filter((node): node is WallNode => node.type === 'wall'))
    for (const node of children) nodes[node.id] = node
    nodes[level.id] = { ...level, children: children.map((node) => node.id) } as AnyNode
    nodes[building.id] = {
      ...building,
      children: [...(nodes[building.id] as BuildingNode).children, level.id],
    } as AnyNode
  }
  return { nodes, random }
}

/** One wall gone, one wall moved, one room changed: what a person does to a plan. */
export function randomEdit(nodes: Nodes, random: () => number): Nodes {
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
  const next = { ...nodes }
  const walls = Object.values(next).filter((node): node is WallNode => node.type === 'wall')
  const rooms = Object.values(next).filter((node): node is ZoneNode => node.type === 'zone')
  const chance = random()
  if (chance < 0.4) {
    const gone = pick(walls)
    delete next[gone.id]
    const level = next[gone.parentId!] as LevelNode
    next[level.id] = { ...level, children: level.children.filter((id) => id !== gone.id) }
  } else if (chance < 0.75) {
    const moved = pick(walls)
    const dx = pick([0, 0.4, -0.7])
    const dz = pick([0, 0.4, -0.7])
    const [x, z] = moved.start
    const onto = (point: [number, number]): [number, number] =>
      Math.hypot(point[0] - x, point[1] - z) < 1e-6 ? [x + dx, z + dz] : point
    const own = walls
      .filter((wall) => wall.parentId === moved.parentId)
      .map((wall) => ({ ...wall, start: onto(wall.start), end: onto(wall.end), links: undefined }))
    initializeWallLayout(own as unknown as WallNode[])
    for (const wall of own) next[wall.id] = wall as unknown as WallNode
  } else if (rooms.length) {
    const room = pick(rooms)
    next[room.id] = {
      ...room,
      ...pick([
        { hasCeiling: false },
        { hasFloor: false },
        { roomType: 'porch' as const },
        { floor: { ...room.floor, elevation: 0.35 } },
      ]),
    } as ZoneNode
  }
  return next
}

