import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createTerrainField,
  encodeTerrainField,
  FLAT_GROUND_Y,
  type GeometryContext,
  getRenderableSlabPolygon,
  LevelNode,
  SiteNode,
  SlabNode,
  slabPolygonContextFromGeometry,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { disposeObject3DResources } from '@pascal-app/viewer'
import { type Group, Mesh, type MeshStandardMaterial } from 'three'
import { buildSlabFloorplan } from '../floorplan'
import { buildSlabGeometry } from '../geometry'

function meshesOf(group: Group): Mesh[] {
  return group.children.filter((child): child is Mesh => child instanceof Mesh)
}

function triangleCount(mesh: Mesh): number {
  const index = mesh.geometry.getIndex()
  return (index ? index.count : mesh.geometry.getAttribute('position').count) / 3
}

function disposeGroup(group: Group) {
  disposeObject3DResources(group)
}

// A threshold strip spans a wall between two rectangular floors. Both long edges
// seam onto the wall centerline, so its renderable polygon collapses to a line.
const THRESHOLD_STRIP: Array<[number, number]> = [
  [1.9, 1],
  [2.1, 1],
  [2.1, 2],
  [1.9, 2],
]

function collapsedStripContext(strip: SlabNode): GeometryContext {
  const wall = WallNode.parse({
    id: 'wall_threshold',
    parentId: 'level_threshold',
    start: [2, 0],
    end: [2, 4],
    thickness: 0.2,
    height: 3,
  })
  const left = SlabNode.parse({
    id: 'slab_left',
    parentId: 'level_threshold',
    elevation: 0.01,
    thickness: 0.01,
    autoFromWalls: false,
    polygon: [
      [0, 0],
      [1.9, 0],
      [1.9, 4],
      [0, 4],
    ],
  })
  const right = SlabNode.parse({
    id: 'slab_right',
    parentId: 'level_threshold',
    elevation: 0.01,
    thickness: 0.01,
    autoFromWalls: false,
    polygon: [
      [2.1, 0],
      [4, 0],
      [4, 4],
      [2.1, 4],
    ],
  })
  const level = LevelNode.parse({
    id: 'level_threshold',
    level: 0,
    children: [wall.id, left.id, right.id, strip.id],
  })
  const nodes: Record<string, AnyNode> = {
    [level.id]: level,
    [wall.id]: wall,
    [left.id]: left,
    [right.id]: right,
    [strip.id]: strip,
  }
  return {
    resolve: (id) => nodes[id] as never,
    children: [],
    siblings: [left, right],
    parent: level,
  }
}

function thresholdStrip(): SlabNode {
  return SlabNode.parse({
    id: 'slab_threshold',
    parentId: 'level_threshold',
    elevation: 0.01,
    thickness: 0.01,
    autoFromWalls: false,
    polygon: THRESHOLD_STRIP,
  })
}

function geometryContext(
  site: ReturnType<typeof SiteNode.parse>,
  extra: AnyNode[] = [],
): GeometryContext {
  const building = BuildingNode.parse({
    id: 'building_test',
    parentId: site.id,
    children: ['level_test'],
  })
  const level = LevelNode.parse({
    id: 'level_test',
    parentId: building.id,
    level: 0,
    height: 2.5,
    children: [],
  })
  const nodes: Record<string, AnyNode> = {
    [site.id]: site,
    [building.id]: building,
    [level.id]: level,
    ...Object.fromEntries(extra.map((node) => [node.id, node])),
  }
  return {
    resolve: (id) => nodes[id as keyof typeof nodes],
    children: [],
    siblings: [],
    parent: level,
  }
}

