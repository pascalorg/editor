import { describe, expect, test } from 'bun:test'
import {
  BuildingNode,
  createTerrainField,
  heightAt,
  LevelNode,
  normalAt,
  quantize,
  SiteNode,
  type SiteSurroundDem,
  SlabNode,
  surfaceHeightAt,
} from '@pascal-app/core'
import { bakeCoastalDepth, depthUv } from './coastal-depth'
import {
  buildTerrainSurroundGeometry,
  createSurroundHeight,
  resolveTerrainFocus,
  resolveWaterShore,
} from './terrain-surround'

const polygon: [number, number][] = [
  [-50, -50],
  [50, -50],
  [50, 50],
  [-50, 50],
]
const water = {
  extent: 'coast',
  shoreDirection: 'south',
  shoreStyle: 'cliff',
  levelM: 1,
  color: '#2a7d93',
  deepColor: '#0f3a55',
} as const
const dem: SiteSurroundDem = {
  origin: [-500, -500],
  spacingM: 250,
  cols: 5,
  rows: 5,
  heights: Array.from(
    { length: 25 },
    (_, i) => 83 + ((i % 5) - 2) * 5 + (Math.floor(i / 5) - 2) * 8,
  ),
}

test('optional real-address DEM survives schema parsing and sets off-lot elevations', () => {
  expect(SiteNode.parse({ id: 'site_old' }).environment).toBeUndefined()
  const site = SiteNode.parse({
    id: 'site_dem',
    environment: { surround: 'real-dem', surroundDem: dem },
  })
  expect(site.environment?.surroundDem).toEqual(dem)
  expect(
    SiteNode.safeParse({ id: 'site_bad', environment: { surroundDem: { ...dem, heights: [0] } } })
      .success,
  ).toBe(false)
  const geom = buildTerrainSurroundGeometry(null, polygon, null, site.environment)!
  const pos = geom.getAttribute('position')
  let covered = 0
  for (let i = 0; i < pos.count; i++) {
    const radius = Math.hypot(pos.getX(i), pos.getZ(i))
    if (radius > 120 && radius < 250) {
      expect(pos.getY(i)).toBeCloseTo(83 + (pos.getX(i) * 5) / 250 + (pos.getZ(i) * 8) / 250)
      covered++
    }
  }
  expect(covered).toBeGreaterThan(0)
  geom.dispose()
})

test('coastal rings follow the sculpted lot, face up and descend to a continuous offshore bed', () => {
  const field = createTerrainField({ origin: [-50, -50], spacing: 5, cols: 21, rows: 21 })
  for (let j = 0; j < 21; j++)
    for (let i = 0; i < 21; i++)
      field.heights[j * 21 + i] = quantize(field, Math.max(-7, Math.min(30, 60 - 4 * j)))
  const geom = buildTerrainSurroundGeometry(field, polygon, water, {
    surround: 'hills',
    reliefM: 48,
  })!
  const pos = geom.getAttribute('position'),
    normal = geom.getAttribute('normal')
  const n = pos.count / 27
  for (let i = 0; i < n; i++)
    expect(pos.getY(i)).toBeCloseTo(surfaceHeightAt(field, pos.getX(i), pos.getZ(i)))
  for (let i = 0; i < pos.count; i++) {
    expect(normal.getY(i)).toBeGreaterThan(0)
    if (pos.getZ(i) > 350) expect(pos.getY(i)).toBeLessThan(water.levelM - 5)
    if (pos.getZ(i) < -350) expect(pos.getY(i)).toBeGreaterThan(water.levelM)
  }
  const depth = bakeCoastalDepth(polygon, field, geom, water.levelM)
  const at = (x: number, z: number) =>
    (depth.bytes[
      Math.floor(depthUv(z - depth.cz, depth.innerZ, depth.outerZ) * depth.nz) * depth.nx +
        Math.floor(depthUv(x - depth.cx, depth.innerX, depth.outerX) * depth.nx)
    ]! *
      depth.maxDepth) /
    255
  expect(at(0, 0)).toBe(0)
  expect(at(0, 49)).toBeCloseTo(8, 0)
  const profile = Array.from({ length: 251 }, (_, i) => at(180, i - 80))
  expect(profile.some((d) => d > 0.15 && d < 2)).toBe(true)
  expect(profile[250]).toBeGreaterThan(10)
  const farProfile = Array.from({ length: 401 }, (_, i) => at(1800, i - 180))
  expect(farProfile.some((d) => d > 0.15 && d < 2)).toBe(true)
  expect(farProfile[0]).toBe(0)
  expect(farProfile[400]).toBeGreaterThan(10)
  geom.dispose()
})

