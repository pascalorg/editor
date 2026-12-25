import { expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { FAMILY_VERSIONS } from '../ingress/family-versions'
import { normalizeScene } from '../ingress/normalize-scene'
import { worldPoses } from '../procedural-items/world-pose'
import { cloneNodesInto } from '../registry/subtree'
import {
  type AnyNode,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  ClassElementNode,
  LevelNode,
  RoofSegmentNode,
  ShelfNode,
} from '../schema'
import { positionCopiedNode } from './copy'
import { intentReader, resolveAll, settleIntentGraph } from './graph'
import { resolveIntent, wouldCycle } from './resolver'
import { evaluateSurface, surfaceFeatures } from './surface-charts'

const local = { origin: 'local', history: 'record' } as const
const pump = (id: string, parentId: string, target: string) =>
  ClassElementNode.parse({
    id,
    type: 'pump',
    parentId,
    containedIn: 'level_a',
    ...(parentId !== 'level_a'
      ? { hostedBy: { hostId: parentId, surfaceId: 'top', cutMode: 'none' } }
      : {}),
    surfaceBinding: { target, feature: 'board:board-1', u: 0, v: 0, pose: 'normal' },
  })
function scene() {
  const building = BuildingNode.parse({ id: 'building_a' })
  const level = LevelNode.parse({ id: 'level_a', parentId: building.id })
  const host = ShelfNode.parse({ id: 'shelf_host', parentId: level.id })
  const carrier = ShelfNode.parse({ id: 'shelf_carrier', parentId: level.id })
  const follower = pump('pump_follower', carrier.id, host.id)
  const nodes = Object.fromEntries([building, level, host, carrier, follower].map((n) => [n.id, n]))
  return { nodes, building, level, host, carrier, follower }
}
test('roof tier names follow face elevation across slope-ratio changes and frames face downhill', () => {
  for (const [roofType, field] of [
    ['dutch', 'dutchHipHeightRatio'],
    ['gambrel', 'gambrelLowerHeightRatio'],
    ['mansard', 'mansardSteepHeightRatio'],
  ] as const)
    for (const ratio of [0.25, 0.5, 0.75]) {
      const roof = RoofSegmentNode.parse({ roofType, [field]: ratio, pitch: 30 })
      for (const feature of surfaceFeatures(roof).filter((f) => f.endsWith(':lower'))) {
        const lower = evaluateSurface(roof, feature, 0, 0)
        expect(lower.axes[2][1]).toBeLessThanOrEqual(0)
        const side = feature.split(':')[1]
        const u = side === 'left' ? -roof.width / 2 : side === 'right' ? roof.width / 2 : 0
        const v = side === 'back' ? -roof.depth / 2 : side === 'front' ? roof.depth / 2 : 0
        expect(evaluateSurface(roof, feature, u, v).position[1]).toBeCloseTo(roof.wallHeight)
      }
    }
  const roof = RoofSegmentNode.parse({ roofType: 'gable', pitch: 30 })
  expect(evaluateSurface(roof, 'slope:front', 0, 1).axes[2][1]).toBeLessThan(0)
})
test('moving a follower ancestor preserves its world surface location', () => {
  const { nodes, carrier, follower } = scene()
  const before = resolveAll(nodes)
  const world = worldPoses(before, { explicitParents: true, builtinOnly: true }).pose(
    follower.id,
  )!.position
  const after = settleIntentGraph(
    before,
    { ...before, [carrier.id]: { ...carrier, position: [3, 0, 0] } },
    [carrier.id],
  ).nodes
  expect(
    worldPoses(after, { explicitParents: true, builtinOnly: true }).pose(follower.id)!.position,
  ).toEqual(world)
})
test('parent edges reject binding cycles', () => {
  const { nodes, carrier, follower } = scene()
  expect(wouldCycle((id) => nodes[id], carrier.id, follower.id)).toBe(true)
})
test('resolution visits bound ancestors before their dependents even with reversed insertion order', () => {
  const { nodes, host, carrier, follower } = scene()
  const boundCarrier = {
    ...carrier,
    surfaceBinding: {
      target: host.id,
      feature: 'board:board-1',
      u: 2,
      v: 0,
      offset: 0,
      pose: 'normal' as const,
    },
  }
  const records = { [follower.id]: follower, ...nodes, [carrier.id]: boundCarrier }
  const before = resolveAll(records)
  const after = settleIntentGraph(before, { ...before, [host.id]: { ...host, height: 3 } }, [
    host.id,
  ]).nodes
  const actual = worldPoses(after, { explicitParents: true, builtinOnly: true }).pose(
    follower.id,
  )!.position
  const target = worldPoses(after, { explicitParents: true, builtinOnly: true }).pose(
    host.id,
  )!.position
  expect(actual[1] - target[1]).toBeCloseTo(3 / host.rows + host.thickness)
})
test('ancestor edits never read populated child arrays during resolution', () => {
  const { nodes, level, building, host } = scene()
  const reader = intentReader(nodes)
  const originalGet = reader.get
  reader.get = (id) => {
    const n = originalGet(id)
    return n && [level.id, building.id, host.id].includes(id as never)
      ? new Proxy(n, {
          get(target, key) {
            if (key === 'children')
              return new Proxy(target.children, {
                get(children, member) {
                  if (
                    member === Symbol.iterator ||
                    ['flatMap', 'map', 'forEach'].includes(String(member))
                  )
                    throw new Error('subtree scan')
                  return Reflect.get(children, member)
                },
              })
            return Reflect.get(target, key)
          },
        })
      : n
  }
  resolveIntent(reader, [building.id])
})
test('countertop module identities survive deleting a neighbour', () => {
  const doc = new SceneDocument()
  const { building, level } = scene()
  const cabinet = CabinetNode.parse({ parentId: level.id, withCountertop: true })
  const first = CabinetModuleNode.parse({ parentId: cabinet.id })
  const second = CabinetModuleNode.parse({ parentId: cabinet.id, position: [first.width, 0, 0] })
  const book = pump('pump_counter', level.id, cabinet.id)
  book.surfaceBinding!.feature = `countertop:${second.id}`
  doc.transact(local, (tx) =>
    tx.createNodes([building, level, cabinet, first, second, book].map((node) => ({ node }))),
  )
  doc.transact(local, (tx) => tx.deleteNode(first.id))
  expect((doc.get(book.id) as typeof book).surfaceBinding?.feature).toBe(`countertop:${second.id}`)
  doc.transact(local, (tx) => tx.updateNode(second.id, { carcassHeight: 1.3 }))
  expect((doc.get(book.id) as typeof book).position[1]).toBeCloseTo(
    1.3 + cabinet.countertopThickness,
  )
})
test('copying against an unavailable chart freezes instead of throwing', () => {
  const { nodes, follower } = scene()
  follower.surfaceBinding!.feature = 'board:missing'
  expect(() => positionCopiedNode(follower, [1, 2, 3], (id) => nodes[id])).not.toThrow()
  expect(follower.surfaceBinding).toBeUndefined()
  expect(follower.position).toEqual([1, 2, 3])
})
test('built-in-only frames retain unknown plugin stored placement', () => {
  const plugin = {
    id: 'custom_a',
    type: 'custom',
    parentId: null,
    position: [1, 2, 3],
    rotation: [0, 0, 0],
  } as unknown as AnyNode
  expect(
    worldPoses({ [plugin.id]: plugin }, { builtinOnly: true, explicitParents: true }).pose(
      plugin.id,
    )?.position,
  ).toEqual([1, 2, 3])
})
test('freezing a surface binding removes its authored surface turn', () => {
  const { nodes, follower, host } = scene()
  const before = resolveAll({ ...nodes, [follower.id]: { ...follower, surfaceRotation: 0.7 } })
  const after = { ...before }
  delete after[host.id]
  expect(settleIntentGraph(before, after, [host.id]).nodes[follower.id]).not.toHaveProperty(
    'surfaceRotation',
  )
})

test('subtree copies displace external bindings once and preserve internal charts', () => {
  for (const internal of [false, true]) {
    const { nodes, building, level, host, carrier } = scene()
    const follower = ShelfNode.parse({
      id: 'shelf_copy',
      parentId: carrier.id,
      surfaceBinding: { target: host.id, feature: 'board:board-1', u: 1, v: 1, pose: 'normal' },
    })
    carrier.children = [follower.id, ...(internal ? [host.id] : [])]
    if (internal) host.parentId = carrier.id
    const before = resolveAll({ ...nodes, [follower.id]: follower })
    const items = [
      before[carrier.id]!,
      before[follower.id]!,
      ...(internal ? [before[host.id]!] : []),
    ]
    const result = cloneNodesInto(
      items,
      { rootId: carrier.id, parentId: level.id, position: [4, 0, 0] },
      (id) => before[id],
    )
    const copied = resolveAll({
      ...before,
      ...Object.fromEntries(result.nodes.map((n) => [n.id, n])),
    })
    const poses = worldPoses(copied, { builtinOnly: true, explicitParents: true })
    const a = poses.pose(follower.id)!.position
    const b = poses.pose(result.idMap.get(follower.id)!)!.position
    expect(b[0] - a[0]).toBeCloseTo(4)
    expect(b[1]).toBeCloseTo(a[1])
    expect(
      (copied[result.idMap.get(follower.id)!] as typeof follower).surfaceBinding?.u,
    ).toBeCloseTo(internal ? 1 : 5)
  }
})
test('quarantining a countertop module also quarantines its referenced follower', () => {
  const { building, level } = scene()
  const cabinet = CabinetNode.parse({ parentId: level.id, withCountertop: true })
  const module = CabinetModuleNode.parse({ parentId: cabinet.id })
  const follower = pump('pump_quarantine', level.id, cabinet.id)
  follower.surfaceBinding!.feature = `countertop:${module.id}`
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNodes([building, level, cabinet, module, follower].map((node) => ({ node }))),
  )
  const snapshot = doc.snapshot()
  const result = normalizeScene(
    { ...snapshot, nodes: { ...snapshot.nodes, [module.id]: { ...module, width: 'bad' } } },
    {
      strict: false,
      versions: { ...FAMILY_VERSIONS, 'cabinet-module': FAMILY_VERSIONS['cabinet-module'] + 1 },
      upgraders: [
        {
          kind: 'cabinet-module',
          from: FAMILY_VERSIONS['cabinet-module'],
          to: FAMILY_VERSIONS['cabinet-module'] + 1,
          upgrade: (node) => node,
        },
      ],
    },
  )
  expect(result.scene.nodes[module.id]).toBeUndefined()
  expect(result.scene.nodes[follower.id]).toBeUndefined()
  expect(result.scene.quarantine?.nodes[follower.id]).toBeDefined()
})

test('a free element copied with its host keeps its chart without double displacement', () => {
  const { nodes, building, level, host } = scene()
  const follower = pump('pump_copy_free', level.id, host.id)
  follower.surfaceBinding!.u = 1
  building.children = [level.id]
  level.children = [host.id, follower.id]
  const before = resolveAll({ ...nodes, [follower.id]: follower })
  const result = cloneNodesInto(
    [before[building.id]!, before[level.id]!, before[host.id]!, before[follower.id]!],
    { rootId: building.id, position: [4, 0, 0] },
    (id) => before[id],
  )
  const after = resolveAll({ ...before, ...Object.fromEntries(result.nodes.map((n) => [n.id, n])) })
  const copy = after[result.idMap.get(follower.id)!] as typeof follower
  const poses = worldPoses(after, { builtinOnly: true, explicitParents: true })
  expect(copy.surfaceBinding?.u).toBe(1)
  expect(poses.pose(copy.id)!.position[0] - poses.pose(follower.id)!.position[0]).toBeCloseTo(4)
})