describe('buildSlabGeometry', () => {
  test('copies the primary UVs into uv2 for every slab mesh', () => {
    const slab = SlabNode.parse({
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    })

    const group = buildSlabGeometry(slab, undefined, 'solid', false)
    const meshes = group.children.filter((child): child is Mesh => child instanceof Mesh)

    expect(meshes).toHaveLength(2)
    for (const mesh of meshes) {
      const uv = mesh.geometry.getAttribute('uv')
      const uv2 = mesh.geometry.getAttribute('uv2')

      expect(uv2).toBeDefined()
      expect(uv2.itemSize).toBe(2)
      expect(uv2.count).toBe(uv.count)
      expect(Array.from(uv2.array)).toEqual(Array.from(uv.array))
    }
  })

  test('solid slab meshes stay at the level plane; recessed meshes sink to the elevation', () => {
    const polygon: Array<[number, number]> = [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ]

    const solid = SlabNode.parse({ elevation: 0.3, thickness: 0.1, polygon })
    const solidGroup = buildSlabGeometry(solid, undefined, 'solid', false)
    for (const mesh of solidGroup.children.filter(
      (child): child is Mesh => child instanceof Mesh,
    )) {
      expect(mesh.position.y).toBe(0)
    }

    const recessed = SlabNode.parse({
      elevation: 0.45,
      recessed: true,
      recessedRimElevation: 0.6,
      polygon,
    })
    const recessedGroup = buildSlabGeometry(recessed, undefined, 'solid', false)
    const recessedMeshes = recessedGroup.children.filter(
      (child): child is Mesh => child instanceof Mesh,
    )
    expect(recessedMeshes.length).toBeGreaterThan(0)
    let localTop = Number.NEGATIVE_INFINITY
    for (const mesh of recessedMeshes) {
      expect(mesh.position.y).toBeCloseTo(0.45)
      mesh.geometry.computeBoundingBox()
      localTop = Math.max(localTop, mesh.geometry.boundingBox?.max.y ?? Number.NEGATIVE_INFINITY)
    }
    expect(localTop).toBeCloseTo(0.15)
  })

  test('adds a terrain-following perimeter below the fixed slab underside', () => {
    const site = SiteNode.parse({
      id: 'site_test',
      children: ['building_test'],
      terrain: encodeTerrainField(
        createTerrainField({ cols: 5, rows: 5, spacing: 1, origin: [-1, -1] }),
      ),
    })
    const slab = SlabNode.parse({
      elevation: 0.8,
      thickness: 0.2,
      fillToTerrain: true,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    })

    const group = buildSlabGeometry(slab, geometryContext(site), 'solid', false)
    const meshes = group.children.filter((child): child is Mesh => child instanceof Mesh)
    expect(meshes).toHaveLength(3)

    const fill = meshes[2]!
    fill.geometry.computeBoundingBox()
    expect(fill.userData.slotId).toBe('side')
    expect(fill.geometry.boundingBox?.min.y).toBeCloseTo(0)
    expect(fill.geometry.boundingBox?.max.y).toBeCloseTo(0.6)
  })

  test('follows the flat ground before the site has a persisted terrain field', () => {
    const site = SiteNode.parse({ id: 'site_test', children: ['building_test'] })
    const slab = SlabNode.parse({
      elevation: 0.4,
      thickness: 0.1,
      fillToTerrain: true,
      polygon: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    })

    const group = buildSlabGeometry(slab, geometryContext(site), 'solid', false)
    const fill = group.children.filter((child): child is Mesh => child instanceof Mesh)[2]!
    fill.geometry.computeBoundingBox()
    // Down to the ground as the site draws it, a hand under the datum.
    expect(fill.geometry.boundingBox?.min.y).toBeCloseTo(FLAT_GROUND_Y)
    expect(fill.geometry.boundingBox?.max.y).toBeCloseTo(0.3)
  })

  test('a porch or patio slab outside the house runs its concrete edge down to the ground', () => {
    const site = SiteNode.parse({ id: 'site_test', children: ['building_test'] })
    const porch = SlabNode.parse({
      plateRole: 'sunken',
      boundary: 'auto',
      elevation: 0.4,
      thickness: 0.1,
      zoneIds: ['zone_outdoor'],
      polygon: [
        [0, 0],
        [2, 0],
        [2, 1],
        [0, 1],
      ],
    })
    const zone = ZoneNode.parse({
      id: 'zone_outdoor',
      name: 'Porch',
      polygon: porch.polygon,
      roomType: 'porch',
    })
    const skirt = meshesOf(
      buildSlabGeometry(porch, geometryContext(site, [zone]), 'solid', false),
    ).find((mesh) => mesh.userData.slotId === 'foundation')!
    expect(skirt).toBeDefined()
    skirt.geometry.computeBoundingBox()
    // Down to the ground as the site draws it, a hand under the datum.
    expect(skirt.geometry.boundingBox?.min.y).toBeCloseTo(FLAT_GROUND_Y)
    expect(skirt.geometry.boundingBox?.max.y).toBeCloseTo(0.3)
    // A plate a step down inside the house stays as it is.
    const sunken = { ...porch, metadata: { floor: 'porch-slab' } }
    expect(
      meshesOf(
        buildSlabGeometry(
          sunken,
          geometryContext(site, [{ ...zone, roomType: undefined }]),
          'solid',
          false,
        ),
      ).some((mesh) => mesh.userData.slotId === 'foundation'),
    ).toBe(false)
  })
})