test('reentrant parcels retain their open lot inside the DEM surround', () => {
  const lot: [number, number][] = [
    [0, 0],
    [24, 0],
    [24, 30],
    [18, 30],
    [18, 8],
    [6, 8],
    [6, 30],
    [0, 30],
  ]
  const geom = buildTerrainSurroundGeometry(null, lot, null, {
    surround: 'real-dem',
    surroundDem: dem,
  })!
  const pos = geom.getAttribute('position'),
    idx = geom.index!.array
  const contains = (x: number, z: number) => {
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i]!,
        b = idx[i + 1]!,
        c = idx[i + 2]!
      const side = (p: number, q: number) =>
        (pos.getX(q) - pos.getX(p)) * (z - pos.getZ(p)) -
        (pos.getZ(q) - pos.getZ(p)) * (x - pos.getX(p))
      if (side(a, b) < 0 && side(b, c) < 0 && side(c, a) < 0) return true
    }
    return false
  }
  expect(contains(12.1, 21.3)).toBe(true)
  expect(contains(2.1, 21.3)).toBe(false)
  expect(contains(15, 4)).toBe(false)
  geom.dispose()
})

function cliffField() {
  // 100×100 m coastal bluff: plateau at +30 m for z < 10, dropping to -6 m for z > 25 (ocean south)
  const field = createTerrainField({ origin: [-50, -50], spacing: 5, cols: 21, rows: 21 })
  for (let r = 0; r < field.rows; r++) {
    const z = field.origin[1] + r * field.spacing
    const h = z <= 10 ? 30 : z >= 25 ? -6 : 30 - ((z - 10) / 15) * 36
    for (let c = 0; c < field.cols; c++) {
      field.heights[r * field.cols + c] = quantize(field, h)
    }
  }
  return field
}

const LOT: [number, number][] = [
  [-50, -50],
  [50, -50],
  [50, 50],
  [-50, 50],
]

