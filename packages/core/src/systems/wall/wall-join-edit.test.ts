import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  applyWallJoinPatch,
  calculateLevelMiters,
  deriveWallLinks,
  getWallCurveLength,
  getWallMiterBoundaryPoints,
  getWallPlanFootprint,
  LevelNode,
  type PortLink,
  planWallDivision,
  planWallDivisions,
  planWallJoinEdit,
  planWallMerge,
  readWallJoins,
  reverseWallDirection,
  type WallJoinEdit,
  type WallJoinIndex,
  WallNode,
  type WallTopologyChanges,
} from '../../index'

const level = LevelNode.parse({ id: 'level_join', children: [] })
function wall(
  id: string,
  start: [number, number],
  end: [number, number],
  fields: Partial<WallNode> = {},
) {
  return WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end, ...fields })
}

function collect(...walls: WallNode[]) {
  const index = readWallJoins(walls, deriveWallLinks(walls))
  parity(index)
  return index
}

function parity(index: WallJoinIndex) {
  for (const padding of [0, 0.025]) {
    const oracle = calculateLevelMiters([...index.walls], padding)
    const solve = index.solve(padding)
    expect(index.junctions).toEqual([...oracle.junctions.values()])
    expect(Array.from(solve.junctionData.values(), (map) => [...map])).toEqual(
      Array.from(oracle.junctionData.values(), (map) => [...map]),
    )
    for (const w of index.walls) {
      expect(getWallPlanFootprint(w, solve)).toEqual(getWallPlanFootprint(w, oracle))
      expect(getWallMiterBoundaryPoints(w, solve, padding)).toEqual(
        getWallMiterBoundaryPoints(w, oracle, padding),
      )
    }
  }
}

function edit(
  before: WallJoinIndex,
  walls: WallNode[],
  operation: WallJoinEdit = {},
  geometric = true,
) {
  const { forward, inverse } = planWallJoinEdit(before, walls, operation)
  const after = applyWallJoinPatch(before, forward)
  const undo = applyWallJoinPatch(after, inverse)
  expect(undo.walls).toEqual(before.walls)
  expect(undo.links).toEqual(before.links)
  expect(undo.junctions).toEqual(before.junctions)
  const redo = applyWallJoinPatch(undo, forward)
  const reload = readWallJoins(walls, new Map(JSON.parse(JSON.stringify([...redo.links]))))
  expect(reload.links).toEqual(after.links)
  expect(reload.junctions).toEqual(after.junctions)
  if (geometric) parity(reload)
  return reload
}

function graph(walls: readonly WallNode[]) {
  return Object.fromEntries([level, ...walls].map((n) => [n.id, n])) as Record<AnyNodeId, AnyNode>
}

function changedWalls(walls: readonly WallNode[], changes: WallTopologyChanges) {
  const nodes = graph(walls)
  for (const { node, parentId } of changes.create) nodes[node.id] = { ...node, parentId } as AnyNode
  for (const { id, data } of changes.update) nodes[id] = { ...nodes[id], ...data } as AnyNode
  for (const id of changes.delete) delete nodes[id]
  return Object.values(nodes).filter((n): n is WallNode => n.type === 'wall')
}

function roles(index: WallJoinIndex, id: string, end: 'start' | 'end' = 'start') {
  return index.atEnd(id, end)?.connectedWalls.map(({ wall, endType }) => [wall.id, endType])
}