describe('buildSlabGeometry on empty and collapsed polygons', () => {
  test('an empty polygon builds an empty group', () => {
    for (const recessed of [false, true]) {
      const slab = SlabNode.parse({ polygon: [], recessed, recessedRimElevation: 0.3 })
      const group = buildSlabGeometry(slab, undefined, 'solid', false)
      expect(meshesOf(group)).toHaveLength(0)
    }
  })

  test('a polygon with fewer than three points builds an empty group', () => {
    const slab = SlabNode.parse({
      polygon: [
        [0, 0],
        [2, 0],
      ],
    })
    expect(meshesOf(buildSlabGeometry(slab, undefined, 'solid', false))).toHaveLength(0)
  })

  test('a zero-area polygon builds an empty group', () => {
    const slab = SlabNode.parse({
      polygon: [
        [0, 0],
        [1, 0],
        [2, 0],
        [1, 0],
      ],
    })
    expect(meshesOf(buildSlabGeometry(slab, undefined, 'solid', false))).toHaveLength(0)
  })

  test('a threshold strip collapses against its wall and builds empty', () => {
    const strip = thresholdStrip()
    const ctx = collapsedStripContext(strip)
    // The stored strip is valid, but wall seaming collapses its renderable polygon.
    expect(strip.polygon).toHaveLength(4)
    expect(
      getRenderableSlabPolygon(strip, slabPolygonContextFromGeometry(ctx)).length,
    ).toBeLessThan(3)

    const group = buildSlabGeometry(strip, ctx, 'rendered', true)
    expect(meshesOf(group)).toHaveLength(0)
  })

  test('a hole covering the whole slab builds an empty group', () => {
    const slab = SlabNode.parse({
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
      holes: [
        [
          [-1, -1],
          [3, -1],
          [3, 3],
          [-1, 3],
        ],
      ],
    })
    expect(meshesOf(buildSlabGeometry(slab, undefined, 'solid', false))).toHaveLength(0)
  })

  test('a slab with an interior hole still builds a top and a side mesh', () => {
    const slab = SlabNode.parse({
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      holes: [
        [
          [1, 1],
          [2, 1],
          [2, 2],
          [1, 2],
        ],
      ],
    })
    const meshes = meshesOf(buildSlabGeometry(slab, undefined, 'solid', false))
    expect(meshes.map((mesh) => mesh.userData.slotId)).toEqual(['surface', 'side'])
    for (const mesh of meshes) expect(triangleCount(mesh)).toBeGreaterThan(0)
  })

  test('rebuilding across collapse and recovery never throws and disposes cleanly', () => {
    const strip = thresholdStrip()
    const ctx = collapsedStripContext(strip)
    const widened = SlabNode.parse({
      ...strip,
      polygon: [
        [1.5, 1],
        [2.5, 1],
        [2.5, 2],
        [1.5, 2],
      ],
    })
    const counts: number[] = []
    for (let pass = 0; pass < 3; pass += 1) {
      for (const node of [strip, widened, strip]) {
        const group = buildSlabGeometry(node, ctx, 'rendered', true)
        counts.push(meshesOf(group).length)
        disposeGroup(group)
      }
    }
    expect(counts).toEqual([0, 2, 0, 0, 2, 0, 0, 2, 0])
  })
})

