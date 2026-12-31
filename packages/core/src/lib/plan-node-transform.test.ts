import { describe, expect, test } from 'bun:test'
import { resolveNodeSurfacePose } from '../intent/surface-placement'
import { validateDrainage } from '../node-behaviors/roof-relations'
import type { Vec3 } from '../procedural-items/recipe'
import { transformPoint } from '../procedural-items/spatial'
import { nodeLevelFrame } from '../procedural-items/world-pose'
import {
  AnyNode,
  BuildingNode,
  DoorNode,
  DownspoutNode,
  DuctFittingNode,
  DuctSegmentNode,
  GutterNode,
  ItemNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SkylightNode,
  WallNode,
} from '../schema'
import { corePorts } from '../services/ports'
import { resolveGutterOutletById } from '../systems/roof/outlet-lookup'
import {
  type PlanTransformOp,
  transformClonedNodes,
  transformPlanPoint,
} from './plan-node-transform'

type Nodes = Record<string, AnyNode>
const record = (nodes: AnyNode[]): Nodes => Object.fromEntries(nodes.map((n) => [n.id, n]))

const MIRROR: PlanTransformOp = { kind: 'mirror', axis: 'x', axisCoord: 2 }
const MIRROR_Z: PlanTransformOp = { kind: 'mirror', axis: 'z', axisCoord: -1 }
const TURN: PlanTransformOp = { kind: 'rotate', angleDeg: 37, center: [1, 3] }
const CASES: [string, PlanTransformOp[]][] = [
  ['mirrored across x', [MIRROR]],
  ['mirrored across z', [MIRROR_Z]],
  ['turned', [TURN]],
  ['mirrored and turned', [MIRROR, TURN]],
  ['moved', [{ kind: 'translate', dx: 3, dz: -2 }]],
]

function taken([x, y, z]: readonly number[], ops: readonly PlanTransformOp[]): Vec3 {
  const [px, pz] = ops.reduce<[number, number]>((at, op) => transformPlanPoint(at, op), [x!, z!])
  return [px, y!, pz]
}

function expectAt(actual: readonly number[], expected: readonly number[]) {
  expect(actual).toHaveLength(expected.length)
  for (const [i, n] of actual.entries()) expect(n).toBeCloseTo(expected[i]!, 6)
}

/** The whole level copied: every node a fresh object, the level itself left where it is. */
function copy(source: Nodes, ops: PlanTransformOp[]): Nodes {
  const copies = structuredClone(Object.values(source))
  const context = record(copies.filter((n) => n.type === 'building' || n.type === 'level'))
  const content = copies.filter((n) => !context[n.id])
  transformClonedNodes(content, ops, context)
  return { ...context, ...record(content) }
}

function level(children: string[]) {
  return [
    BuildingNode.parse({ id: 'building_1', children: ['level_1'] }),
    LevelNode.parse({ id: 'level_1', parentId: 'building_1', level: 0, height: 3, children }),
  ]
}

function roof(): AnyNode[] {
  return [
    RoofNode.parse({
      id: 'roof_1',
      parentId: 'level_1',
      position: [4, 3, 1],
      rotation: 0.3,
      children: ['rseg_1'],
    }),
    RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: 'roof_1',
      partOf: { assemblyId: 'roof_1', partId: 'rseg_1' },
      roofType: 'hip',
      width: 8,
      depth: 6,
      pitch: 30,
      children: [],
    }),
  ]
}

const seated = <N extends AnyNode>(node: N, nodes: Nodes): N => {
  const bound = node as N & { surfaceBinding: Parameters<typeof resolveNodeSurfacePose>[1] }
  return { ...node, ...resolveNodeSurfacePose(node, bound.surfaceBinding, node.parentId, nodes) }
}

/** What the scene resolves a bound node to is where the copy says it stands. */
function expectResolved(node: AnyNode, nodes: Nodes) {
  const { surfaceBinding, surfaceRotation = 0 } = node as Parameters<typeof seated>[0] & {
    surfaceBinding: Parameters<typeof resolveNodeSurfacePose>[1]
    surfaceRotation?: number
  }
  const pose = resolveNodeSurfacePose(node, surfaceBinding, node.parentId, nodes, surfaceRotation)
  expectAt(pose.position, (node as unknown as { position: Vec3 }).position)
}

