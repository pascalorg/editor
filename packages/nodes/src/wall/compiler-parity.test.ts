import { expect, test } from 'bun:test'
import {
  DoorNode,
  GeometryArtifactManifest,
  initializeWallLayout,
  LevelNode,
  SlabNode,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { geometryBufferHash, geometryHash } from '@pascal-app/core/geometry'
import {
  buildPlainWallGeometry,
  buildWallPlainInput,
  type WallGeometryDeps,
  wallMaterialSlots,
} from './plain-geometry'

const trim = { enabled: true, height: 0.11, proud: 0.02, profile: 'flat', sides: 'both' } as const
export function fixture(patch: Record<string, unknown> = {}) {
  const level = LevelNode.parse({
    id: 'level_base',
    height: 3,
    children: ['wall_main', 'wall_join', 'slab_base'],
  })
  const node = WallNode.parse({
    id: 'wall_main',
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    thickness: 0.2,
    height: 3,
    children: ['door_main', 'window_main'],
    ...patch,
  })
  const join = WallNode.parse({
    id: 'wall_join',
    parentId: level.id,
    start: [6, 0],
    end: [6, 3],
    thickness: 0.14,
  })
  const door = DoorNode.parse({
    id: 'door_main',
    parentId: node.id,
    wallId: node.id,
    position: [1.5, 1.05, 0],
    height: 2.1,
  })
  const window = WindowNode.parse({
    id: 'window_main',
    parentId: node.id,
    wallId: node.id,
    position: [4, 1.4, 0],
    height: 1.1,
  })
  const slab = SlabNode.parse({
    id: 'slab_base',
    parentId: level.id,
    elevation: 0.2,
    polygon: [
      [-1, -1],
      [7, -1],
      [7, 4],
      [-1, 4],
    ],
  })
  initializeWallLayout([node, join, door, window])
  const nodes = Object.fromEntries([level, node, join, door, window, slab].map((n) => [n.id, n]))
  return { node, nodes, door, window, join, slab, level }
}
// Pre-switch body hashes. Guard boxes include the renderer's extra world UV pass (checked below).
for (const [name, patch, digest] of [
  ['standard', {}, '578b56335e3ed10a'],
  ['curtain', { wallType: 'curtain' }, '36af5b885272e3b2'],
  ['railing', { wallType: 'railing' }, '724782cf4bfd4184'],
  ['curve', { curveOffset: 0.42 }, 'cab884fbd9f02c56'],
  ['asymmetric', { justification: 'a' }, 'ab8ae28941bd878d'],
  ['slope', { endHeightOffset: 0.45 }, '901e31e5b1bd27fa'],
  ['foundation and fill', { supportOffset: 0.5, fillToTerrain: true }, 'e9c028d9f31cef72'],
  ['trim', { skirting: trim, crown: trim, chairRail: trim }, '578b56335e3ed10a'],
] as const) {
  test(`resolved wall preserves ${name} body and slots`, () => {
    const { node, nodes } = fixture(patch)
    const input = buildWallPlainInput(node, nodes)
    const result = buildPlainWallGeometry(structuredClone(input))
    const body = result.parts.filter((part) => part.metadata?.paletteIndex !== undefined)
    const hash = geometryHash({
      builderId: 'wall',
      builderVersion: 1,
      detail: 'high',
      geometry: body.map((part) => ({
        slot: part.materialSlot,
        buffers: geometryBufferHash(part),
        pickRanges: null,
      })),
    })
    expect(hash).toBe(`geometry-v1-${digest}`)
    for (const part of result.parts) {
      expect(part.bounds.every(Number.isFinite)).toBe(true)
      if (part.pickable !== false)
        expect(part.pickRanges?.[0]?.count).toBe(part.indices?.length ?? part.positions.length / 3)
    }
    if (name === 'curtain')
      expect(result.parts.find((p) => p.metadata?.shadowOnly)).toMatchObject({
        castShadow: true,
        pickable: false,
      })
    if (name === 'trim') {
      const bySlot = new Map(result.parts.map((part) => [part.materialSlot, part]))
      expect(bySlot.get('aSkirting')?.bufferHash).toBe('1466735343:794438403')
      expect(bySlot.get('aChairRail')?.bufferHash).toBe('1069329688:384776188')
      expect(bySlot.get('aCrown')!.bounds[4]).toBeCloseTo(result.bounds[4], 5)
      expect(bySlot.size).toBe(9)
    }
    for (const band of [
      [-1, 1.45],
      [1.45, 4],
    ] as const) {
      const clipped = buildPlainWallGeometry({ ...input, band })
      expect(clipped.bounds[1]).toBeGreaterThanOrEqual(band[0] - 0.00001)
      expect(clipped.bounds[4]).toBeLessThanOrEqual(band[1] + 0.00001)
    }
  })
}

import {
  DocumentWorkerPool,
  type GeometryWorkerOutput,
  type GeometryWorkerRequest,
} from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BoxGeometry,
  BufferGeometry,
  ExtrudeGeometry,
  Float32BufferAttribute,
  Matrix4,
  Shape,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { multiLevelWallFixture } from '../../../../fixtures/multi-level-wall'
import { wallBand } from './band'

function planeArea(part: Pick<PlainMeshPart, 'positions' | 'indices'>, y: number, normal: number) {
  let area = 0
  const p = part.positions
  for (let i = 0; i < (part.indices?.length ?? p.length / 3); i += 3) {
    const a = (part.indices?.[i] ?? i) * 3,
      b = (part.indices?.[i + 1] ?? i + 1) * 3,
      c = (part.indices?.[i + 2] ?? i + 2) * 3
    if ([a, b, c].some((j) => Math.abs(p[j + 1]! - y) > 1e-5)) continue
    const signed =
      (((p[b + 2]! - p[a + 2]!) * (p[c]! - p[a]!) - (p[c + 2]! - p[a + 2]!) * (p[b]! - p[a]!)) *
        normal) /
      2
    expect(signed).toBeGreaterThanOrEqual(-1e-8)
    area += signed
  }
  return area
}

test('cut through both openings caps the edge slot and each trim independently', () => {
  const { node, nodes, door, window } = fixture({ chairRail: trim })
  const input = buildWallPlainInput(node, nodes)
  for (const [band, normal] of [
    [[0, 0.96], 1],
    [[0.96, 3], -1],
  ] as const) {
    const result = buildPlainWallGeometry({ ...input, band })
    const caps = result.parts.map((p) => [p.materialSlot, planeArea(p, 0.96, normal)] as const)
    expect(
      caps
        .filter(([, a]) => a > 0)
        .map(([slot]) => slot)
        .sort(),
    ).toEqual(['aChairRail', 'bChairRail', 'edge'])
    expect(caps.find(([slot]) => slot === 'edge')![1]).toBeCloseTo(
      (6 - door.width - window.width) * 0.2,
      4,
    )
  }
})

test('coplanar boundaries, repeated internal edges and holes keep the exact section area', () => {
  const boxes = [
    new BoxGeometry(4, 2, 1).translate(0, 1, 1.5),
    new BoxGeometry(4, 2, 1).translate(0, 1, -1.5),
    new BoxGeometry(1, 2, 2).translate(1.5, 1, 0),
    new BoxGeometry(1, 2, 2).translate(-1.5, 1, 0),
  ]
  const source = mergeGeometries(boxes, true)!
  for (const y of [1, 2]) {
    const clipped = wallBand(source, [0, y])
    expect(
      planeArea({ positions: clipped.getAttribute('position').array as Float32Array }, y, 1),
    ).toBeCloseTo(12, 5)
    clipped.dispose()
  }
  for (const box of boxes) box.dispose()
  source.dispose()
})

test('non-manifold sections fail while open finishes remain uncapped', () => {
  const source = new BufferGeometry()
  source.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 2, 0], 3))
  expect(() => wallBand(source, [0, 1])).toThrow('Non-manifold')
  const clipped = wallBand(source, [0, 1], null)
  expect(clipped.getAttribute('position').count).toBe(6)
  clipped.dispose()
  source.dispose()
})