describe('projecting wall joins', () => {
  const t = wall('0T', [0, 0], [12, 0])
  const a = wall('A', [0, 0], [0, 2])
  const r = wall('R', [12, 0], [12, 2])
  const p = wall('P', [4, 0], [4, 2])
  const b = wall('B', [4, 0], [4, -2])
  const q = wall('Q', [9, 0], [9, 2])

  test('split at a tap, merge and delete-heal restore both far corners and the other tap', () => {
    const initial = collect(t, a, r, p, b, q)
    expect(initial.taps(t.id).map((j) => j.meetingPoint.x)).toEqual([4, 9])
    const ids = ['wall_first', 'wall_H']
    const division = planWallDivision(graph(initial.walls), t.id, 4, () => ids.shift()!)
    const pieces = changedWalls(initial.walls, division.changes)
    const h = pieces.at(-1)!
    const split = edit(initial, pieces, {
      change: { kind: 'split', id: t.id, pieces: [t.id, h.id] },
    })
    expect(roles(split, p.id)).toEqual([
      [t.id, 'end'],
      [p.id, 'start'],
      [b.id, 'start'],
      [h.id, 'start'],
    ])
    expect(roles(split, r.id)).toEqual([
      [r.id, 'start'],
      [h.id, 'end'],
    ])
    expect(roles(split, q.id)).toEqual([
      [q.id, 'start'],
      [h.id, 'passthrough'],
    ])
    for (const heal of [false, true]) {
      const retained = pieces.filter((w) => !heal || w.id !== p.id)
      const merge = planWallMerge(graph(retained), [t.id, h.id])
      const merged = edit(split, changedWalls(retained, merge.changes), {
        change: { kind: 'merge', keep: t.id, absorb: h.id },
      })
      expect(merged.taps(t.id).map((j) => j.meetingPoint.x)).toEqual([4, 9])
      if (heal)
        expect(roles(merged, b.id)).toEqual([
          [b.id, 'start'],
          [t.id, 'passthrough'],
        ])
      else expect(merged.links).toEqual(initial.links)
    }
  })

  for (const [name, host, distance, tap] of [
    ['exact diagonal', wall('D', [100, 0], [101, 1]), Math.hypot(0.9, 0.9), [100.9, 0.9]],
    ['along the chord', t, 4, [4.0002, 0]],
    ['offset from a diagonal', wall('D', [0, 0], [10, 10]), Math.hypot(5, 5), [5, 5.0003]],
  ] as const) {
    test(`division promotes a tap at the cut (${name})`, () => {
      const branch = wall('branch', [...tap], [tap[0], tap[1] + 2])
      const before = collect(host, branch)
      expect(before.taps(host.id)).toHaveLength(1)
      const plan = planWallDivision(graph(before.walls), host.id, distance)
      const walls = changedWalls(before.walls, plan.changes)
      const right = walls.at(-1)!
      const split = edit(before, walls, {
        change: { kind: 'split', id: host.id, pieces: [host.id, right.id] },
      })
      expect(roles(split, branch.id)).toEqual([
        [host.id, 'end'],
        [branch.id, 'start'],
        [right.id, 'start'],
      ])
    })
  }

  test('a wall is cut at the joined end, though it stands a hair off the line; farther off is refused', () => {
    const host = wall('D', [0, 0], [10, 0])
    const branch = wall('branch', [4, 0.0004], [4, 3])
    const before = collect(host, branch)
    const cutAt = (y: number) => {
      const right = { ...wall('right', [4, y], [10, 0]), parentId: host.parentId }
      return edit(before, [{ ...host, end: [4, y] }, branch, right] as WallNode[], {
        change: { kind: 'split', id: host.id, pieces: [host.id, right.id] },
      })
    }
    expect(roles(cutAt(0.0004), branch.id)?.map(([id]) => id)).toHaveLength(3)
    expect(() => cutAt(0.002)).toThrow('Split misses wall')
  })

  test('the division radius crosses rounding cells but excludes taps beyond 1 mm', () => {
    const host = wall('D', [0, 0], [1, 1])
    const near = wall('near', [0.4994, 0.4994], [0, 2])
    const far = wall('far', [0.5008, 0.5008], [1, 2])
    const before = collect(host, near, far)
    const plan = planWallDivision(graph(before.walls), host.id, Math.hypot(0.5, 0.5))
    const walls = changedWalls(before.walls, plan.changes)
    const right = walls.at(-1)!
    const split = edit(
      before,
      walls,
      {
        change: { kind: 'split', id: host.id, pieces: [host.id, right.id] },
      },
      false,
    )
    expect(roles(split, near.id)).toHaveLength(3)
    expect(split.taps(right.id)).toEqual([split.atEnd(far.id, 'start')!])
  })

  test('multiple cuts use stations on the original span, independently of final piece order', () => {
    const before = collect(t, a, r, p, q)
    const plan = planWallDivisions(graph(before.walls), t.id, [2, 6, 9, 10])
    const walls = changedWalls(before.walls, plan.changes)
    const pieces = walls
      .filter((w) => w.start[1] === 0 && w.end[1] === 0)
      .sort((u, v) => u.start[0] - v.start[0])
    const split = edit(before, walls, {
      change: { kind: 'split', id: t.id, pieces: pieces.map((w) => w.id) },
    })
    expect(split.taps(pieces[1]!.id)).toHaveLength(1)
    expect(roles(split, q.id)).toHaveLength(3)
    expect(() =>
      planWallJoinEdit(before, walls, {
        change: { kind: 'split', id: t.id, pieces: pieces.map((w) => w.id).reverse() },
      }),
    ).toThrow()
  })

  test('reversal swaps both remote halves, keeps distinct taps and supports an absorbed wall running backwards', () => {
    const before = collect(t, a, r, p, b, q)
    const reversed = { ...t, ...reverseWallDirection(t) }
    const after = edit(before, [reversed, a, r, p, b, q], { change: { kind: 'reverse', id: t.id } })
    expect(after.atEnd(t.id, 'start')).toBe(after.atEnd(r.id, 'start'))
    expect(after.atEnd(t.id, 'end')).toBe(after.atEnd(a.id, 'start'))
    expect(after.taps(t.id)).toHaveLength(2)
    const left = { ...t, end: [6, 0] as [number, number] }
    const right = wall('H', [12, 0], [6, 0])
    const merged = edit(collect(left, right, a, r, p, q), [t, a, r, p, q], {
      change: { kind: 'merge', keep: t.id, absorb: right.id },
    })
    expect(merged.taps(t.id)).toHaveLength(2)
  })

  test('copying two branches keeps only their pair, including in place and in a new order', () => {
    const initial = collect(t, p, b, q)
    const copies = [wall('C', [4, 0], [4, -2]), wall('D', [4, 0], [4, 2])]
    const change = {
      kind: 'copy' as const,
      ids: new Map([
        [b.id, copies[0]!.id],
        [p.id, copies[1]!.id],
      ]),
    }
    const alone = edit(initial, copies, { change })
    const together = edit(initial, [...initial.walls, ...copies], { change }, false)
    for (const w of copies) {
      expect(together.links.get(w.id)).toEqual(alone.links.get(w.id))
      expect(getWallPlanFootprint(w, together.solve())).toEqual(
        getWallPlanFootprint(w, alone.solve()),
      )
    }
    expect(together.taps(t.id)).toHaveLength(2)
    const moved = copies.map((w) => ({
      ...w,
      parentId: 'level_destination',
      start: [7, 2] as [number, number],
      end: [7, w.end[1] + 2] as [number, number],
    }))
    edit(initial, moved, { change })
  })

  test('a free curve and two independent corners in one cell never share a miter', () => {
    const c = wall('C', [0, 0], [-3, 0])
    const d = wall('D', [0, 0], [0, -3])
    const arc = wall('curve', [0, 0], [3, 3], { curveOffset: 0.6 })
    const first = collect(t, a)
    const next = edit(
      first,
      [t, a, c, d, arc],
      {
        join: [
          [c.id, 'start'],
          [d.id, 'start'],
        ],
      },
      false,
    )
    expect(next.junctions).toHaveLength(2)
    expect(next.atEnd(arc.id, 'start')).toBeUndefined()
    for (const set of [[t, a], [c, d], [arc]]) {
      for (const w of set)
        expect(getWallPlanFootprint(w, next.solve())).toEqual(
          getWallPlanFootprint(w, calculateLevelMiters(set)),
        )
    }
    const released = edit(next, [t, a, c, d, arc], { release: [[c.id, 'start']] }, false)
    expect(released.junctions).toEqual(first.junctions)
    const moved = { ...c, start: [-1, 1] as [number, number] }
    expect(() => planWallJoinEdit(next, [t, a, moved, d, arc])).toThrow()
    edit(next, [t, a, moved, d, arc], { release: [[c.id, 'start']] }, false)
    const joined = edit(next, [t, a, c, d, arc], {
      join: [
        [c.id, 'start'],
        [t.id, 'start'],
        [arc.id, 'start'],
      ],
    })
    expect(joined.junctions).toHaveLength(1)
  })

  test('a curved T is split on the arc while a legacy tap uses the chord', () => {
    const arc = { ...t, curveOffset: 2 }
    const chord = wall('chord', [6, 0], [6, 2])
    const branch = wall('branch', [6, -2], [6, -4])
    const before = collect(arc, chord, branch)
    expect(before.taps(t.id)).toHaveLength(1)
    expect(roles(before, chord.id)).toEqual([
      [chord.id, 'start'],
      [arc.id, 'passthrough'],
    ])
    expect(before.atEnd(branch.id, 'start')).toBeUndefined()
    expect(() =>
      planWallJoinEdit(before, [arc, chord, branch], {
        join: [
          [arc.id, 'through'],
          [branch.id, 'start'],
        ],
      }),
    ).toThrow()
    const split = planWallDivision(graph(before.walls), arc.id, getWallCurveLength(arc) / 2)
    const walls = changedWalls(before.walls, split.changes)
    const right = walls.at(-1)!
    const snapped = walls.map((w) => (w.id === branch.id ? { ...w, start: right.start } : w))
    const result = edit(before, snapped, {
      change: { kind: 'split', id: arc.id, pieces: [arc.id, right.id] },
      join: [
        [arc.id, 'end'],
        [branch.id, 'start'],
      ],
    })
    expect(roles(result, branch.id)).toHaveLength(3)
    expect(result.atEnd(chord.id, 'start')).toBeUndefined()
  })

  test('an explicit straight tap follows a moved host and detached ends stay free at a later cut', () => {
    const bare = collect(t)
    const tapped = edit(bare, [t, p], {
      join: [
        [t.id, 'through'],
        [p.id, 'start'],
      ],
    })
    const longer = { ...t, end: [15, 0] as [number, number] }
    const moved = { ...p, start: [5, 0] as [number, number] }
    const movedTap = edit(tapped, [longer, moved])
    expect(movedTap.taps(t.id)[0]!.meetingPoint.x).toBe(5)
    const free = edit(tapped, [t, p], { release: [[p.id, 'start']] }, false)
    const left = { ...t, end: p.start }
    const right = wall('H', p.start, t.end)
    const cut = edit(
      free,
      [left, p, right],
      { change: { kind: 'split', id: t.id, pieces: [t.id, right.id] } },
      false,
    )
    expect(cut.atEnd(p.id, 'start')).toBeUndefined()
    expect(roles(cut, t.id, 'end')).toEqual([
      [t.id, 'end'],
      [right.id, 'start'],
    ])
    for (const padding of [0, 0.025]) {
      const intended = calculateLevelMiters([left, right], padding)
      expect([...cut.solve(padding).junctionData.values()]).toEqual([
        ...intended.junctionData.values(),
      ])
      expect(getWallPlanFootprint(p, cut.solve(padding))).toEqual(
        getWallPlanFootprint(p, calculateLevelMiters([p], padding)),
      )
    }
  })

  test('merging across a sub-micrometre seam keeps its branch on the survivor', () => {
    const left = { ...t, end: p.start }
    const right = wall('H', [4.0000005, 0], t.end)
    const before = collect(left, right, p)
    const plan = planWallMerge(graph(before.walls), [left.id, right.id])
    const merged = edit(before, changedWalls(before.walls, plan.changes), {
      change: { kind: 'merge', keep: left.id, absorb: right.id },
    })
    expect(merged.taps(left.id)).toEqual([merged.atEnd(p.id, 'start')!])
    const gap = { ...right, start: [4.000002, 0] as [number, number] }
    expect(() =>
      planWallJoinEdit(collect(left, gap, p), [t, p], {
        change: { kind: 'merge', keep: left.id, absorb: gap.id },
      }),
    ).toThrow()
  })

  test('a short wall sharing both ends at the seam leaves an end, never a self-tap', () => {
    const short = wall('short', [0, 0], [0.0004, 0])
    const long = { ...t, start: short.end }
    const before = collect(short, long, a)
    const plan = planWallMerge(graph(before.walls), [short.id, long.id])
    const merged = edit(before, changedWalls(before.walls, plan.changes), {
      change: { kind: 'merge', keep: long.id, absorb: short.id },
    })
    expect(roles(merged, a.id)).toEqual([
      [long.id, 'start'],
      [a.id, 'start'],
    ])
    expect(merged.taps(long.id)).toHaveLength(0)
  })

  test('merge refuses a seam branch inside the merged chord endpoint exclusion', () => {
    const left = wall('0L', [0, 0], [0.05, 0])
    const right = wall('R', left.end, [100, 0])
    const branch = wall('branch', left.end, [0.05, 2])
    const before = collect(left, right, branch)
    const plan = planWallMerge(graph(before.walls), [left.id, right.id])
    const walls = changedWalls(before.walls, plan.changes)
    expect(() =>
      planWallJoinEdit(before, walls, {
        change: { kind: 'merge', keep: left.id, absorb: right.id },
      }),
    ).toThrow()
  })

  test('sparse input restores free walls on undo without patching untouched rows', () => {
    const walls = [t, a, wall('free', [9, 1], [9, 2])]
    const before = readWallJoins(walls, new Map())
    const operation: WallJoinEdit = {
      join: [
        [t.id, 'start'],
        [a.id, 'start'],
      ],
    }
    const { forward, inverse } = planWallJoinEdit(before, walls, operation)
    expect([...forward.links.keys()]).toEqual([t.id, a.id])
    expect([...inverse.links.keys()]).toEqual([t.id, a.id])
    expect(before.links).toEqual(new Map(walls.map(({ id }) => [id, []])))
    expect(edit(before, walls, operation).links).toEqual(deriveWallLinks(walls))
  })

  test('an impossible merge and an imprecise new snap leave the old halves untouched', () => {
    const before = collect(t, a)
    const diagonal = { ...t, start: a.end }
    expect(() =>
      planWallJoinEdit(before, [diagonal], { change: { kind: 'merge', keep: t.id, absorb: a.id } }),
    ).toThrow()
    const near = wall('near', [0.0001, 0], [2, 3])
    expect(() =>
      planWallJoinEdit(before, [t, a, near], {
        join: [
          [t.id, 'start'],
          [near.id, 'start'],
        ],
      }),
    ).toThrow()
    expect(before.links).toEqual(deriveWallLinks([t, a]))
  })

  test('reordering or removing the first end rechecks only the affected tap', () => {
    const host = wall('host', [0, 0.0008], [12, 0.0008])
    const near = wall('near', [4, 0.00049], [4, 3])
    const far = wall('far', [4, -0.00049], [4, -3])
    const before = collect(host, near, far, q)
    expect(before.taps(host.id)).toHaveLength(2)
    for (const walls of [
      [host, far, near, q],
      [host, far, q],
    ]) {
      const result = edit(before, walls)
      expect(result.taps(host.id)).toEqual([result.atEnd(q.id, 'start')!])
      expect(() => readWallJoins(walls, before.links)).toThrow()
    }
    const reordered = edit(before, [host, far, near, q])
    expect(edit(reordered, [host, near, far, q], {}, false).taps(host.id)).toHaveLength(1)
  })
})

