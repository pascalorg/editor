import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  buildRoofSegmentCoveringTriangles,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  roofSegmentFrame,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Vector3 } from 'three'
import { onlyKinds } from '../../lib/__tests__/viewer-kinds'
import { isUnderRainRoof } from '../../lib/daylight/rain-shelter'
import {
  collectSegmentRainRoofs,
  collectStructuralRainRoofs,
  decomposePolygonToShelterBoxes,
  RainRoofs,
  roomRoof,
} from './rain-structural-roofs'

let restoreKinds = () => {}
beforeAll(() => {
  // A flat lid, 3.6 m over the floor of its level.
  const lid = ({ polygon }: any) => ({ outline: polygon, low: 3.6, high: 3.6 })
  // A pitched piece that covers what core builds of it.
  const rainCover = (segment: any, nodes: any) => {
    const roof = nodes[segment.parentId]
    const { localToLevel } = roofSegmentFrame(roof, segment)
    return buildRoofSegmentCoveringTriangles(roof, segment, nodes).flatMap(({ vertices }) =>
      vertices.map(localToLevel),
    )
  }
  restoreKinds = onlyKinds({ ceiling: { rainShelter: lid }, 'roof-segment': { rainCover } })
})
afterAll(() => restoreKinds())

describe('structural rain roofs shelter tall atriums and interiors from frame 1', () => {
  test('non-rectangular roof and slab with courtyard hole never falsely shelter outside corners or hole', () => {
    const outer: [number, number][] = [
      [-20, -20],
      [20, -20],
      [20, 20],
      [-20, 20],
    ]
    const hole: [number, number][] = [
      [-6, -6],
      [6, -6],
      [6, 6],
      [-6, 6],
    ]
    const boxes = decomposePolygonToShelterBoxes(outer, [hole], 10, 10.4)
    expect(boxes.length).toBeGreaterThan(0)
    const coversPoint = (x: number, z: number) =>
      boxes.some((b) => x >= b.min.x && x <= b.max.x && z >= b.min.z && z <= b.max.z)
    // Inside the solid wings around the courtyard -> sheltered.
    expect(coversPoint(-14, 0)).toBe(true)
    expect(coversPoint(14, 0)).toBe(true)
    expect(coversPoint(0, -14)).toBe(true)
    // Inside the open courtyard hole -> NOT sheltered.
    expect(coversPoint(0, 0)).toBe(false)
    // Outside the building -> NOT sheltered.
    expect(coversPoint(25, 0)).toBe(false)
  })

  test('an enclosed room is a roof of its own, up to its slanted walls, but for its patio', () => {
    const polygon: [number, number][] = [
      [-7, 0],
      [0, -9],
      [8, 1],
      [1, 7],
    ]
    const patio: [number, number][] = [
      [-1, -2],
      [2, -2],
      [2, 1],
      [-1, 1],
    ]
    const room = { enclosed: true, ceilingY: 2.7, zone: { polygon, holes: [patio] } }
    const { x, z, width, heights } = roomRoof(room)!
    const roof = (px: number, pz: number) =>
      heights[(Math.floor(pz * 2) - z) * width + Math.floor(px * 2) - x]!
    // From the middle to each corner and side, up to the foot of the wall.
    for (const [i, [cx, cz]] of polygon.entries()) {
      const [nx, nz] = polygon[(i + 1) % 4]!
      for (const [tx, tz] of [
        [cx, cz],
        [(cx + nx) / 2, (cz + nz) / 2],
      ] as const)
        for (const near of [0.6, 0.8, 0.97]) expect(roof(tx * near, tz * near)).toBeCloseTo(2.7, 5)
      // Rain falls a metre out of it.
      const [mx, mz] = [(cx + nx) / 2, (cz + nz) / 2]
      const out = 1 + 1.2 / Math.hypot(mx, mz)
      const [ox, oz] = [mx * out, mz * out]
      const row = Math.floor(oz * 2) - z
      const column = Math.floor(ox * 2) - x
      if (row >= 0 && column >= 0 && column < width) expect(roof(ox, oz) || -1e4).toBe(-1e4)
    }
    expect(roof(0.5, -0.5)).toBe(-1e4)
    expect(roomRoof({ ...room, enclosed: false })).toBeNull()
  })

  test('collectStructuralRainRoofs places what a kind says keeps the rain off, a ceiling and a plate of a plugin, in world space', () => {
    const nodes = {
      b1: {
        id: 'b1',
        type: 'building',
        position: [10, 36, -5],
        rotation: [0, 0, 0],
        children: ['l0'],
      },
      l0: {
        id: 'l0',
        type: 'level',
        parentId: 'b1',
        level: 0,
        height: 3.6,
        children: ['c0', 'r0'],
      },
      c0: {
        id: 'c0',
        type: 'ceiling',
        parentId: 'l0',
        polygon: [
          [-5, -5],
          [5, -5],
          [5, 5],
          [-5, 5],
        ],
      },
      r0: {
        id: 'r0',
        type: 'plugin:awning',
        parentId: 'l0',
        elevation: 4,
        polygon: [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
        ],
      },
    } as unknown as Parameters<typeof collectStructuralRainRoofs>[0]
    const restore = nodeRegistry._snapshot()
    nodeRegistry._register({
      kind: 'plugin:awning',
      schemaVersion: 1,
      capabilities: {},
      extensions: {
        'pascal:viewer': {
          rainShelter: ({ polygon, elevation }: any) => ({
            outline: polygon,
            low: elevation,
            high: elevation + 0.2,
          }),
        },
      },
    } as never)
    const roofs = collectStructuralRainRoofs(nodes)
    restore()
    expect(roofs.length).toBe(2)
    // World X should be shifted by building.position[0] = 10, world Y by 36.
    expect(roofs[0]!.min.x).toBeCloseTo(5, 3)
    expect(roofs[0]!.max.x).toBeCloseTo(15, 3)
    expect(roofs[0]!.min.y).toBeGreaterThan(39)
  })

  const storey = (children: Record<string, any>[]) =>
    Object.fromEntries(
      [
        { id: 'b1', type: 'building', position: [0, 10, 0], rotation: [0, 0, 0], children: ['l0'] },
        {
          ...{ id: 'l0', type: 'level', parentId: 'b1', level: 0, height: 3.6 },
          children: children.map(({ id }) => id),
        },
        ...children.map((child) => ({ parentId: 'l0', ...child })),
      ].map((node) => [node.id, node]),
    ) as unknown as Parameters<typeof collectStructuralRainRoofs>[0]
  const square = [
    [-5, -5],
    [5, -5],
    [5, 5],
    [-5, 5],
  ]

  test('a kind that registers late is a roof from then on, over the very same document', () => {
    const nodes = storey([{ id: 'a0', type: 'plugin:awning' }])
    const before = useScene.getState()
    const restore = nodeRegistry._snapshot()
    useScene.setState({ nodes: nodes as never })
    const [roofs, under] = [new RainRoofs(), new Vector3(0, 12, 0)]
    roofs.place(under)
    expect(isUnderRainRoof(under)).toBe(false)
    nodeRegistry._register({
      kind: 'plugin:awning',
      schemaVersion: 1,
      capabilities: {},
      extensions: {
        'pascal:viewer': { rainShelter: () => ({ outline: square, low: 3, high: 3.2 }) },
      },
    } as never)
    roofs.place(under)
    expect(isUnderRainRoof(under)).toBe(true)
    restore()
    useScene.setState(before, true)
  })

  test('a sloped face that another kind gives a roof is one, along its slope', () => {
    const restore = nodeRegistry._snapshot()
    nodeRegistry._register({
      kind: 'plugin:roof-face',
      schemaVersion: 1,
      capabilities: {
        roofs: { outline: () => square, heightAt: (_: unknown, x: number) => 5 + x * 0.4 },
      },
    } as never)
    const [patch, ...more] = collectSegmentRainRoofs(
      storey([{ id: 'f0', type: 'plugin:roof-face' }]),
    )
    restore()
    expect(more).toHaveLength(0)
    const { x, z, width, heights } = patch!
    const at = (px: number) => heights[(0 - z) * width + Math.floor(px * 2) - x]!
    expect(at(-4)).toBeLessThan(at(4))
    for (const px of [-4, 0, 4]) expect(Math.abs(at(px) - (15 + px * 0.4))).toBeLessThan(0.6)
  })

  test('a face stands where the roof that holds it does, and a cover in the metres of its level', () => {
    const turn = 0.5
    const wing = [
      [2, -1],
      [8, -1],
      [8, 1],
      [2, 1],
    ]
    const level = [
      [2, 5, -1],
      [8, 5, -1],
      [8, 5, 1],
    ] as const
    const restore = onlyKinds(
      { 'plugin:roof-face': {}, 'plugin:canopy': { rainCover: () => level } },
      { 'plugin:roof-face': { roofs: { outline: () => wing, heightAt: () => 1 } } },
    )
    const collect = (roof: object) =>
      collectSegmentRainRoofs(
        storey([
          {
            ...{ id: 'roof_a', type: 'roof', children: ['f0', 'k0'] },
            ...{ position: [1, 4, -2], rotation: turn, ...roof },
          },
          { id: 'f0', type: 'plugin:roof-face', parentId: 'roof_a' },
          { id: 'k0', type: 'plugin:canopy', parentId: 'roof_a' },
        ]),
      )
    const [face, cover, ...more] = collect({})
    const hidden = collect({ visible: false })
    restore()
    expect(more).toHaveLength(0)
    expect(hidden).toHaveLength(0)
    const at = ({ x, z, width, heights }: typeof face & object, px: number, pz: number) =>
      heights[(Math.floor(pz * 2) - z) * width + Math.floor(px * 2) - x]
    // The middle of the wing, 5 m out along the roof, which is turned about its own place.
    expect(at(face!, 1 + 5 * Math.cos(turn), -2 - 5 * Math.sin(turn))).toBeCloseTo(15, 5)
    expect(at(cover!, 6, -0.5)).toBeCloseTo(15, 5)
  })
})