test('worker matches every band of the three-level wall across parapet edits and undo', async () => {
  const { doc, walls, levels } = multiLevelWallFixture()
  const id = walls[0]!.id
  const pool = new DocumentWorkerPool<GeometryWorkerRequest, GeometryWorkerOutput>(
    doc,
    () => new Worker(new URL('../shared/geometry.worker.ts', import.meta.url)),
    1,
  )
  const check = async (top: number) => {
    const nodes = doc.snapshot().nodes
    const node = nodes[id] as ReturnType<typeof WallNode.parse>
    const input = buildWallPlainInput(node, nodes)
    const whole = buildPlainWallGeometry(input)
    expect(whole.bounds[4]).toBeCloseTo(top, 4)
    for (const band of [
      [-1, 3],
      [3, 6],
      [6, 12],
    ] as const) {
      const actual = await pool.run({
        nodeId: id,
        dependencies: { ...(input.deps as object), band } as never,
      })
      const reference = buildPlainWallGeometry({ ...input, band })
      expect(actual.result.geometryHash).toBe(reference.geometryHash)
      expect(actual.result.parts.map((p) => p.bufferHash)).toEqual(
        reference.parts.map(geometryBufferHash),
      )
      if (band[0] < top) expect(actual.result.bounds[4]).toBeCloseTo(Math.min(top, band[1]), 4)
    }
  }
  try {
    await check(9)
    doc.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(id, { top: { target: levels[2]!.id, feature: 'top', offset: 0.45 } }),
    )
    await check(9.45)
    doc.history.undo()
    await check(9)
  } finally {
    pool.dispose()
    doc.dispose()
  }
}, 120_000)