describe('wall join boundaries', () => {
  test('both ends of a short wall share one solver entry and retain the self-pair after deletion', () => {
    const short = wall('short', [0, 0], [0.0004, 0.0004])
    const host = wall('host', [-2, 0], [2, 0], { justification: 'a', thickness: 0.3 })
    const branch = wall('branch', [0, 0], [0, -2], { thickness: 0.23 })
    const before = collect(short, host, branch)
    const tee = edit(before, [short, host])
    expect(tee.links.get(host.id)).toHaveLength(2)
    expect(tee.taps(host.id)).toHaveLength(1)
    const solve = tee.solve()
    expect(tee.solve(0)).toBe(solve)
    expect(solve.intersectionsAt(short.id, 'start')).toBeDefined()
    expect(solve.intersectionsAt(short.id, 'start')).toBe(solve.intersectionsAt(short.id, 'end'))
    const alone = edit(tee, [short])
    expect(alone.links.get(short.id)).toEqual([
      { port: 'end', target: short.id, targetPort: 'start', mode: 'linked' },
      { port: 'start', target: short.id, targetPort: 'end', mode: 'linked' },
    ])
    const zero = wall('zero', [0, 0], [0, 0])
    const degenerate = collect(zero, branch)
    expect(degenerate.taps(zero.id)).toHaveLength(0)
    expect(roles(degenerate, zero.id)).toHaveLength(3)
  })

  test('oversized and ordinary collinear hosts appear once per tap in child order, never linked to each other', () => {
    const big = wall('Z', [-100, -100], [100, 100], { thickness: 0.45, justification: 'b' })
    const small = wall('A', [-3, -3], [3, 3], { thickness: 0.2 })
    const first = wall('first', [0, 0], [0, -4])
    const second = wall('second', [1, 1], [1, 5])
    const joined = collect(big, small, second, first)
    expect(roles(joined, first.id)).toEqual([
      [first.id, 'start'],
      [big.id, 'passthrough'],
      [small.id, 'passthrough'],
    ])
    expect(joined.taps(small.id).map((j) => j.meetingPoint.x)).toEqual([1, 0])
    expect(
      joined.links
        .get(small.id)!
        .filter((l) => l.port === 'through')
        .map((l) => l.target),
    ).toEqual([first.id, second.id])
    const crossing = collect(big, wall('cross', [-10, 10], [10, -10]))
    expect(crossing.junctions).toHaveLength(0)
  })

  test('fractional exclusion is inclusive at both ends of a 100 m chord', () => {
    const host = wall('host', [0, 0], [100, 0])
    for (const [x, inside] of [
      [0.099999, false],
      [0.1, true],
      [99.9, true],
      [99.900001, false],
    ] as const) {
      const tap = wall('tap', [x, 0], [x, 2])
      expect(collect(host, tap).taps(host.id)).toHaveLength(inside ? 1 : 0)
    }
  })

  test('strict distance, expanded grid bounds and endpoint-key exclusion agree across a cell edge', () => {
    const host = wall('host', [-2, 0], [2, 0])
    for (const [y, inside] of [
      [-0.000999999, true],
      [-0.001, false],
      [-0.001000001, false],
    ] as const) {
      const tap = wall('tap', [0, y], [0, -2])
      expect(collect(host, tap).taps(host.id)).toHaveLength(inside ? 1 : 0)
    }
    const tiny = wall('tiny', [0, 0], [0.2, 0])
    const near = wall('near', [0.0004, 0], [0, 1])
    const linked = collect(tiny, near)
    expect(linked.taps(tiny.id)).toHaveLength(0)
    expect(roles(linked, tiny.id)).toEqual([
      [tiny.id, 'start'],
      [near.id, 'start'],
    ])
    expect(() =>
      planWallJoinEdit(readWallJoins([tiny, near], new Map()), [tiny, near], {
        join: [
          [near.id, 'start'],
          [tiny.id, 'through'],
        ],
      }),
    ).toThrow()
  })

  test('axis span accepts a legacy diagonal and a linked pair straddling a key, but rejects excessive total spread', () => {
    const left = wall('Z', [-0.00049, -0.00049], [-2, 0])
    const right = wall('A', [0.00049, 0.00049], [2, 0])
    const middle = wall('M', [0, 0], [0, 2])
    const legacy = collect(left, right, middle)
    expect(legacy.junctions[0]!.meetingPoint).toEqual({ x: -0.00049, y: -0.00049 })
    const tied = wall('negative', [-0.0005, 0], [0, -3])
    const outside = wall('positive', [0.0005, 0], [4, 0])
    expect(collect(middle, tied, outside).atEnd(outside.id, 'start')).toBeUndefined()
    const spread = [middle, tied, outside]
    const linked = readWallJoins(
      spread,
      deriveWallLinks([middle, { ...tied, start: [0, 0] }, { ...outside, start: [0, 0] }]),
    )
    expect(linked.junctions).toHaveLength(1)
    expect(linked.atEnd(outside.id, 'start')).toBe(linked.atEnd(tied.id, 'start'))
    expect(linked.solve().intersectionsAt(outside.id, 'start')).toBeDefined()
    const translated = spread.map(
      (w): WallNode => ({ ...w, start: [100 + (w.start[0] + 0.0005), 0] }),
    )
    expect(readWallJoins(translated, linked.links).junctions).toHaveLength(1)
    expect(() =>
      readWallJoins([middle, tied, { ...outside, start: [0.000500001, 0] }], linked.links),
    ).toThrow()
  })

  test('asymmetric faces close a T on the padded host face', () => {
    const host = wall('host', [-1, 0], [1, 0], { justification: 'a', thickness: 0.5 })
    const branch = wall('branch', [0, 0], [0, 2], { justification: 'b', thickness: 0.25 })
    const index = collect(host, branch)
    for (const pad of [0, 0.025]) {
      const y = 0.5 + pad
      expect(index.solve(pad).intersectionsAt(branch.id, 'start')).toEqual({
        left: { x: 0 - pad, y },
        right: { x: 0.25 + pad, y },
        closing: { x: 0.125, y },
      })
    }
  })

  test('outside corner closing paths, coincident ends, Y and nearly collinear fans', () => {
    const a = wall('A', [0, 0], [4, 0], { frontSide: 'exterior', thickness: 0.31 })
    const b = wall('B', [0, 0], [0, 4], { backSide: 'exterior', thickness: 0.24 })
    const c = wall('C', [0, 0], [-4, 0], { frontSide: 'interior', backSide: 'interior' })
    expect(collect(a, b, c).solve().intersectionsAt(a.id, 'start')?.closingPath).toHaveLength(2)
    const close = wall('close', [0, 0], [4, 0.00001], { justification: 'a' })
    const arc = wall('arc', [0, 0], [-3, -4], { curveOffset: -0.7, justification: 'b' })
    collect(a, c)
    collect(a, b, arc)
    collect(close, arc, c, b, a)
    const first = collect(a, b)
    const revised = edit(first, [
      { ...a, frontSide: 'interior', thickness: 0.7, justification: 'a' },
      { ...b, curveOffset: 0.6 },
    ])
    expect(revised.solve().intersectionsAt(a.id, 'start')).not.toEqual(
      first.solve().intersectionsAt(a.id, 'start'),
    )
  })

  test('the pair budget counts each end on each through wall', () => {
    const walls = [
      wall('A', [0, 0], [1, 1]),
      wall('B', [0, 0], [-1, -1]),
      wall('H', [-2, 0], [2, 0]),
      wall('V', [0, -2], [0, 2]),
    ]
    expect(() => deriveWallLinks(walls, 4)).toThrow(RangeError)
    expect(deriveWallLinks(walls, 5).get(walls[0]!.id)).toHaveLength(3)
  })

  test('a pair budget rejects the entire dense junction before writing any half', () => {
    const walls = Array.from({ length: 32 }, (_, i) => wall(String(i), [0, 0], [i + 1, 10]))
    const pairs = (32 * 31) / 2
    expect(() => deriveWallLinks(walls, pairs - 1)).toThrow(RangeError)
    const before = readWallJoins(walls, deriveWallLinks(walls, pairs))
    expect(before.junctions[0]!.connectedWalls).toHaveLength(32)
    expect(() => planWallJoinEdit(before, walls, { maxPairs: pairs - 1 })).toThrow(RangeError)
    parity(before)
  })
})