type Nodes = Parameters<typeof collectSegmentRainRoofs>[0]
const TURN = { building: 0.5, roof: -0.2, segment: 0.35 }
/** A segment on a roof on the upper floor of a building, each of them moved and turned. */
function roofed(shape: Record<string, unknown>, hidden?: 'roof' | 'segment') {
  const segment = RoofSegmentNode.parse({
    id: 'rseg_a',
    parentId: 'roof_a',
    position: [6, 0.5, -3],
    rotation: TURN.segment,
    visible: hidden !== 'segment',
    ...shape,
  })
  const roof = RoofNode.parse({
    id: 'roof_a',
    parentId: 'level_b',
    position: [-4, 3, 7],
    rotation: TURN.roof,
    visible: hidden !== 'roof',
    children: ['rseg_a'],
  })
  const level = (id: string, index: number, children: string[] = []) => ({
    ...{ id, type: 'level', parentId: 'building_a', level: index, height: 4, children },
  })
  const nodes = {
    building_a: {
      id: 'building_a',
      type: 'building',
      position: [30, 2, -12],
      rotation: [0, TURN.building, 0],
      children: ['level_a', 'level_b'],
    },
    level_a: level('level_a', 0),
    level_b: level('level_b', 1, ['roof_a']),
    roof_a: roof,
    rseg_a: segment,
  } as unknown as Nodes
  // Placed by hand, not by what the code under test places it with.
  const turn = (angle: number, x: number, z: number) => [
    x * Math.cos(angle) + z * Math.sin(angle),
    z * Math.cos(angle) - x * Math.sin(angle),
  ]
  const world = (x: number, y: number, z: number) => {
    const [ax, az] = turn(TURN.segment, x, z)
    const [bx, bz] = turn(TURN.roof, ax! + 6, az! - 3)
    const [cx, cz] = turn(TURN.building, bx! - 4, bz! + 7)
    // Its building, the storey below, the roof and the segment lift it.
    return new Vector3(cx! + 30, y + 2 + 4 + 3 + 0.5, cz! - 12)
  }
  return { nodes, world }
}
/** The first frame in the rain: the document is there, and none of its models. */
const firstFrame = (nodes: Nodes, eye = new Vector3()) => {
  useScene.setState({ nodes: nodes as never })
  expect(sceneRegistry.nodes.size).toBe(0)
  new RainRoofs().place(eye)
}