describe('terrain-surround', () => {
  test('auto-detects southward ocean direction and shoreline coordinate from coastal cliff terrain', () => {
    const field = cliffField()
    const shore = resolveWaterShore(field, LOT, { levelM: 0, extent: 'coast' })
    expect(shore.mode).toBe('coast')
    expect(shore.dirZ).toBeGreaterThan(0.95)
    expect(Math.abs(shore.dirX)).toBeLessThan(0.1)
    expect(shore.shoreCoord).toBeGreaterThan(15)
    expect(shore.shoreCoord).toBeLessThan(30)
  })

  test('coast mode keeps inland high above water and drops open ocean side below water level', () => {
    const field = cliffField()
    const geom = buildTerrainSurroundGeometry(field, LOT, {
      levelM: 0,
      extent: 'coast',
      shoreDirection: 'south',
    })!
    expect(geom).not.toBeNull()
    const pos = geom.getAttribute('position')
    const norm = geom.getAttribute('normal')

    let inlandFarMinY = Infinity
    let oceanFarMaxY = -Infinity
    let minNormalY = Infinity
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const z = pos.getZ(i)
      const ny = norm.getY(i)
      if (ny < minNormalY) minNormalY = ny
      if (z < -300 && Math.abs(x) < 200) inlandFarMinY = Math.min(inlandFarMinY, y)
      if (z > 300 && Math.abs(x) < 200) oceanFarMaxY = Math.max(oceanFarMaxY, y)
    }
    // Every triangle faces upward (+Y normal)
    expect(minNormalY).toBeGreaterThan(0)
    // Mainland inland stays high above sea level
    expect(inlandFarMinY).toBeGreaterThan(20)
    // Seaward side drops cleanly below sea level
    expect(oceanFarMaxY).toBeLessThan(-5)
    geom.dispose()
  })

  test('lake mode drops inside the lake basin and rises back above water at the far shore', () => {
    const field = cliffField()
    const geom = buildTerrainSurroundGeometry(field, LOT, {
      levelM: 0,
      extent: 'lake',
      shoreDirection: 'south',
      reachM: 350,
    })!
    const pos = geom.getAttribute('position')
    let midLakeMaxY = -Infinity
    let farShoreMinY = Infinity
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const z = pos.getZ(i)
      if (Math.abs(x) < 80 && z > 120 && z < 260) midLakeMaxY = Math.max(midLakeMaxY, y)
      if (Math.abs(x) < 120 && z > 520 && z < 1100) farShoreMinY = Math.min(farShoreMinY, y)
    }
    expect(midLakeMaxY).toBeLessThan(-2)
    expect(farShoreMinY).toBeGreaterThan(15)
    geom.dispose()
  })

  test('island mode drops below sea level in all four directions', () => {
    const field = cliffField()
    const geom = buildTerrainSurroundGeometry(field, LOT, { levelM: 0, extent: 'island' })!
    const pos = geom.getAttribute('position')
    let farMaxY = -Infinity
    for (let i = 0; i < pos.count; i++) {
      const r = Math.hypot(pos.getX(i), pos.getZ(i))
      if (r > 200) farMaxY = Math.max(farMaxY, pos.getY(i))
    }
    expect(farMaxY).toBeLessThan(-5)
    geom.dispose()
  })

  test('inner ring vertices match exact terrain perimeter heights (C0 continuity)', () => {
    const field = cliffField()
    const geom = buildTerrainSurroundGeometry(field, LOT, { levelM: 0, extent: 'coast' })!
    const pos = geom.getAttribute('position')
    for (let i = 0; i < 40; i++) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const z = pos.getZ(i)
      expect(y).toBeCloseTo(heightAt(field, x, z), 4)
    }
    geom.dispose()
  })

  test('peninsula has water on 3 sides (south, east, west) and mainland land north', () => {
    const field = cliffField()
    const geom = buildTerrainSurroundGeometry(field, LOT, {
      levelM: 0,
      extent: 'peninsula',
      shoreDirection: 'south',
    })!
    const pos = geom.getAttribute('position')
    const norm = geom.getAttribute('normal')
    let northMinY = Infinity
    let eastMaxY = -Infinity
    let westMaxY = -Infinity
    let southMaxY = -Infinity
    let minNormalY = Infinity
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const z = pos.getZ(i)
      minNormalY = Math.min(minNormalY, norm.getY(i))
      if (z < -400 && Math.abs(x) < 100) northMinY = Math.min(northMinY, y)
      if (z > 300 && Math.abs(x) < 100) southMaxY = Math.max(southMaxY, y)
      if (x > 400 && z > -50 && z < 200) eastMaxY = Math.max(eastMaxY, y)
      if (x < -400 && z > -50 && z < 200) westMaxY = Math.max(westMaxY, y)
    }
    expect(minNormalY).toBeGreaterThan(0)
    expect(northMinY).toBeGreaterThan(15)
    expect(southMaxY).toBeLessThan(-5)
    expect(eastMaxY).toBeLessThan(-5)
    expect(westMaxY).toBeLessThan(-5)
    geom.dispose()
  })

  test('bay wraps two land headlands left and right of an open-water cove', () => {
    const field = cliffField()
    const geom = buildTerrainSurroundGeometry(field, LOT, {
      levelM: 0,
      extent: 'bay',
      shoreDirection: 'south',
      reachM: 450,
    })!
    const pos = geom.getAttribute('position')
    let centerBayMaxY = -Infinity
    let leftArmMinY = Infinity
    let rightArmMinY = Infinity
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const z = pos.getZ(i)
      if (Math.abs(x) < 60 && z > 150 && z < 320) centerBayMaxY = Math.max(centerBayMaxY, y)
      if (x < -360 && x > -550 && z > 120 && z < 260) leftArmMinY = Math.min(leftArmMinY, y)
      if (x > 360 && x < 550 && z > 120 && z < 260) rightArmMinY = Math.min(rightArmMinY, y)
    }
    expect(centerBayMaxY).toBeLessThan(-2)
    expect(leftArmMinY).toBeGreaterThan(10)
    expect(rightArmMinY).toBeGreaterThan(10)
    geom.dispose()
  })

  test('river cuts a continuous channel and rises back onto an opposite bank', () => {
    const field = cliffField()
    const geom = buildTerrainSurroundGeometry(field, LOT, {
      levelM: 0,
      extent: 'river',
      shoreDirection: 'south',
      widthM: 80,
    })!
    const pos = geom.getAttribute('position')
    let farBankMinY = Infinity
    let channelMinY = Infinity
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i)
      const y = pos.getY(i)
      const z = pos.getZ(i)
      if (Math.abs(x) < 120 && z > 20 && z < 110) channelMinY = Math.min(channelMinY, y)
      if (Math.abs(x) < 150 && z > 320 && z < 900) farBankMinY = Math.min(farBankMinY, y)
    }
    expect(channelMinY).toBeLessThan(-2)
    expect(farBankMinY).toBeGreaterThan(12)
    geom.dispose()
  })

  test('a lot just over the water has no valley under its level behind the shore', () => {
    // Every sheet ends a little way inland, so ground under the level there shows a straight cut.
    for (const extent of ['coast', 'peninsula', 'lake', 'river'] as const) {
      const water = { levelM: -4, extent, shoreDirection: 'south' } as const
      const shore = resolveWaterShore(null, LOT, water)
      const height = createSurroundHeight(shore, water)
      let lowest = Number.POSITIVE_INFINITY
      for (let z = -250; z >= -1200; z -= 25)
        for (let x = -100; x <= 100; x += 25)
          lowest = Math.min(lowest, height(x, z, Math.hypot(x, z)))
      expect(lowest, extent).toBeGreaterThan(water.levelM)
    }
  })

  test('narrow elongated parcel keeps strictly upward normals and supports mountain and real-dem surrounds', () => {
    const narrowLot: [number, number][] = [
      [-15, -60],
      [15, -60],
      [15, 65],
      [-15, 65],
    ]
    const geomMtn = buildTerrainSurroundGeometry(null, narrowLot, null, {
      surround: 'mountain',
      biome: 'alpine',
    })!
    const pos = geomMtn.getAttribute('position')
    const norm = geomMtn.getAttribute('normal')
    let maxY = -Infinity
    let minNormY = Infinity
    for (let i = 0; i < pos.count; i++) {
      maxY = Math.max(maxY, pos.getY(i))
      minNormY = Math.min(minNormY, norm.getY(i))
    }
    expect(minNormY).toBeGreaterThan(0)
    expect(maxY).toBeGreaterThan(45)
    geomMtn.dispose()

    // Real-DEM surround interpolates supplied elevation grid accurately
    const cols = 5
    const rows = 5
    const heights = new Array(cols * rows).fill(42)
    const geomDem = buildTerrainSurroundGeometry(null, narrowLot, null, {
      surround: 'real-dem',
      surroundDem: { origin: [-800, -800], spacingM: 400, cols, rows, heights },
    })!
    const posDem = geomDem.getAttribute('position')
    let midRingMeanY = 0
    let midRingN = 0
    for (let i = 0; i < posDem.count; i++) {
      const r = Math.hypot(posDem.getX(i), posDem.getZ(i))
      if (r > 250 && r < 450) {
        midRingMeanY += posDem.getY(i)
        midRingN += 1
      }
    }
    expect(midRingN).toBeGreaterThan(0)
    expect(midRingMeanY / midRingN).toBeCloseTo(42, 0)
    geomDem.dispose()
  })
})