describe('invalid wall link sets', () => {
  const a = wall('A', [0, 0], [2, 0])
  const b = wall('B', [0, 0], [0, 2])
  const c = wall('C', [0, 0], [-2, 0])
  const host = wall('H', [0, -2], [0, 4])

  test('rejects incomplete reciprocal cliques, including through rows with only some ends', () => {
    const singleTap = deriveWallLinks([a, host])
    singleTap.set(a.id, [])
    expect(() => readWallJoins([a, host], singleTap)).toThrow()
    for (const third of [c, host]) {
      const walls = [a, b, third]
      const links = deriveWallLinks(walls)
      links.set(
        a.id,
        links.get(a.id)!.filter((l) => l.target !== third.id),
      )
      expect(() => readWallJoins(walls, links)).toThrow()
      links.set(
        third.id,
        links.get(third.id)!.filter((l) => l.target !== a.id),
      )
      expect(() => readWallJoins(walls, links)).toThrow()
    }
  })

  test('rejects reciprocal ends of equal degree with different through neighbours', () => {
    const other = wall('other', [-2, -2], [2, 2])
    const walls = [a, b, host, other]
    const links = deriveWallLinks(walls)
    for (const [end, through] of [
      [a, host],
      [b, other],
    ] as const) {
      links.set(
        end.id,
        links.get(end.id)!.filter((l) => l.target !== through.id),
      )
      links.set(
        through.id,
        links.get(through.id)!.filter((l) => l.target !== end.id),
      )
    }
    expect(() => readWallJoins(walls, links)).toThrow()
  })

  test('rejects duplicates, unsorted rows, self loops, foreign ports and free edges', () => {
    const walls = [a, b, c]
    const links = deriveWallLinks(walls)
    const [one, two] = links.get(a.id)!
    const invalid: PortLink[][] = [
      [two!, one!],
      [one!, one!, two!],
      [{ ...one!, mode: 'free' }, two!],
      [{ ...one!, port: 'outlet' }],
      [{ ...one!, targetPort: 'outlet' }],
      [{ ...one!, target: 'wall_unknown' }],
      [{ ...one!, target: a.id }],
      [{ ...one!, target: a.id, targetPort: 'through' }],
    ]
    for (const row of invalid)
      expect(() => readWallJoins(walls, new Map(links).set(a.id, row))).toThrow()
    expect(() => readWallJoins([a, b, { ...c, parentId: 'level_elsewhere' }], links)).toThrow()
    expect(() => readWallJoins([a, b, c, c], links)).toThrow()
  })

  test('two through walls cannot form a junction even with both halves', () => {
    const link = (target: string): PortLink => ({
      port: 'through',
      target,
      targetPort: 'through',
      mode: 'linked',
    })
    expect(() =>
      readWallJoins(
        [a, b],
        new Map([
          [a.id, [link(b.id)]],
          [b.id, [link(a.id)]],
        ]),
      ),
    ).toThrow()
  })
})
