import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CeilingNode,
  DoorNode,
  LevelNode,
  SlabNode,
  WallNode,
} from '@pascal-app/core'
import { usageShapes } from '@pascal-app/core/usage-field'
import { Color, Vector3 } from 'three'
import { onlyKinds } from '../__tests__/viewer-kinds'
import type { SolidPlate } from '../viewer-contribution'
import {
  BOX_CATEGORY_PROP,
  BOX_CATEGORY_STAIR,
  BOX_CATEGORY_STRUCTURAL,
  BOX_FLAG_POOL,
  extractRawBoxes,
  type KindReadings,
  RAW_BOX_STRIDE,
} from './ultra-sdf-extract'
import { readKinds } from './ultra-sdf-kinds'
import { AsyncSdfProducer } from './ultra-sdf-producer'
import {
  buildSdfSpatialIndex,
  CELL_NEAR,
  clipCenter,
  DEADZONE_NEAR,
  extractBoxes,
  MAX_BOXES_FAR,
  MAX_BOXES_NEAR,
  MAX_LAMPS,
  MAX_PORTALS,
  MAX_STAIR_PROPS,
  packBoxesFar,
  packBoxesNear,
  packLamps,
  packPortals,
  type SdfBox,
  STRUCTURAL_QUOTA_RATIO,
} from './ultra-sdf-scene'

/** A plate that says of itself what it is, but for its outline. */
const solidPlate = (node: AnyNode): SolidPlate => {
  const { polygon, holes, plate } = node as unknown as Record<string, any>
  return { outline: polygon, holes, ...plate }
}
const PLATES: Record<string, Omit<SolidPlate, 'outline'>> = {
  slab_s: { low: -0.25, high: 0.05, face: 'top', floor: true },
  ceiling_c: { low: 2.4, high: 2.4, face: 'bottom' },
}
let restoreKinds = () => {}
beforeAll(() => {
  restoreKinds = onlyKinds({ slab: { solidPlate }, ceiling: { solidPlate } })
})
afterAll(() => restoreKinds())

const nodes = Object.fromEntries(
  [
    BuildingNode.parse({
      id: 'building_b',
      children: ['level_1'],
      position: [10, 2, 4],
      rotation: [0, Math.PI / 2, 0],
    }),
    LevelNode.parse({ id: 'level_1', parentId: 'building_b', level: 0, children: [] }),
    WallNode.parse({
      id: 'wall_w',
      parentId: 'level_1',
      start: [0, 0],
      end: [6, 0],
      thickness: 0.14,
      children: ['door_d'],
    }),
    DoorNode.parse({
      id: 'door_d',
      parentId: 'wall_w',
      wallId: 'wall_w',
      position: [3, 1.05, 0],
      width: 1,
      height: 2.1,
    }),
    SlabNode.parse({
      id: 'slab_s',
      parentId: 'level_1',
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
      holes: [
        [
          [2, 2],
          [4, 2],
          [4, 4],
          [2, 4],
        ],
      ],
      elevation: 0.05,
    }),
    CeilingNode.parse({
      id: 'ceiling_c',
      parentId: 'level_1',
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
      height: 2.4,
    }),
  ].map((node: AnyNode) => [node.id, { ...node, plate: PLATES[node.id] }]),
)

test('usageShapes door cut, header, slab shaft and ceiling survive rotated building placement and strip merge', () => {
  const raw = extractRawBoxes(nodes, readKinds(nodes))
  expect(raw.rawStripCount).toBeGreaterThanOrEqual(raw.boxCount)
  const boxes = extractBoxes(nodes)
  const walls = usageShapes(nodes).levels[0]!.prisms.filter((p) => p.kind === 'wall')
  expect(walls).toHaveLength(3)
  expect(boxes.filter((b) => b.id === 'wall_w')).toHaveLength(walls.length)
  const contains = (id: string, x: number, y: number, z: number) =>
    boxes.some((b) => {
      const dx = x - b.center.x
      const dz = z - b.center.z
      return (
        b.id === id &&
        Math.abs(y - b.center.y) <= b.extent.y &&
        Math.abs(dx * b.cos + dz * b.sin) <= b.extent.x &&
        Math.abs(dz * b.cos - dx * b.sin) <= b.extent.z
      )
    })
  expect(contains('wall_w', 10, 3, 1)).toBe(false)
  expect(contains('wall_w', 10, 4.27, 1)).toBe(true)
  expect(contains('wall_w', 10, 3, 3)).toBe(true)
  expect(contains('wall_w', 10.1, 3, 3)).toBe(false)
  expect(contains('slab_s', 13, 2, 1)).toBe(false)
  expect(contains('slab_s', 11, 2, 1)).toBe(true)
  expect(contains('ceiling_c', 13, 4.45, 1)).toBe(true)
})

