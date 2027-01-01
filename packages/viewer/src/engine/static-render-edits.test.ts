import { expect, test } from 'bun:test'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three'
import { diffNodesForChangedLevels } from './static-render-edits'
import { StaticRenderScene } from './static-render-scene'

type Node = { type: string; parentId?: string; children?: string[]; at?: number }
const compilerDraws = (node: object) => ['wall', 'door'].includes((node as Node).type)

const nodes = {
  L1: { type: 'level', parentId: 'b0', children: ['wall', 'chair'] },
  L2: { type: 'level', parentId: 'b0', children: [] },
  copy: { type: 'level', parentId: 'b0' },
  wall: { type: 'wall', parentId: 'L1', children: ['door'] },
  door: { type: 'door', parentId: 'wall' },
  chair: { type: 'item', parentId: 'L1' },
} satisfies Record<string, Node>
type Nodes = Record<string, Node>

function levelsOf(edit: (next: Nodes) => void, before: Nodes = nodes) {
  const next = { ...before }
  edit(next)
  const linked = new Map([['L1', ['copy']]])
  const diff = diffNodesForChangedLevels(before, next, linked, compilerDraws)
  return [diff.rootChanged, [...diff.changedLevels].sort(), [...diff.compiledLevels].sort()]
}

test('an edit of what the compiler draws leaves its storey alone, and not the copies made from it', () => {
  expect(levelsOf((next) => (next.wall = { ...nodes.wall, at: 1 }))).toEqual([
    false,
    ['copy'],
    ['L1'],
  ])
  const added = (next: Nodes) => {
    next.L1 = { ...nodes.L1, children: ['wall', 'chair', 'new'] }
    next.new = { type: 'wall', parentId: 'L1' }
  }
  expect(levelsOf(added)).toEqual([false, ['copy'], ['L1']])
  const removed = (next: Nodes) => {
    next.L1 = { ...nodes.L1, children: ['chair'] }
    delete next.wall
    delete next.door
  }
  expect(levelsOf(removed)).toEqual([false, ['copy'], ['L1']])
  expect(levelsOf((next) => (next.wall = { ...nodes.wall, parentId: 'L2' }))).toEqual([
    false,
    ['copy'],
    ['L1', 'L2'],
  ])
})

test('a native node, one a compiled node carries, and another storey height still bake again', () => {
  expect(levelsOf((next) => (next.chair = { ...nodes.chair, at: 1 }))).toEqual([
    false,
    ['L1', 'copy'],
    [],
  ])
  const carrying: Nodes = {
    ...nodes,
    door: { ...nodes.door, children: ['wreath'] },
    wreath: { type: 'item', parentId: 'door' },
  }
  expect(levelsOf((next) => (next.wall = { ...carrying.wall!, at: 1 }), carrying)).toEqual([
    false,
    ['L1', 'copy'],
    [],
  ])
  // From native to compiled: the bake still holds the old one.
  expect(levelsOf((next) => (next.chair = { type: 'wall', parentId: 'L1' }))).toEqual([
    false,
    ['L1', 'copy'],
    [],
  ])
  expect(levelsOf((next) => (next.L1 = { ...nodes.L1, height: 3 } as Node))[0]).toBe(true)
})

function bakedStorey() {
  const scene = new Scene()
  const level = new Group()
  Object.assign(level.userData, { kind: 'level', pascalId: 'L1' })
  const chair = new Group()
  chair.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial()))
  level.add(chair)
  scene.add(level)
  const only: Nodes = { L1: nodes.L1, wall: nodes.wall, door: nodes.door, chair: nodes.chair }
  const guard = {
    nodesRef: only as object,
    geometryRevision: 1,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: false,
    compilerDraws,
  }
  const baked = StaticRenderScene.create(true)!
  const frame = (count = 1) => {
    for (let i = 0; i < count; i++) {
      const presented = { presented: true, moving: true, shadowsEnabled: false }
      const ready = { hasDirtyHydration: false, bypass: false, walkActive: false }
      expect(baked.prepare(scene, { ...presented, ...ready, guard: { ...guard } })).toBe(true)
    }
    const { bakes, levelRebakes, editInvalidations } = baked.getStats()
    return { bakes, levelRebakes, editInvalidations }
  }
  const editWall = (at: number) => {
    guard.nodesRef = { ...only, wall: { ...nodes.wall, at } }
  }
  return { baked, chair, guard, frame, editWall }
}

test('a storey is baked again only once something in it moves with a compiled edit', () => {
  const { baked, chair, frame, editWall } = bakedStorey()
  const still = frame()
  editWall(1)
  expect(frame(20)).toEqual(still)
  editWall(2)
  expect(frame()).toEqual(still)
  chair.position.y = 0.2
  expect(frame()).toEqual({ ...still, levelRebakes: 1 })
  expect(frame(20)).toEqual({ ...still, levelRebakes: 1 })
  baked.dispose()
})

test('native geometry rebuilt after a compiled edit bakes its storey, not the scene', () => {
  const { baked, guard, frame, editWall } = bakedStorey()
  const still = frame()
  editWall(1)
  frame()
  guard.geometryRevision++
  expect(frame(3)).toEqual({ ...still, levelRebakes: 1 })
  baked.dispose()
})