describe('a gutter with its downspout', () => {
  const eave = 'eave:+X'
  function drained(): Nodes {
    const base = record([...level(['roof_1']), ...roof()])
    const gutter = seated(
      GutterNode.parse({
        id: 'gutter_1',
        parentId: 'rseg_1',
        roofSegmentId: 'rseg_1',
        hostedBy: { hostId: 'rseg_1', surfaceId: eave, cutMode: 'none' },
        surfaceBinding: { target: 'rseg_1', feature: eave, u: 2, v: 0, offset: 0, pose: 'normal' },
        length: 3,
        endCapLeft: false,
        outlets: [{ id: 'low', offset: 1.1 }],
        links: [{ port: 'outlet:low', target: 'downspout_1', targetPort: 'top', mode: 'linked' }],
      }) as AnyNode,
      base,
    )
    const downspout = DownspoutNode.parse({
      id: 'downspout_1',
      parentId: 'rseg_1',
      hostedBy: { hostId: 'rseg_1', surfaceId: eave, cutMode: 'none' },
      links: [{ port: 'top', target: 'gutter_1', targetPort: 'outlet:low', mode: 'linked' }],
    })
    return { ...base, gutter_1: gutter, downspout_1: downspout }
  }
  const outletAt = (nodes: Nodes) => {
    const gutter = nodes.gutter_1 as GutterNode
    const outlet = resolveGutterOutletById(gutter, 'low')!
    return transformPoint(nodeLevelFrame(gutter.id, nodes), [outlet.x, outlet.y, outlet.z])
  }

  for (const [how, ops] of CASES)
    test(`${how}, drains at the same outlet, on the eave it hangs from`, () => {
      const source = drained()
      const copied = copy(source, ops)
      const gutter = copied.gutter_1 as GutterNode
      expectAt(outletAt(copied), taken(outletAt(source), ops))
      expectResolved(gutter, copied)
      for (const id of ['gutter_1', 'downspout_1'])
        validateDrainage(copied[id] as GutterNode, (key) => copied[key])
      const mirrored = ops.some((op) => op.kind === 'mirror')
      expect(gutter.surfaceBinding?.feature).toBe(mirrored ? 'eave:-X' : eave)
      expect([gutter.endCapLeft, gutter.endCapRight]).toEqual(
        mirrored ? [true, false] : [false, true],
      )
    })
})

describe('a duct run', () => {
  function run(): Nodes {
    const elbow = DuctFittingNode.parse({
      id: 'duct-fitting_1',
      parentId: 'level_1',
      fittingType: 'elbow',
      angle: 60,
      position: [2, 2.6, 1],
      rotation: [0.4, 0.7, -0.2],
    })
    const [inlet, outlet] = corePorts(elbow)!
    const away = (port: typeof inlet) =>
      port!.position.map((n, i) => n + 1.5 * port!.direction[i]!) as Vec3
    return record([
      ...level(['duct-fitting_1', 'duct-segment_1', 'duct-segment_2']),
      elbow,
      DuctSegmentNode.parse({
        id: 'duct-segment_1',
        parentId: 'level_1',
        path: [away(inlet), [...inlet!.position]],
      }),
      DuctSegmentNode.parse({
        id: 'duct-segment_2',
        parentId: 'level_1',
        path: [[...outlet!.position], away(outlet)],
      }),
    ])
  }

  for (const [how, ops] of CASES)
    test(`${how}, stays joined end to end`, () => {
      const source = run()
      const copied = copy(source, ops)
      for (const id of ['duct-fitting_1', 'duct-segment_1', 'duct-segment_2']) {
        const [was, now] = [source, copied].map((nodes) => corePorts(nodes[id]!)!)
        now!.forEach((port, i) => {
          expect(port.id).toBe(was![i]!.id)
          expectAt(port.position, taken(was![i]!.position, ops))
        })
      }
      const [inlet, outlet] = corePorts(copied['duct-fitting_1']!)!
      const [, into] = corePorts(copied['duct-segment_1']!)!
      const [from] = corePorts(copied['duct-segment_2']!)!
      expectAt(into!.position, inlet!.position)
      expectAt(from!.position, outlet!.position)
    })
})