const { nodes: untouched } = useScene.getState()

describe('roof segments keep the rain off from the first frame', () => {
  afterEach(() => useScene.setState({ nodes: untouched }))

  const size = { width: 24, depth: 14, wallHeight: 1, overhang: 0.3 }
  const inside = [
    [0, 0],
    [-11, 0],
    [11, 0],
    [0, -6],
    [0, 6],
    [-11, -6],
    [11, 6],
  ] as const
  const outside = [
    [-13.5, 0],
    [13.5, 0],
    [0, -8.5],
    [0, 8.5],
    [-13.5, -8.5],
    [13.5, 8.5],
  ] as const

  for (const roofType of ['gable', 'hip', 'shed', 'gambrel', 'dutch', 'mansard', 'flat', 'barrel'])
    test(`a ${roofType} roof, in its place, over all of what is under it and nothing beside`, () => {
      const { nodes, world } = roofed({ ...size, roofType, pitch: 45 })
      firstFrame(nodes)
      for (const [x, z] of inside)
        for (const y of [0, -7]) expect(isUnderRainRoof(world(x, y, z))).toBe(true)
      for (const [x, z] of outside)
        for (const y of [0, -7]) expect(isUnderRainRoof(world(x, y, z))).toBe(false)
    })

  test('a conical one, and a sector of it', () => {
    const cone = { ...size, width: 16, depth: 16, roofType: 'conical', pitch: 40 }
    const { nodes, world } = roofed(cone)
    firstFrame(nodes)
    for (let turn = 0; turn < 6.2; turn += 0.4) {
      const at = (out: number) => world(out * Math.cos(turn), 0, out * Math.sin(turn))
      expect(isUnderRainRoof(at(7.4))).toBe(true)
      expect(isUnderRainRoof(at(9.4))).toBe(false)
    }
    const half = roofed({ ...cone, conicalStartAngle: 0, conicalSweepAngle: Math.PI })
    firstFrame(half.nodes)
    expect(isUnderRainRoof(half.world(0, 0, 5))).toBe(true)
    expect(isUnderRainRoof(half.world(0, 0, -5))).toBe(false)
  })

  test('the roof itself is wet from eave to ridge, and its attic is dry up to the ridge', () => {
    const { nodes, world } = roofed({ ...size, roofType: 'gable', pitch: 45 })
    firstFrame(nodes)
    for (const z of [-6, -4, -2, 0, 2, 4, 6]) {
      const slope = 1 + 7 - Math.abs(z)
      expect(isUnderRainRoof(world(0, slope + 0.35, z))).toBe(false)
      expect(isUnderRainRoof(world(0, slope - 1.2, z))).toBe(true)
    }
  })

  test('nothing where a roof is hidden or trimmed off', () => {
    const gable = { ...size, roofType: 'gable', pitch: 45 }
    for (const hidden of ['roof', 'segment'] as const)
      expect(collectSegmentRainRoofs(roofed(gable, hidden).nodes)).toHaveLength(0)
    const { nodes, world } = roofed({ ...gable, trim: { right: 8 } })
    firstFrame(nodes)
    expect(isUnderRainRoof(world(2, 0, 0))).toBe(true)
    expect(isUnderRainRoof(world(6, 0, 0))).toBe(false)
  })

  test('a cathedral of 160 m, from the square in front of it', () => {
    const { nodes, world } = roofed({ ...size, width: 160, roofType: 'gable', pitch: 50 })
    firstFrame(nodes, world(-110, -7, 0))
    for (const x of [-79, -40, 0, 40, 79]) {
      expect(isUnderRainRoof(world(x, -7, 0))).toBe(true)
      expect(isUnderRainRoof(world(x, -7, 8.5))).toBe(false)
    }
    expect(isUnderRainRoof(world(82, -7, 0))).toBe(false)
  })
})
