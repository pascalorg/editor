import { expect } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  type AnyNode,
  applyWallJoinPatch,
  calculateLevelMiters,
  deriveWallLinks,
  getWallPlanFootprint,
  planWallJoinEdit,
  pointToKey,
  readWallJoins,
  type WallJoinIndex,
  type WallNode,
} from '../../../../index'

export const padding = [0, 0.025]

export function orderedLevels(nodes: Record<string, AnyNode>) {
  const all = Object.values(nodes)
  return all
    .filter((n) => n.type === 'level')
    .map((level) => {
      // Some legacy levels have no children list until load repairs it.
      const children = level.children
        ? level.children.map((id) => nodes[id])
        : all.filter((node) => node.parentId === level.id)
      return { id: level.id, walls: children.filter((n): n is WallNode => n?.type === 'wall') }
    })
}

// Math.atan2 and its kin differ in the last bit between platforms: compare to the nanometre.
const rounded = (_key: string, value: unknown) =>
  typeof value === 'number' ? Math.round(value * 1e9) / 1e9 : value

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, rounded)).digest('hex')
}

export function collect(walls: WallNode[]) {
  const links = deriveWallLinks(walls)
  // Link storage order across owners is unrelated to level order.
  return readWallJoins(walls, new Map([...links].reverse()))
}

export function layout(index: WallJoinIndex) {
  const ids = new Map<string, number>(index.walls.map((w, i) => [w.id, i]))
  const solves = padding.map((p) => index.solve(p))
  const groups = index.junctions.map((junction) => ({
    key: pointToKey(junction.meetingPoint),
    meetingPoint: junction.meetingPoint,
    participants: junction.connectedWalls.map(({ wall, endType }) => [ids.get(wall.id), endType]),
    intersections: solves.map((s) =>
      Array.from(s.junctionData.get(junction)!, ([id, points]) => [ids.get(id), points]),
    ),
  }))

  const footprints = solves.map((s) => digest(index.walls.map((w) => getWallPlanFootprint(w, s))))
  return { groups, footprints }
}

function compareWithSolver(index: WallJoinIndex) {
  for (const value of padding) {
    const oracle = calculateLevelMiters([...index.walls], value)
    const solved = index.solve(value)
    expect(index.junctions).toEqual([...oracle.junctions.values()])
    expect(Array.from(solved.junctionData.values(), (map) => [...map])).toEqual(
      Array.from(oracle.junctionData.values(), (map) => [...map]),
    )
    expect(index.walls.map((w) => getWallPlanFootprint(w, solved))).toEqual(
      index.walls.map((w) => getWallPlanFootprint(w, oracle)),
    )
  }
}

export function checkRestrictions(before: WallJoinIndex) {
  const { walls } = before
  for (const removed of walls) {
    const keep = walls.filter((w) => w !== removed)
    const { forward, inverse } = planWallJoinEdit(before, keep)
    const after = applyWallJoinPatch(before, forward)
    compareWithSolver(after)
    const restored = applyWallJoinPatch(after, inverse)
    expect(restored.walls).toEqual(walls)
    expect(restored.links).toEqual(before.links)
  }
  for (const { connectedWalls } of before.junctions) {
    const members = [...new Set(connectedWalls.map(({ wall }) => wall))]
    for (let mask = 0; mask < 2 ** members.length; mask++) {
      const ids = new Map<string, string>()
      const copies = members
        .filter((_, bit) => mask & (1 << bit))
        .map((w) => {
          const id = `wall_copy_${w.id}` as const
          ids.set(w.id, id)
          return { ...w, id, parentId: 'level_copy' }
        })
      const { forward } = planWallJoinEdit(before, copies, {
        change: { kind: 'copy', ids },
      })
      compareWithSolver(applyWallJoinPatch(before, forward))
    }
  }
}