test('a plate is as thick as its kind says, and one cell of the field at the least', () => {
  const spanOf = (id: string, plate: object) => {
    const changed = { ...nodes, [id]: { ...nodes[id]!, plate: { ...PLATES[id]!, ...plate } } }
    const { data, nodeIds } = extractRawBoxes(changed as never, readKinds(changed as never))
    const at = nodeIds.indexOf(id) * RAW_BOX_STRIDE
    if (at < 0) return null
    // The building stands 2 m up.
    return [data[at + 1]! - data[at + 5]! - 2, data[at + 1]! + data[at + 5]! - 2, data[at + 9]!]
  }
  const near = (...values: number[]) => values.map((value) => expect.closeTo(value, 5))
  expect(spanOf('slab_s', {})).toEqual(near(-0.25, 0.05, 0))
  expect(spanOf('slab_s', { low: 0 })).toEqual(near(0.05 - CELL_NEAR, 0.05, 0))
  expect(spanOf('ceiling_c', {})).toEqual(near(2.4, 2.4 + CELL_NEAR, 0))
  expect(spanOf('ceiling_c', { high: 2.7 })).toEqual(near(2.4, 2.7, 0))
  // The floor of a pool is no floor to stand on: its own outline and height are all there is.
  const pool = { low: -1.5, high: -1.2, floor: false, pool: true }
  expect(spanOf('slab_s', pool)).toEqual(near(-1.5, -1.2, BOX_FLAG_POOL))
})

test('P1 #4: structural quota protects walls/slabs/ceilings from stair tread flooding', () => {
  const centre = new Vector3(0, 2, 0)
  const makeBox = (id: string, dist: number, category: number): SdfBox => ({
    id,
    center: new Vector3(dist, 2, 0),
    extent: new Vector3(0.2, 0.2, 0.2),
    cos: 1,
    sin: 0,
    solid: category === BOX_CATEGORY_STRUCTURAL,
    category,
    color: new Color(0.5, 0.5, 0.5),
  })
  // 140 very close stair treads (0.5 m) + 150 structural walls (3 m) + 40 props (1 m)
  const mixed: SdfBox[] = [
    ...Array.from({ length: 140 }, (_, i) =>
      makeBox(`stair_${i}`, 0.5 + i * 0.001, BOX_CATEGORY_STAIR),
    ),
    ...Array.from({ length: 40 }, (_, i) =>
      makeBox(`prop_${i}`, 1.0 + i * 0.001, BOX_CATEGORY_PROP),
    ),
    ...Array.from({ length: 150 }, (_, i) =>
      makeBox(`wall_${i}`, 3.0 + i * 0.001, BOX_CATEGORY_STRUCTURAL),
    ),
  ]
  const data = new Float32Array(12 * MAX_BOXES_NEAR)
  const pack = packBoxesNear(mixed, centre, data)
  expect(pack.count).toBe(MAX_BOXES_NEAR)
  expect(pack.packedStructural).toBeGreaterThanOrEqual(
    Math.floor(MAX_BOXES_NEAR * STRUCTURAL_QUOTA_RATIO),
  )
  expect(pack.packedStairs).toBeLessThanOrEqual(MAX_STAIR_PROPS)
  expect(data.every(Number.isFinite)).toBe(true)
})