test('side paint overrides migrated edge, riser and underside refs', () => {
  const slab = SlabNode.parse({
    polygon: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ],
    slots: {
      side: 'scene:mat_new',
      edge: 'scene:mat_old',
      riser: 'scene:mat_old',
      underside: 'scene:mat_old',
    },
  })
  const ctx = geometryContext(SiteNode.parse({ id: 'site_paint' }))
  ctx.materials = {
    mat_new: { id: 'mat_new', name: 'New paint', material: { properties: { color: '#ff0000' } } },
    mat_old: { id: 'mat_old', name: 'Old paint', material: { properties: { color: '#0000ff' } } },
  }
  const group = buildSlabGeometry(slab, ctx, 'rendered', true)
  const sides = group.children.find((child) => child.userData.slotId === 'side') as Mesh
  expect((sides.material as MeshStandardMaterial).color.getHexString()).toBe('ff0000')
})

test('45-degree sloped slab splits surface vs side slots cleanly, drops sloped terrain fill, and draws 2D slope arrow', () => {
  const slab = SlabNode.parse({
    polygon: [
      [0, 0],
      [4, 0],
      [4, 2],
      [0, 2],
    ],
    elevation: 0.1,
    thickness: 0.1,
    fillToTerrain: true,
    slope: { direction: 0, pitch: 45 },
  })
  const ctx = geometryContext(SiteNode.parse({ id: 'site_sloped' }))
  const group = buildSlabGeometry(slab, ctx, 'rendered', true)
  const topMesh = group.children.find((child) => child.userData.slotId === 'surface') as Mesh
  const sideMeshes = group.children.filter((child) => child.userData.slotId === 'side') as Mesh[]
  expect(topMesh).toBeDefined()
  expect(topMesh.geometry.getAttribute('position').count).toBeGreaterThan(0)
  // Expect both the slab side mesh and the sloped fillToTerrain skirt mesh
  expect(sideMeshes.length).toBeGreaterThanOrEqual(2)
  const fillSkirt = sideMeshes[sideMeshes.length - 1]!
  const skirtPos = fillSkirt.geometry.getAttribute('position')
  let maxSkirtY = Number.NEGATIVE_INFINITY
  for (let i = 0; i < skirtPos.count; i++) {
    maxSkirtY = Math.max(maxSkirtY, skirtPos.getY(i))
  }
  // At x = 4 with 45° pitch and thickness 0.1, underside is 0.1 + 4 - 0.1 = 4.0
  expect(maxSkirtY).toBeCloseTo(4.0, 4)

  const plan = buildSlabFloorplan(slab, ctx)
  expect(plan?.kind).toBe('group')
  const paths = plan?.kind === 'group' ? plan.children.filter((child) => child.kind === 'path') : []
  // Body path + uphill direction arrow path
  expect(paths.length).toBe(2)
})

test('inline railing on a sloped slab follows the ramp surface', () => {
  const slab = SlabNode.parse({
    id: 'slab_sloped_rail',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 2],
      [0, 2],
    ],
    elevation: 0.1,
    thickness: 0.1,
    slope: { direction: 0, pitch: 45 }, // y(x) = 0.1 + x
    railing: [{ start: [0, 0], end: [4, 0] }],
  })
  const ctx = geometryContext(SiteNode.parse({ id: 'site_rail' }))
  const group = buildSlabGeometry(slab, ctx, 'rendered', true)
  const edgeMeshes = group.children.filter((child) => child.userData.slotId === 'edge') as Mesh[]
  expect(edgeMeshes.length).toBeGreaterThan(0)
  let maxY = Number.NEGATIVE_INFINITY
  for (const mesh of edgeMeshes) {
    const pos = mesh.geometry.getAttribute('position')
    for (let i = 0; i < pos.count; i++) maxY = Math.max(maxY, pos.getY(i))
  }
  // At x=4, slab top is 4.1 and railing height is 1.1 → top rail reaches ~5.2 (flat would stay ~1.2).
  expect(maxY).toBeGreaterThan(4.8)
})

