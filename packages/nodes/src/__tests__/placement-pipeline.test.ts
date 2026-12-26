import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  editRecord,
  ItemNode,
  LevelNode,
  nodeRegistry,
  type PlacedDefinition,
  SiteNode,
  SlabNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { gripOn, type Pointer } from '../../../editor/src/lib/placement-grip'
import { type PlacementInput, placeNode } from '../../../editor/src/lib/placement-land'
import { pickAround } from '../../../editor/src/lib/placement-pick'
import { isOccupied } from '../../../editor/src/lib/placement-room'
import { boxAsset, installMountedScene } from './harness'

// The rules of placement, each asked where it is one: what is pointed at, how far a grip has
// gone, and where a node lands.

installMountedScene()

const site = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id })
const level = LevelNode.parse({ parentId: building.id, height: 3 })
const on = { parentId: level.id }

function scene(...nodes: AnyNode[]) {
  const all = [site, building, level, ...nodes].map((node) => ({
    ...node,
    children: [] as string[],
  }))
  const byId = Object.fromEntries(all.map((node) => [node.id, node]))
  for (const node of all) byId[node.parentId ?? '']?.children.push(node.id)
  useScene.setState({ nodes: byId as never, rootNodeIds: [site.id] })
  return useScene.getState().nodes
}
const placementOf = (node: AnyNode) => nodeRegistry.get(node.type)!.placement as PlacedDefinition
const place = (node: AnyNode, input: Partial<PlacementInput>) => {
  const { nodes } = useScene.getState()
  const host = input.host && nodes[input.host.id as AnyNodeId]
  return placeNode(
    node,
    placementOf(node),
    { point: [0, 0, 0], parentId: level.id, view: '3d', gridStep: 0, ...input, host },
    nodes,
  )
}
const box = (at: [number, number, number], size = 0.2, more: Partial<AnyNode> = {}) =>
  ItemNode.parse({
    ...on,
    asset: { ...boxAsset, dimensions: [size, size, size] },
    position: at,
    ...more,
  })
const table = (at: [number, number, number]) =>
  ItemNode.parse({
    ...on,
    asset: { ...boxAsset, dimensions: [1, 0.8, 1], surface: { height: 0.8 } },
    position: at,
  })

for (const kind of ['stair', 'elevator'])
  for (const view of ['3d', '2d'] as const)
    test(`${kind} ${view}: moved on its storey it keeps what it runs between, on another it does not`, () => {
      const upper = LevelNode.parse({ parentId: building.id, level: 1 })
      const def = nodeRegistry.get(kind)!
      const owner = kind === 'stair' ? level : building
      const ends = {
        base: { target: level.id, offset: 0, value: 0 },
        top: { target: upper.id, offset: 0.5, value: 0.5 },
        ...(kind === 'stair' && { fromLevelId: level.id }),
      }
      const node = def.schema.parse({
        ...def.defaults(),
        parentId: owner.id,
        position: [2, 0, 1],
        ...ends,
      }) as AnyNode
      scene(upper, node)
      const at = { point: [5, 0, 4] as [number, number, number], view, moving: true, faces: true }
      const moved = place(node, at)
      expect(moved).toMatchObject({ valid: true, node: { position: [5, 0, 4], ...ends } })
      if (kind === 'elevator') return
      const other = place(node, { ...at, parentId: upper.id }).node as Record<string, unknown>
      expect(other).toMatchObject({ parentId: upper.id })
      expect(other.base).toBeUndefined()
      expect(other.top).toBeUndefined()
    })

test('a robot moved on a slab stays at the height it had over it', () => {
  const slab = SlabNode.parse({
    ...on,
    elevation: 0.4,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ],
  })
  scene(slab)
  const def = nodeRegistry.get('robot')!
  const fresh = def.schema.parse({ ...def.defaults(), ...on }) as AnyNode
  const put = (node: AnyNode, x: number, moving: boolean) => {
    const { nodes } = useScene.getState()
    const { feature } = pickAround({
      ...{ node, definition: placementOf(node), world: [x, 0.4, 2], storey: level.id, nodes },
      ...{ moving, plan: false, free: false },
    })
    return place(node, { host: slab, feature, point: [x, 0.4, 2], moving, faces: moving })
      .node as AnyNode & { position: number[]; surfaceBinding: { offset: number } }
  }
  const first = put(fresh, 1, false)
  expect(first.position[1]).toBeCloseTo(0.4)
  const { position, surfaceBinding } = put(first, 2, true)
  expect(position[0]).toBeCloseTo(2)
  expect(position[1]).toBeCloseTo(0.4)
  expect(surfaceBinding.offset).toBeCloseTo(first.surfaceBinding.offset)
})

test('on a countertop, something lines up with what stands on the same module', () => {
  const cabinet = CabinetNode.parse(on)
  const unit = CabinetModuleNode.parse({ parentId: cabinet.id })
  scene(cabinet, unit)
  const feature = `countertop:${unit.id}`
  const alignment = { candidates: [], magnetic: true }
  const top = { host: cabinet, feature, alignment }
  const first = place(box([0, 0, 0], 0.1), { ...top, point: [-0.1, 0.82, 0] })
  expect(first).toMatchObject({ valid: true })
  scene(cabinet, unit, first.node)
  const second = place(box([0, 0, 0], 0.1), { ...top, point: [0.15, 0.82, 0.02] })
  expect(second.valid).toBe(true)
  expect(second.guides?.length).toBeGreaterThan(0)
  expect((second.node as ItemNode).position[2]).toBeCloseTo((first.node as ItemNode).position[2])
})