test('fixed-size upload is centred, snapped and bounded with deadzone hysteresis', () => {
  const eye = new Vector3(10.03, 3, 1)
  const centre = clipCenter(eye)
  expect(centre.x).toBeCloseTo(10)
  expect(clipCenter(centre.clone().addScalar(0.5), centre)).toBe(centre)
  const moved = clipCenter(centre.clone().add(new Vector3(DEADZONE_NEAR + 0.15, 0, 0)), centre)
  expect(Math.abs(moved.x - centre.x)).toBeGreaterThanOrEqual(DEADZONE_NEAR)
  expect(Math.round(moved.x / CELL_NEAR) * CELL_NEAR).toBeCloseTo(moved.x)
  const boxes = extractBoxes(nodes)
  const data = new Float32Array(12 * MAX_BOXES_NEAR)
  expect(packBoxesNear(boxes, new Vector3(70, 0, 0), data).count).toBe(0)
  expect(packBoxesNear(Array(80).fill(boxes).flat(), centre, data).count).toBe(MAX_BOXES_NEAR)
  expect(data.every(Number.isFinite)).toBe(true)
})

test('P0 #1: AsyncSdfProducer coalesces rapid revisions off main thread and preserves previous snapshot', async () => {
  const dispatched: number[] = []
  const listeners: Array<(ev: MessageEvent) => void> = []
  let pendingWorkerCb: (() => void) | null = null

  const fakeWorker = {
    addEventListener(type: string, fn: (ev: MessageEvent) => void) {
      if (type === 'message') listeners.push(fn)
    },
    removeEventListener() {},
    postMessage(msg: { revision: number; nodes: typeof nodes; kinds: KindReadings }) {
      dispatched.push(msg.revision)
      pendingWorkerCb = () => {
        const batch = extractRawBoxes(msg.nodes, msg.kinds)
        for (const fn of listeners) {
          fn({
            data: {
              kind: 'ultra-sdf-extract-result',
              revision: msg.revision,
              batch,
              extractMs: 2.5,
            },
          } as MessageEvent)
        }
      }
    },
    terminate() {},
  } as unknown as Worker

  const published: number[] = []
  const producer = new AsyncSdfProducer({
    createWorker: () => fakeWorker,
    onSnapshot: (snap) => published.push(snap.revision),
  })

  try {
    // Request 1 starts immediately, non-blocking; snapshot is null until worker replies.
    producer.request(1, nodes)
    expect(producer.getSnapshot()).toBeNull()
    expect(dispatched).toEqual([1])

    // Burst revisions 2, 3, 4 while rev 1 is in-flight -> coalesced to only latest (4).
    producer.request(2, nodes)
    producer.request(3, nodes)
    producer.request(4, nodes)
    expect(dispatched).toEqual([1])

    // Complete rev 1 while rev 4 is queued: superseded rev 1 is NOT published, and rev 4 starts.
    const finish1 = pendingWorkerCb!
    pendingWorkerCb = null
    finish1()
    expect(producer.getSnapshot()).toBeNull()
    expect(dispatched).toEqual([1, 4])

    // Complete rev 4 -> snapshot publishes rev 4.
    pendingWorkerCb!()
    expect(producer.getSnapshot()?.revision).toBe(4)
    expect(producer.isBuilding()).toBe(false)
    expect(published).toEqual([4])

    // Request rev 5: while rev 5 is in-flight, rev 4 remains live and valid!
    producer.request(5, nodes)
    expect(producer.getSnapshot()?.revision).toBe(4)
    expect(producer.isBuilding()).toBe(true)

    // Duplicate stale rev 4 reply cannot corrupt active rev 5 dispatch.
    for (const fn of listeners) {
      fn({
        data: { kind: 'ultra-sdf-extract-result', revision: 4, batch: null, extractMs: 0.1 },
      } as MessageEvent)
    }
    expect(producer.isBuilding()).toBe(true)
    pendingWorkerCb!()
    expect(producer.getSnapshot()?.revision).toBe(5)
    expect(published).toEqual([4, 5])
  } finally {
    producer.dispose()
  }

  // Production fail-safe: unavailable Worker never executes synchronous main-thread extraction.
  const noWorker = new AsyncSdfProducer({ createWorker: () => null })
  noWorker.request(1, nodes)
  await Promise.resolve()
  expect(noWorker.getSnapshot()).toBeNull()
  expect(noWorker.getWorkerFailures()).toBeGreaterThan(0)
  noWorker.dispose()
})

