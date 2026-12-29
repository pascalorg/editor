import { expect, test } from 'bun:test'
import { lastTurn, rememberTurn, revertTurn, turnChangedScene } from './assistant-undo'

type Node = {
  id: string
  type: string
  parentId?: string
  children?: string[]
  [key: string]: unknown
}

function scene(...nodes: Node[]) {
  return {
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: ['site_1'],
    materials: {},
  }
}

const site = (children: string[]): Node => ({ id: 'site_1', type: 'site', children })
const level = (children: string[], extra: Partial<Node> = {}): Node => ({
  id: 'level_1',
  type: 'level',
  parentId: 'site_1',
  children,
  ...extra,
})
const wall = (id: string, extra: Partial<Node> = {}): Node => ({
  id,
  type: 'wall',
  parentId: 'level_1',
  start: [0, 0],
  end: [4, 0],
  ...extra,
})

// The request built a bedroom wall on the level.
const before = scene(site(['level_1']), level(['wall_old']), wall('wall_old'))
const after = scene(
  site(['level_1']),
  level(['wall_old', 'wall_bedroom']),
  wall('wall_old'),
  wall('wall_bedroom', { end: [3, 0] }),
)

test('undo right after the request puts the project back as it was', () => {
  expect(revertTurn(before, after, after)).toEqual({ ok: true, graph: before })
})

test('an unrelated edit made since, by hand or in another tab, survives the undo', () => {
  // Since the request: a new wall on the same level, and the old wall moved.
  const current = scene(
    site(['level_1']),
    level(['wall_old', 'wall_bedroom', 'wall_mine']),
    wall('wall_old', { start: [1, 0] }),
    wall('wall_bedroom', { end: [3, 0] }),
    wall('wall_mine', { end: [2, 0] }),
  )
  const result = revertTurn(before, after, current)
  expect(result).toEqual({
    ok: true,
    graph: scene(
      site(['level_1']),
      level(['wall_old', 'wall_mine']),
      wall('wall_old', { start: [1, 0] }),
      wall('wall_mine', { end: [2, 0] }),
    ),
  })
})

test('an edit since to something the request made refuses the undo and changes nothing', () => {
  const current = scene(
    site(['level_1']),
    level(['wall_old', 'wall_bedroom']),
    wall('wall_old'),
    wall('wall_bedroom', { end: [5, 0] }),
  )
  expect(revertTurn(before, after, current)).toEqual({
    ok: false,
    conflicts: ['nodes.wall_bedroom'],
  })
})

test('the same field changed both ways is a conflict, a different field of it is not', () => {
  const moved = scene(site(['level_1']), level(['wall_old']), wall('wall_old', { end: [6, 0] }))
  const painted = {
    ...moved,
    nodes: { ...moved.nodes, wall_old: { ...moved.nodes.wall_old!, color: 'red' } },
  }
  // The request moved the old wall's end; since then someone moved it again.
  const movedAgain = scene(
    site(['level_1']),
    level(['wall_old']),
    wall('wall_old', { end: [7, 0] }),
  )
  expect(revertTurn(before, moved, movedAgain)).toEqual({
    ok: false,
    conflicts: ['nodes.wall_old.end'],
  })
  // Since then someone painted it: the move is taken back, the paint stays.
  const result = revertTurn(before, moved, painted)
  expect(result.ok && result.graph.nodes).toEqual({
    ...before.nodes,
    wall_old: { ...before.nodes.wall_old, color: 'red' },
  })
})

test('something built since on what the request made refuses the undo', () => {
  // A door placed since on the bedroom wall would be left pointing at a wall that is gone.
  const current = scene(
    site(['level_1']),
    level(['wall_old', 'wall_bedroom']),
    wall('wall_old'),
    { ...wall('wall_bedroom', { end: [3, 0] }), children: ['door_mine'] },
    { id: 'door_mine', type: 'door', parentId: 'wall_bedroom' },
  )
  const result = revertTurn(before, after, current)
  expect(result.ok).toBe(false)
})

test('a deletion the request made comes back, unless what held it is gone since', () => {
  const removed = scene(site(['level_1']), level([]))
  expect(revertTurn(before, removed, removed)).toEqual({ ok: true, graph: before })
  // Since then the level was deleted: the wall cannot come back onto it.
  const levelGone = { ...scene(site([])), nodes: { site_1: site([]) } }
  expect(revertTurn(before, removed, levelGone).ok).toBe(false)
})

test('the last turn is kept per project and only for the chat that made it', () => {
  rememberTurn('scene_a', { chatId: 'chat_1', before, after })
  expect(lastTurn('scene_a', 'chat_1')?.after).toBe(after)
  expect(lastTurn('scene_a', 'chat_2')).toBeNull()
  rememberTurn('scene_a', { chatId: 'chat_1', before: after, after })
  // A request that changed nothing has nothing to undo.
  expect(turnChangedScene({ before: after, after })).toBe(false)
  expect(lastTurn('scene_a', 'chat_1')).toBeNull()
})

test('a reference made since to what the request built refuses the undo', () => {
  // A dimension added since measures the bedroom wall; the wall itself is untouched.
  const current = scene(
    site(['level_1']),
    level(['wall_old', 'wall_bedroom', 'dim_mine']),
    wall('wall_old'),
    wall('wall_bedroom', { end: [3, 0] }),
    { id: 'dim_mine', type: 'dimension', parentId: 'level_1', wallId: 'wall_bedroom' },
  )
  expect(revertTurn(before, after, current)).toEqual({ ok: false, conflicts: ['wall_bedroom'] })
})

test('something the undo would bring back that names an entry deleted since is refused', () => {
  const oak = { id: 'mat_oak', color: 'brown' }
  const withShelf = {
    ...scene(site(['level_1']), level(['shelf_1']), {
      id: 'shelf_1',
      type: 'item',
      parentId: 'level_1',
      material: 'mat_oak',
    }),
    materials: { mat_oak: oak },
  }
  // The request deleted the shelf; since then the oak material was deleted too.
  const removedShelf = { ...scene(site(['level_1']), level([])), materials: { mat_oak: oak } }
  const oakGone = { ...removedShelf, materials: {} }
  expect(revertTurn(withShelf, removedShelf, removedShelf)).toEqual({ ok: true, graph: withShelf })
  expect(revertTurn(withShelf, removedShelf, oakGone)).toEqual({
    ok: false,
    conflicts: ['mat_oak'],
  })
})

test('a reorder the request made comes back, but not over a list changed since', () => {
  const two = scene(site(['level_1']), level(['wall_a', 'wall_b']), wall('wall_a'), wall('wall_b'))
  const swapped = scene(
    site(['level_1']),
    level(['wall_b', 'wall_a']),
    wall('wall_a'),
    wall('wall_b'),
  )
  expect(revertTurn(two, swapped, swapped)).toEqual({ ok: true, graph: two })
  const grown = scene(
    site(['level_1']),
    level(['wall_b', 'wall_a', 'wall_c']),
    wall('wall_a'),
    wall('wall_b'),
    wall('wall_c'),
  )
  expect(revertTurn(two, swapped, grown)).toEqual({
    ok: false,
    conflicts: ['nodes.level_1.children'],
  })
})