import { applyWorldPlanarWallUVs, groupedGeometryToPlain } from '@pascal-app/viewer/geometry'
import { buildRailingWallGeometry } from './railing-wall-geometry'

test('railing preserves the original guard geometry before projecting world UVs', () => {
  const { node, nodes, door, window, join } = fixture({ wallType: 'railing' })
  const input = buildWallPlainInput(node, nodes)
  const guard = buildRailingWallGeometry(node, [door, window], [node, join])
  const slots = wallMaterialSlots(node)
  const raw = groupedGeometryToPlain(guard, input, slots)
  expect(raw.geometryHash).toBe('geometry-v1-63176cacfcc52fcb')
  const projected = applyWorldPlanarWallUVs(guard, new Matrix4().makeTranslation(0, 0.2, 0))
  expect(buildPlainWallGeometry(input).parts.map(geometryBufferHash)).toEqual(
    groupedGeometryToPlain(projected, input, slots).parts.map(geometryBufferHash),
  )
  projected.dispose()
})

test('a scripted cutter keeps its taper across the storey cut', () => {
  const { node, nodes, door, window } = fixture()
  const source = {
    kind: 'script',
    script: 'b'.repeat(64),
    artifact: 'a'.repeat(64),
    manifest: GeometryArtifactManifest.parse({
      bounds: { min: [-0.5, 0, -0.1], max: [0.5, 2, 0.1] },
      triangles: 8,
    }),
  }
  nodes[door.id] = DoorNode.parse({ ...door, source })
  const input = buildWallPlainInput(node, nodes)
  const triangle = new Shape()
  triangle.moveTo(1, 0.2)
  triangle.lineTo(2, 0.2)
  triangle.lineTo(1.5, 2.2)
  triangle.closePath()
  const geometry = new ExtrudeGeometry(triangle, { depth: 0.02, bevelEnabled: false })
  const deps = input.deps as unknown as WallGeometryDeps
  deps.cuts!.cutters[door.id] = [{ positions: Array.from(geometry.getAttribute('position').array) }]
  geometry.dispose()
  for (const [y, width] of [
    [0.6, 0.8],
    [1.2, 0.5],
  ] as const) {
    const result = buildPlainWallGeometry(structuredClone({ ...input, band: [0, y] as const }))
    const edge = result.parts.find((p) => p.materialSlot === 'edge')!
    const windowWidth = y === 0.6 ? 0 : window.width
    expect(planeArea(edge, y, 1)).toBeCloseTo((6 - width - windowWidth) * 0.2, 4)
  }
})