test('2D floorplan slope arrow avoids interior holes and stays inside concave L-shaped slabs', () => {
  const parseArrowEndpoints = (d: string) => {
    const m = /^M ([-\d.e+]+) ([-\d.e+]+) L ([-\d.e+]+) ([-\d.e+]+)/.exec(d)
    if (!m) throw new Error(`Unexpected arrow path: ${d}`)
    return {
      start: [Number(m[1]), Number(m[2])] as [number, number],
      end: [Number(m[3]), Number(m[4])] as [number, number],
    }
  }
  const ctx = geometryContext(SiteNode.parse({ id: 'site_fp' }))

  // Slab with a big centered hole covering the polygon's vertex average (2, 2)
  const withHole = SlabNode.parse({
    id: 'slab_cutout',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
    holes: [
      [
        [1.2, 1.2],
        [2.8, 1.2],
        [2.8, 2.8],
        [1.2, 2.8],
      ],
    ],
    elevation: 0.1,
    thickness: 0.1,
    slope: { direction: 0, pitch: 15 },
  })
  const holePlan = buildSlabFloorplan(withHole, ctx)
  const holePaths =
    holePlan?.kind === 'group' ? holePlan.children.filter((c) => c.kind === 'path') : []
  expect(holePaths.length).toBe(2)
  const holeArrow = parseArrowEndpoints(holePaths[1]!.d)
  const midX = (holeArrow.start[0] + holeArrow.end[0]) / 2
  const midZ = (holeArrow.start[1] + holeArrow.end[1]) / 2
  const insideCenterHole = midX > 1.2 && midX < 2.8 && midZ > 1.2 && midZ < 2.8
  expect(insideCenterHole).toBe(false)

  // Concave L-shaped slab whose vertex average lies in the missing upper-right quadrant
  const lShape = SlabNode.parse({
    id: 'slab_l_shape',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 1],
      [1, 1],
      [1, 4],
      [0, 4],
    ],
    elevation: 0.1,
    thickness: 0.1,
    slope: { direction: 0, pitch: 10 },
  })
  const lPlan = buildSlabFloorplan(lShape, ctx)
  const lPaths = lPlan?.kind === 'group' ? lPlan.children.filter((c) => c.kind === 'path') : []
  expect(lPaths.length).toBe(2)
  const lArrow = parseArrowEndpoints(lPaths[1]!.d)
  for (const [ax, az] of [lArrow.start, lArrow.end]) {
    const inBottomArm = ax >= 0 && ax <= 4 && az >= 0 && az <= 1
    const inLeftArm = ax >= 0 && ax <= 1 && az >= 0 && az <= 4
    expect(inBottomArm || inLeftArm).toBe(true)
  }
})

test('2D floorplan slope arrow uses validated chord midpoint rather than raw outer centroid when a hole sits off-center', () => {
  const slab = SlabNode.parse({
    id: 'slab_hole_offset',
    polygon: [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ],
    holes: [
      [
        [5.2, 4],
        [7.5, 4],
        [7.5, 6],
        [5.2, 6],
      ],
    ],
    elevation: 0.1,
    thickness: 0.15,
    slope: { direction: 0, pitch: 10 },
  })
  const ctx = geometryContext(SiteNode.parse({ id: 'site_fp_offset' }))
  const plan = buildSlabFloorplan(slab, ctx)
  const paths = plan?.kind === 'group' ? plan.children.filter((c) => c.kind === 'path') : []
  expect(paths.length).toBe(2)
  const m = /^M ([-\d.e+]+) ([-\d.e+]+) L ([-\d.e+]+) ([-\d.e+]+)/.exec(paths[1]!.d)
  if (!m) throw new Error(`Unexpected arrow path: ${paths[1]!.d}`)
  const start: [number, number] = [Number(m[1]), Number(m[2])]
  const end: [number, number] = [Number(m[3]), Number(m[4])]
  for (const [x, z] of [start, end]) {
    const inHole = x > 5.2 + 1e-3 && x < 7.5 - 1e-3 && z > 4 + 1e-3 && z < 6 - 1e-3
    expect(inHole).toBe(false)
  }
  const midX = (start[0] + end[0]) / 2
  expect(midX).toBeLessThan(4.5)
})