for (const plan of [false, true])
  test(`a window dragged past the end of its wall goes to the wall in line with it (${plan ? '2d' : '3d'})`, () => {
    const wall = (from: number, to: number) =>
      WallNode.parse({ ...on, start: [from, 0], end: [to, 0], height: 3 })
    const [first, next] = [wall(0, 4), wall(4, 8)]
    const node = WindowNode.parse({
      parentId: first.id,
      wallId: first.id,
      position: [2, 1.5, 0],
      side: 'front',
    })
    const nodes = scene(first, next, node)
    const at = (x: number): Pointer => ({
      plan,
      world: [x, plan ? 0 : 1.5, 0],
      ...(!plan && { ray: { origin: [x, 1.5, 5], direction: [0, 0, -1] } }),
    })
    const definition = placementOf(node)
    const pick = (x: number) => () =>
      pickAround({
        ...{ node, definition, world: at(x).world, storey: level.id, nodes },
        ...{ moving: true, plan, free: false },
      })
    const grip = gripOn(node, definition, at(2), nodes, (world) => ({ point: world }))
    expect(grip.move(at(3), nodes, nodes[level.id], pick(3))!.host?.id).toBe(first.id)
    const landed = grip.move(at(6), nodes, nodes[level.id], pick(6))!
    expect(landed.host?.id).toBe(next.id)
    expect(landed.point[0]).toBeCloseTo(2)
  })

test('a top holds what stands over it, where nothing else does: Alt lets go of the room only', () => {
  const desk = table([30, 0, 0])
  const vase = box([0.2, 0.8, 0], 0.2, { parentId: desk.id })
  scene(desk, vase)
  const { nodes } = useScene.getState()
  const { feature } = pickAround({
    ...{ node: box([0, 0, 0]), definition: placementOf(vase), world: [30, 0.8, 0] },
    ...{ storey: level.id, nodes, moving: false, plan: false, free: false, seen: desk },
  })
  const put = (x: number, alt: boolean) => {
    const proposal = place(box([0, 0, 0]), { host: desk, feature, point: [x, 0.8, 0], alt })
    return proposal.valid && !(!alt && isOccupied(proposal.node, nodes))
  }
  expect(put(-0.2, false)).toBe(true)
  expect(put(0.25, false)).toBe(false)
  expect(put(0.25, true)).toBe(true)
  expect(put(4, false)).toBe(false)
  expect(put(4, true)).toBe(false)
})

test('a pointer move over a storey of 500 things reads them no more than over one of 20', () => {
  const reads = (count: number, plan: boolean) => {
    let read = 0
    const things = Array.from({ length: count }, (_, i) =>
      box([(i % 25) * 2, 0, Math.floor(i / 25) * 2]),
    )
    const wall = WallNode.parse({ ...on, start: [-2, -2], end: [60, -2], height: 3 })
    scene(wall, ...things)
    const nodes = editRecord(useScene.getState().nodes) as Record<string, AnyNode>
    for (const thing of things)
      nodes[thing.id] = new Proxy(nodes[thing.id]!, {
        get(target, key) {
          read++
          return Reflect.get(target, key)
        },
      })
    const node = box([0, 0, 0], 0.4)
    const definition = placementOf(node)
    const move = (x: number) => {
      const { host, feature, point } = pickAround({
        ...{ node, definition, world: [x, 0, 1], storey: level.id, nodes },
        ...{ moving: false, plan, free: false },
      })
      const { node: next } = place(node, { host, feature, point, view: plan ? '2d' : '3d' })
      isOccupied(next, nodes)
    }
    move(1)
    read = 0
    for (let x = 1; x < 5; x += 0.2) move(x)
    return read
  }
  for (const plan of [true, false]) {
    const few = reads(20, plan)
    expect(few).toBeGreaterThan(0)
    expect(reads(500, plan)).toBeLessThanOrEqual(3 * few)
  }
})

test('two things are in each other by their own corners, on a table as on the floor', () => {
  const board = table([0, 0, 0])
  for (const parentId of [level.id, board.id]) {
    const y = parentId === level.id ? 0 : 0.8
    const thing = (x: number, z: number, turned = 0) =>
      box([x, y, z], 0.4, { parentId, rotation: [0, turned, 0] } as Partial<AnyNode>)
    const stands = thing(-0.2, 0, Math.PI / 4)
    scene(...(parentId === level.id ? [stands] : [board, stands]))
    const { nodes } = useScene.getState()
    expect(isOccupied(thing(-0.2, 0, Math.PI / 4), nodes)).toBe(true)
    expect(isOccupied(thing(0.1, 0.05), nodes)).toBe(true)
    // Past its slanted side, though the boxes around both meet.
    expect(isOccupied(thing(0.2, 0.4), nodes)).toBe(false)
  }
})