test('a vent splits the capped foundation across its underpinning slots', () => {
  const { node, nodes } = fixture({
    frontSide: 'exterior',
    backSide: 'interior',
    underpinning: { rim: 0.3, stem: 0.6, openings: [{ u: 3, width: 0.6, top: 0.4, bottom: 0.7 }] },
  })
  const input = buildWallPlainInput(node, nodes)
  const result = buildPlainWallGeometry({ ...input, band: [-2, -0.5] })
  expect(result.parts.some((part) => part.materialSlot.startsWith('underpinning:'))).toBe(true)
  const caps = result.parts
    .map((p) => [p.materialSlot, planeArea(p, -0.5, 1)] as const)
    .filter(([, area]) => area > 0)
  expect(caps.map(([slot]) => slot)).toEqual(['edge'])
  expect(caps[0]![1]).toBeCloseTo((6 - 0.6) * 0.2, 4)
})

test('adjacent face regions sharing one material retain independent pick and paint targets across a cut', () => {
  const { node, nodes } = fixture({
    children: [],
    faceRegions: [
      { id: 'west', face: 'a', u0: 0, u1: 3, finish: 'library:wood' },
      { id: 'east', face: 'a', u0: 3, u1: 6, finish: 'library:wood' },
    ],
  })
  const input = buildWallPlainInput(node, nodes)
  for (const band of [
    [0, 1.2],
    [1.2, 3],
  ] as const) {
    const { parts } = buildPlainWallGeometry({ ...input, band })
    const finish = parts.filter((p) => p.materialSlot === 'finish:0')
    expect(new Set(finish.map((p) => p.pickRanges?.[0]?.subId))).toEqual(
      new Set(['region:west', 'region:east']),
    )
    for (const part of finish) {
      if (part.metadata?.paintRole === 'region:west')
        expect(part.bounds[3]).toBeLessThanOrEqual(3.00001)
      else expect(part.bounds[0]).toBeGreaterThanOrEqual(2.99999)
    }
    expect(
      planeArea(parts.find((p) => p.materialSlot === 'edge')!, 1.2, band[0] === 0 ? 1 : -1),
    ).toBeCloseTo(1.2, 4)
  }
})

test('a short wall whose mitred outline crosses itself is still cut and capped', () => {
  // The outline of an 18 cm wall mitred between two much thicker ones.
  const outline = [
    [0.02581, -0.04773],
    [0.03082, -0.057],
    [0.23822, -0.057],
    [0.28944, 0],
    [-0.0697, 0.04773],
    [-0.13945, 0.057],
    [-0.03082, 0.057],
    [0, 0],
  ] as const
  const shape = new Shape()
  shape.moveTo(outline[0][0], outline[0][1])
  for (const [x, z] of outline.slice(1)) shape.lineTo(x, z)
  const source = new ExtrudeGeometry(shape, { depth: 3, bevelEnabled: false }).rotateX(-Math.PI / 2)
  const clipped = wallBand(source, [0, 1.5])
  const positions = clipped.getAttribute('position').array as Float32Array
  expect(positions.every(Number.isFinite)).toBe(true)
  expect(planeArea({ positions }, 1.5, 1)).toBeGreaterThan(0)
  clipped.dispose()
  source.dispose()
})