test('plain-buffer slab supportHeightAt, fence terrainProfile, and fence-gate pickSupport follow sloped slabs (#1356 parity)', async () => {
  const { slabSupportHeightAt } = await import('../support-height')
  const { createHeadlessFenceContext, resolveFenceGeometryDependencies } = await import(
    '../../fence/plain-geometry'
  )
  const { resolveFenceFeatureGeometryDependenciesForNodes } = await import(
    '../../fence-feature/plain-geometry'
  )
  const { FenceGateNode, FenceNode, LevelNode } = await import('@pascal-app/core')

  const level = LevelNode.parse({ id: 'level_plain_slope', name: 'G', level: 0 })
  const pitchDeg = 10
  const tanPitch = Math.tan((pitchDeg * Math.PI) / 180)
  const slab = SlabNode.parse({
    id: 'slab_plain_slope',
    parentId: level.id,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    elevation: 0.2,
    thickness: 0.15,
    slope: { direction: 0, pitch: pitchDeg },
  })
  const fence = FenceNode.parse({
    id: 'fence_plain_slope',
    parentId: level.id,
    start: [1, 2],
    end: [5, 2],
    supportSlabId: slab.id,
  })
  const gate = FenceGateNode.parse({
    id: 'fence-gate_plain_slope',
    parentId: fence.id,
    center: 2,
    width: 1,
  })
  const nodes = {
    [level.id]: { ...level, children: [slab.id, fence.id] },
    [slab.id]: slab,
    [fence.id]: { ...fence, children: [gate.id] },
    [gate.id]: gate,
  }

  expect(slabSupportHeightAt(slab, 0, 2, nodes)).toBeCloseTo(0.2, 5)
  expect(slabSupportHeightAt(slab, 6, 2, nodes)).toBeCloseTo(0.2 + 6 * tanPitch, 5)
  expect(slabSupportHeightAt(slab, 8, 2, nodes)).toBeNull()

  const fenceCtx = createHeadlessFenceContext(fence, nodes)
  const fenceDeps = resolveFenceGeometryDependencies(fence, fenceCtx)
  expect(fenceDeps.lift).toBeCloseTo(0.2 + 1 * tanPitch, 5)
  expect(fenceDeps.terrainProfile).toBeDefined()
  expect(fenceDeps.terrainProfile![fenceDeps.terrainProfile!.length - 1]).toBeCloseTo(
    4 * tanPitch,
    4,
  )

  const gateDeps = resolveFenceFeatureGeometryDependenciesForNodes(gate, nodes)
  // Gate spans [1.5, 2.5] from fence.start (x=1) -> max relative height at x = 1 + 2.5 = 3.5 -> +2.5 * tanPitch
  expect(gateDeps.pickSupport).toBeCloseTo(2.5 * tanPitch, 4)
})