test('dense draped survey drops redundant rays while stitching a watertight circular horizon', () => {
  const field = createTerrainField({ origin: [-240, -200], spacing: 1, cols: 481, rows: 541 })
  const parcel: [number, number][] = [
    [-240, -200],
    [240, -200],
    [240, 340],
    [-240, 340],
  ]
  for (let i = 0; i < field.cols; i++) field.heights[i] = Math.round(30 * Math.sin(i * 0.6))
  const geometry = buildTerrainSurroundGeometry(field, parcel, water, { surround: 'flat' })!
  const pos = geometry.getAttribute('position')
  const idx = geometry.index!.array
  const n = geometry.userData.perimeterCount
  expect(n).toBeGreaterThan(300)
  expect(idx.length / 3).toBeLessThan(n * 26)
  const edges = new Map<number, number>()
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i]!,
      b = idx[i + 1]!,
      c = idx[i + 2]!
    const y =
      (pos.getZ(b) - pos.getZ(a)) * (pos.getX(c) - pos.getX(a)) -
      (pos.getX(b) - pos.getX(a)) * (pos.getZ(c) - pos.getZ(a))
    expect(y).toBeGreaterThan(0)
    for (const [v, w] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const id = Math.min(v, w) * pos.count + Math.max(v, w)
      edges.set(id, (edges.get(id) ?? 0) + 1)
    }
  }
  const radius = resolveWaterShore(field, parcel, water).lotRadius + 2800
  let boundary = 0
  for (const [id, count] of edges) {
    if (count === 2) continue
    expect(count).toBe(1)
    const v = Math.floor(id / pos.count)
    const w = id % pos.count
    if (v < n && w < n) {
      boundary++
      continue
    }
    for (const i of [v, w]) expect(Math.hypot(pos.getX(i), pos.getZ(i) - 70)).toBeCloseTo(radius, 2)
  }
  expect(boundary).toBe(n)
  geometry.dispose()
})