test('pooled lamps and exterior daylight portals are sorted, filtered, and capped', () => {
  const lamps = Array.from({ length: 36 }, (_, i) => ({
    position: new Vector3(36 - i, 2, 0),
    range: 10,
    on: i !== 35,
    color: new Color(1, 0.5, 0.25),
    intensity: 3,
    spot: { direction: new Vector3(0, -1, 0), cosOuter: 0.8, cosInner: 0.9 },
  }))
  const data = new Float32Array(MAX_LAMPS * 12)
  const rooms = { rooms: [{ lamps }, { lamps }], exteriorLamps: [lamps[34]!] } as Parameters<
    typeof packLamps
  >[0]
  expect(packLamps(rooms, new Vector3(0, 2, 0), data)).toBe(MAX_LAMPS)
  expect([...data.slice(0, 11)]).toEqual([2, 0, 0, 10, 1, 0.5, 0.25, 3, 0, -1, 0])
  expect(data[11]).toBeCloseTo(0.8)

  const portals = Array.from({ length: 24 }, (_, i) => ({
    center: new Vector3(24 - i, 1.5, 0),
    normal: new Vector3(-1, 0, 0),
    width: 1.8,
    height: 2.2,
    room: 0,
    kind: (i % 3 === 0 ? 1 : 0) as 0 | 1 | 2, // skip kind === 1 interior doorways
    neighbor: -1,
    gain: 1,
  }))
  const portalData = new Float32Array(MAX_PORTALS * 12)
  const packed = packPortals(
    {
      portals,
      readPortalRadiance: (_idx, out) => {
        out.setRGB(1.4, 1.6, 2.0)
        return true
      },
    },
    new Vector3(0, 1.5, 0),
    portalData,
  )
  expect(packed).toBe(MAX_PORTALS)
  // Closest kind !== 1 portal is i=23 (x = 1)
  expect(portalData[0]).toBeCloseTo(1)
  expect(portalData[3]).toBeCloseTo(0.9)
  expect(portalData[7]).toBeCloseTo(1.1)
  expect(portalData[8]).toBeCloseTo(1.4)
})

test('the index of a tower packs what a scan of it does, from the storeys in reach alone', () => {
  let visited = 0
  const tower: SdfBox[] = Array.from({ length: 24_000 }, (_, i) => {
    const structural = i % 3 === 0
    const extent = new Vector3(0.5, 1.4, 0.2)
    return {
      id: `box_${i}`,
      center: new Vector3(20 * Math.sin(i), (i % 28) * 7.5 + 1.5, 20 * Math.sin(1.7 * i)),
      get extent() {
        visited++
        return extent
      },
      cos: 1,
      sin: 0,
      solid: structural,
      category: structural ? BOX_CATEGORY_STRUCTURAL : BOX_CATEGORY_PROP,
      color: new Color(0.5, 0.5, 0.5),
    }
  })
  const index = buildSdfSpatialIndex(tower)
  // The far cascade ends at 130 m, in a storey that begins in the 8 m slab below.
  const centre = new Vector3(0, 146, 0)
  for (const [pack, max] of [
    [packBoxesNear, MAX_BOXES_NEAR],
    [packBoxesFar, MAX_BOXES_FAR],
  ] as const) {
    const [indexed, scanned] = [index, tower].map((source) => {
      visited = 0
      const data = new Float32Array(12 * max)
      const result = pack(source, centre, data)
      return { result, data, visited }
    })
    expect(indexed!.result).toEqual(scanned!.result)
    expect(indexed!.result.packedStructural).toBeGreaterThan(0)
    expect(indexed!.data).toEqual(scanned!.data)
    expect(indexed!.visited).toBeLessThan(scanned!.visited / 3)
  }
})