test('2D floorplan slope arrow stays centered under collinear edge subdivisions and grazing hole corners', () => {
  const ctx = geometryContext(SiteNode.parse({ id: 'site_fp_subdivided' }))
  const subdivided = SlabNode.parse({
    id: 'slab_subdivided_rect',
    polygon: [
      [0, 0],
      [6, 0],
      [6, 1],
      [6, 2],
      [6, 3],
      [6, 4],
      [0, 4],
    ],
    elevation: 0.1,
    thickness: 0.15,
    slope: { direction: 0, pitch: 10 },
  })
  const fpSub = buildSlabFloorplan(subdivided, ctx)
  const subPaths = fpSub?.kind === 'group' ? fpSub.children.filter((c) => c.kind === 'path') : []
  expect(subPaths.length).toBe(2)
  const m = /^M ([-\d.e+]+) ([-\d.e+]+) L ([-\d.e+]+) ([-\d.e+]+)/.exec(subPaths[1]!.d)
  if (!m) throw new Error(`Unexpected arrow path: ${subPaths[1]!.d}`)
  const midX = (Number(m[1]) + Number(m[3])) / 2
  const midZ = (Number(m[2]) + Number(m[4])) / 2
  expect(midX).toBeCloseTo(3, 4)
  expect(midZ).toBeCloseTo(2, 4)

  // Diamond hole whose top vertex grazes z = 2 tangentially from below: chord along z = 2 remains unbroken
  const grazingHole = SlabNode.parse({
    id: 'slab_grazing_hole',
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    holes: [
      [
        [3, 0.5],
        [4, 1.25],
        [3, 2.0],
        [2, 1.25],
      ],
    ],
    elevation: 0.1,
    thickness: 0.15,
    slope: { direction: 0, pitch: 10 },
  })
  const fpGraze = buildSlabFloorplan(grazingHole, ctx)
  const grazePaths =
    fpGraze?.kind === 'group' ? fpGraze.children.filter((c) => c.kind === 'path') : []
  expect(grazePaths.length).toBe(2)

  // Opposing V-notches: bottom reflex apex [1.0, 1.5] grazes z = 1.5 from below and
  // top reflex apex [2.0, 1.5] grazes z = 1.5 from above, leaving z = 1.5 as the ONLY
  // full-width [0, 3] solid chord. solidChordSpan must walk past the grazed s = +0.5 hit.
  const grazingReflexOuter = SlabNode.parse({
    id: 'slab_grazing_reflex_outer',
    polygon: [
      [0, 1.0],
      [0.8, 1.0],
      [1.0, 1.5],
      [1.2, 1.0],
      [3, 1.0],
      [3, 2.0],
      [2.2, 2.0],
      [2.0, 1.5],
      [1.8, 2.0],
      [0, 2.0],
    ],
    elevation: 0.1,
    thickness: 0.15,
    slope: { direction: 0, pitch: 10 },
  })
  const fpReflex = buildSlabFloorplan(grazingReflexOuter, ctx)
  const reflexPaths =
    fpReflex?.kind === 'group' ? fpReflex.children.filter((c) => c.kind === 'path') : []
  expect(reflexPaths.length).toBe(2)
  const mr = /^M ([-\d.e+]+) ([-\d.e+]+) L ([-\d.e+]+) ([-\d.e+]+)/.exec(reflexPaths[1]!.d)
  if (!mr) throw new Error(`Unexpected arrow path: ${reflexPaths[1]!.d}`)
  const reflexSpanX = Math.abs(Number(mr[3]) - Number(mr[1]))
  expect(reflexSpanX).toBeCloseTo(3 * 0.45, 4)
  expect((Number(mr[1]) + Number(mr[3])) / 2).toBeCloseTo(1.5, 4)
  expect((Number(mr[2]) + Number(mr[4])) / 2).toBeCloseTo(1.5, 4)
})