test('terrain focus uses the largest enclosed floor in world XZ, excluding terraces and other sites', () => {
  const annex = BuildingNode.parse({
    id: 'building_annex',
    position: [500, 0, 100],
    children: ['level_annex'],
  })
  const main = BuildingNode.parse({
    id: 'building_main',
    position: [30, 8, 70],
    rotation: [0, Math.PI / 2, 0],
    children: ['level_main'],
  })
  const nodes = {
    building_main: main,
    building_annex: annex,
    level_annex: LevelNode.parse({ id: 'level_annex', level: 0, children: ['slab_annex'] }),
    level_main: LevelNode.parse({
      id: 'level_main',
      level: 0,
      children: ['slab_outdoor', 'slab_main'],
    }),
    slab_annex: SlabNode.parse({
      id: 'slab_annex',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    }),
    slab_outdoor: SlabNode.parse({
      id: 'slab_outdoor',
      polygon: [
        [0, 0],
        [12, 0],
        [12, 250],
        [0, 250],
      ],
    }),
    slab_main: SlabNode.parse({
      id: 'slab_main',
      autoFromWalls: true,
      polygon: [
        [0, 0],
        [0, 15],
        [30, 0],
      ],
    }),
  }
  const shore = { cx: -80, cz: -20 }
  const site = { children: [annex.id, main.id] }
  expect(resolveTerrainFocus(nodes, site, shore)).toEqual([35, 60])
  expect(resolveTerrainFocus(nodes, { children: [annex.id] }, shore)).toEqual([502, 102])
  expect(resolveTerrainFocus({ building_main: main }, site, shore)).toEqual([30, 70])
  expect(resolveTerrainFocus({}, site, shore)).toEqual([-80, -20])
})

test('apron and survey share the same lighting normal across the property line', () => {
  const field = createTerrainField({ origin: [-50, -50], spacing: 5, cols: 21, rows: 21 })
  for (let i = 0; i < field.heights.length; i++) field.heights[i] = quantize(field, (i % 21) * 0.6)
  const geometry = buildTerrainSurroundGeometry(field, polygon, water, { surround: 'flat' })!
  const pos = geometry.getAttribute('position')
  const normal = geometry.getAttribute('normal')
  for (let i = 0; i < geometry.userData.perimeterCount; i++) {
    const [x, y, z] = normalAt(field, pos.getX(i), pos.getZ(i))
    expect(normal.getX(i)).toBeCloseTo(x, 6)
    expect(normal.getY(i)).toBeCloseTo(y, 6)
    expect(normal.getZ(i)).toBeCloseTo(z, 6)
  }
  geometry.dispose()
})