describe('what is bound to a surface', () => {
  test('a picture on a mirrored wall hangs on its other face, tilted the other way', () => {
    const base = record([
      ...level(['wall_1']),
      WallNode.parse({
        id: 'wall_1',
        parentId: 'level_1',
        start: [0, 0],
        end: [6, 2],
        height: 3,
        children: ['item_1'],
      }),
    ])
    const item = ItemNode.parse({
      id: 'item_1',
      parentId: 'wall_1',
      asset: {
        id: 'picture',
        name: 'Picture',
        category: 'decor',
        thumbnail: '',
        src: '/picture.glb',
        attachTo: 'wall',
        dimensions: [1, 1, 0.1],
      },
      surfaceBinding: { target: 'wall_1', feature: 'a', u: 2, v: 1.5, offset: 0, pose: 'normal' },
      surfaceRotation: 0.2,
    })
    const pose = resolveNodeSurfacePose(item, item.surfaceBinding!, 'wall_1', base, 0.2)
    const source: Nodes = { ...base, item_1: { ...item, ...pose } as AnyNode }
    for (const [, ops] of CASES) {
      const copied = copy(source, ops)
      const hung = copied.item_1 as ItemNode
      const mirrored = ops.some((op) => op.kind === 'mirror')
      expect(hung.surfaceBinding?.feature).toBe(mirrored ? 'b' : 'a')
      expectResolved(hung, copied)
      // A corner of it, not only its middle, lands where the mirror or the turn puts it.
      const corner = (nodes: Nodes) =>
        transformPoint(
          nodeLevelFrame('item_1', nodes),
          [0.5, 0.4, 0].map((n, i) => n * (nodes.item_1 as ItemNode).scale[i]!) as Vec3,
        )
      expectAt(corner(copied), taken(corner(source), ops))
    }
  })

  test('a door or a grille of any shape goes with its wall to the other face of it', () => {
    const base = record([
      ...level(['wall_1']),
      WallNode.parse({ id: 'wall_1', parentId: 'level_1', start: [0, 0], end: [4, 1] }),
    ])
    for (const type of ['door', 'air-terminal'] as const) {
      const hung = AnyNode.parse({
        object: 'node',
        id: `${type}_1`,
        type,
        parentId: 'wall_1',
        containedIn: null,
        hostedBy: { hostId: 'wall_1', surfaceId: 'a', cutMode: 'through' },
        shapeSource: { kind: 'recipe', recipeId: 'pascal:framed-opening', version: 1 },
        position: [1, 1, 0.05],
        rotation: [0, 0.3, 0],
      })
      const source: Nodes = { ...base, [hung.id]: hung }
      for (const [, ops] of CASES) {
        const copied = copy(source, ops)
        const mirrored = ops.some((op) => op.kind === 'mirror')
        expectAt(
          nodeLevelFrame(hung.id, copied).position,
          taken(nodeLevelFrame(hung.id, source).position, ops),
        )
        const { hostedBy, position, rotation, ...rest } = copied[hung.id] as typeof hung & {
          hostedBy: { surfaceId: string }
        }
        expect(hostedBy.surfaceId).toBe(mirrored ? 'b' : 'a')
        const front = (nodes: Nodes) => transformPoint(nodeLevelFrame(hung.id, nodes), [0, 0, 0.5])
        expectAt(front(copied), taken(front(source), ops))
        // It has none of the hinges and slides a native door is mirrored by.
        const { hostedBy: _, position: __, rotation: ___, ...kept } = hung as typeof rest
        expect(rest).toEqual(kept)
      }
    }
  })

  test('a skylight mirrored on a roof that stays goes to the slope across the ridge', () => {
    const base = record([...level(['roof_1']), ...roof()])
    base.roof_1 = { ...base.roof_1, position: [2, 3, 1], rotation: 0 } as AnyNode
    const skylight = seated(
      SkylightNode.parse({
        id: 'skylight_1',
        parentId: 'rseg_1',
        roofSegmentId: 'rseg_1',
        surfaceBinding: {
          target: 'rseg_1',
          feature: 'slope:right',
          u: 3,
          v: 0.2,
          offset: 0,
          pose: 'normal',
        },
        surfaceNormal: [0.5, Math.sqrt(0.75), 0],
      }),
      base,
    )
    const copied = structuredClone(skylight)
    transformClonedNodes([copied], [MIRROR], { ...base, skylight_1: skylight })
    const { surfaceBinding } = copied as SkylightNode
    expect(surfaceBinding).toMatchObject({ target: 'rseg_1', feature: 'slope:left' })
    expect(surfaceBinding!.u).toBeCloseTo(-3, 6)
    expect(surfaceBinding!.v).toBeCloseTo(0.2, 6)
    const [x, y, z] = skylight.surfaceNormal!
    expectAt((copied as SkylightNode).surfaceNormal!, [-x, y, z])
    expectResolved(copied, base)
  })
})

test('mirroring a wall swaps its door hinges and leaves a centered handle in the middle', () => {
  const mirrored = (handleSide: DoorNode['handleSide']) => {
    const wall = WallNode.parse({ id: 'wall_m', start: [0, 0], end: [4, 0], children: ['door_m'] })
    const door = DoorNode.parse({
      id: 'door_m',
      parentId: wall.id,
      wallId: wall.id,
      position: [2, 1.05, 0],
      hingesSide: 'left',
      handleSide,
    })
    const cloned: AnyNode[] = [wall, door]
    transformClonedNodes(cloned, [{ kind: 'mirror', axis: 'x', axisCoord: 0 }])
    return cloned[1] as DoorNode
  }
  expect(mirrored('right')).toMatchObject({ hingesSide: 'right', handleSide: 'left' })
  expect(mirrored('center')).toMatchObject({ hingesSide: 'right', handleSide: 'center' })
})