test('auto-mode straight fence and fence-gate with supportSurfaceNodeId follow sloped slab without supportSlabId', async () => {
  const { createHeadlessFenceContext, resolveFenceGeometryDependencies } = await import(
    '../../fence/plain-geometry'
  )
  const { resolveFenceFeatureGeometryDependenciesForNodes } = await import(
    '../../fence-feature/plain-geometry'
  )
  const { FenceGateNode, FenceNode } = await import('@pascal-app/core')

  const level = LevelNode.parse({ id: 'level_auto_surface_slope', name: 'G', level: 0 })
  const pitchDeg = 10
  const tanPitch = Math.tan((pitchDeg * Math.PI) / 180)
  const slab = SlabNode.parse({
    id: 'slab_auto_surface_slope',
    parentId: level.id,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    elevation: 0.2,
    thickness: 0.15,
    slope: { direction: 0, pitch: pitchDeg },
  })
  const fence = FenceNode.parse({
    id: 'fence_auto_surface_slope',
    parentId: level.id,
    start: [1, 2],
    end: [5, 2],
    surfaceMode: 'auto',
    supportSurfaceNodeId: slab.id,
  })
  const gate = FenceGateNode.parse({
    id: 'fence-gate_auto_surface_slope',
    parentId: fence.id,
    center: 2,
    width: 1,
  })
  const nodes = {
    [level.id]: { ...level, children: [slab.id, fence.id] },
    [slab.id]: slab,
    [fence.id]: { ...fence, children: [gate.id] },
    [gate.id]: gate,
  }

  const fenceCtx = createHeadlessFenceContext(fence, nodes)
  const fenceDeps = resolveFenceGeometryDependencies(fence, fenceCtx)
  expect(fenceDeps.lift).toBeCloseTo(0.2 + 1 * tanPitch, 5)
  expect(fenceDeps.terrainProfile).toBeDefined()
  expect(fenceDeps.terrainProfile![fenceDeps.terrainProfile!.length - 1]).toBeCloseTo(
    4 * tanPitch,
    4,
  )

  const gateDeps = resolveFenceFeatureGeometryDependenciesForNodes(gate, nodes)
  expect(gateDeps.pickSupport).toBeCloseTo(2.5 * tanPitch, 4)

  // When surfaceMode is 'auto' and supportSlabId is explicitly set (e.g. moved onto flatDeck or 'ground'),
  // a leftover supportSurfaceNodeId from an earlier 'selected' session must NOT hijack slope or lift.
  const flatDeck = SlabNode.parse({
    id: 'slab_flat_deck_b',
    parentId: level.id,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    elevation: 0.45,
    thickness: 0.15,
  })
  const movedFence = FenceNode.parse({
    ...fence,
    id: 'fence_moved_to_flat',
    surfaceMode: 'auto',
    supportSurfaceNodeId: slab.id,
    supportSlabId: flatDeck.id,
  })
  const movedGate = FenceGateNode.parse({
    ...gate,
    id: 'fence-gate_moved_to_flat',
    parentId: movedFence.id,
  })
  const movedNodes = {
    [level.id]: { ...level, children: [slab.id, flatDeck.id, movedFence.id] },
    [slab.id]: slab,
    [flatDeck.id]: flatDeck,
    [movedFence.id]: { ...movedFence, children: [movedGate.id] },
    [movedGate.id]: movedGate,
  }
  const movedCtx = createHeadlessFenceContext(movedFence, movedNodes)
  const movedDeps = resolveFenceGeometryDependencies(movedFence, movedCtx)
  expect(movedDeps.lift).toBeCloseTo(0.45, 5)
  expect(movedDeps.terrainProfile).toBeUndefined()
  const movedGateDeps = resolveFenceFeatureGeometryDependenciesForNodes(movedGate, movedNodes)
  expect(movedGateDeps.pickSupport).toBeCloseTo(0, 5)

  // Curved fence + gate hosted on a flat supportSlabId (over a higher sloped slab) keeps pickSupport = 0
  // in lockstep with the flat rendered gate leaves instead of sampling unpinned scene surfaces.
  const highRamp = SlabNode.parse({
    id: 'slab_high_overhang',
    parentId: level.id,
    polygon: [
      [1.5, 0],
      [4.5, 0],
      [4.5, 4],
      [1.5, 4],
    ],
    elevation: 1.5,
    thickness: 0.15,
    slope: { direction: 0, pitch: 10 },
  })
  const curvedOnFlatDeck = FenceNode.parse({
    ...movedFence,
    id: 'fence_curved_on_flat_deck',
    supportSurfaceNodeId: undefined,
    supportSlabId: flatDeck.id,
    curveOffset: 0.4,
  })
  const gateOnCurvedFlatDeck = FenceGateNode.parse({
    ...movedGate,
    id: 'fence-gate_curved_on_flat_deck',
    parentId: curvedOnFlatDeck.id,
  })
  const curvedFlatNodes = {
    ...movedNodes,
    [level.id]: { ...level, children: [slab.id, flatDeck.id, highRamp.id, curvedOnFlatDeck.id] },
    [highRamp.id]: highRamp,
    [curvedOnFlatDeck.id]: { ...curvedOnFlatDeck, children: [gateOnCurvedFlatDeck.id] },
    [gateOnCurvedFlatDeck.id]: gateOnCurvedFlatDeck,
  }
  const curvedFlatDeps = resolveFenceGeometryDependencies(
    curvedOnFlatDeck,
    createHeadlessFenceContext(curvedOnFlatDeck, curvedFlatNodes),
  )
  expect(curvedFlatDeps.terrainProfile).toBeUndefined()
  const curvedFlatGateDeps = resolveFenceFeatureGeometryDependenciesForNodes(
    gateOnCurvedFlatDeck,
    curvedFlatNodes,
  )
  expect(curvedFlatGateDeps.pickSupport).toBeCloseTo(0, 5)
})
