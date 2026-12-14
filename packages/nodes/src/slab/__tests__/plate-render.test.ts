import { beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearPlateSurfaceCaches,
  computePlateSurfacePartition,
  createTerrainField,
  encodeTerrainField,
  type GeometryContext,
  LevelNode,
  SiteNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { type Group, type Material, Mesh, Raycaster, Vector3 } from 'three'
import { createSlabDependencyTracker } from '../dependency-tracker'
import { buildSlabGeometry } from '../geometry'

const WOOD = 'library:wood-woodplank48'
const TILE = 'library:flooring-tiles3'
const TERRAZZO = 'library:flooring-terrazzo19'

function wall(id: string, start: [number, number], end: [number, number]) {
  return WallNode.parse({ id, parentId: 'level_1', start, end, thickness: 0.2, height: 2.5 })
}

function room(id: string, polygon: Array<[number, number]>, floor?: ZoneNode['floor']) {
  return ZoneNode.parse({
    id,
    parentId: 'level_1',
    name: id,
    polygon,
    spaceRole: 'room',
    ...(floor ? { floor } : {}),
  })
}

function context(children: AnyNode[]): GeometryContext {
  const site = SiteNode.parse({ id: 'site_1', children: ['building_1'] })
  const building = BuildingNode.parse({
    id: 'building_1',
    parentId: site.id,
    children: ['level_1'],
  })
  const level = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 0,
    height: 2.5,
    children: children.map((child) => child.id),
  })
  const nodes: Record<string, AnyNode> = {
    [site.id]: site,
    [building.id]: building,
    level_1: level,
  }
  for (const child of children) nodes[child.id] = child
  return {
    resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
    children: [],
    siblings: children.filter((child) => child.type === 'slab'),
    parent: level,
  }
}

function meshes(group: Group): Mesh[] {
  return group.children.filter((child): child is Mesh => child instanceof Mesh)
}

/** The mesh drawing the plate top directly above `point`, or null when masked. */
function topMeshAt(group: Group, point: readonly [number, number]): Mesh | null {
  for (const mesh of meshes(group)) {
    const position = mesh.geometry.getAttribute('position')
    for (let index = 0; index + 2 < position.count; index += 3) {
      const corners = [0, 1, 2].map((offset) => ({
        x: position.getX(index + offset),
        y: position.getY(index + offset),
        z: position.getZ(index + offset),
      }))
      const [a, b, c] = corners as [(typeof corners)[0], (typeof corners)[0], (typeof corners)[0]]
      // Only the flat top cap: horizontal, and wound so its normal points up.
      if (Math.abs(a.y - b.y) > 1e-9 || Math.abs(a.y - c.y) > 1e-9) continue
      const twice = (b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)
      if (twice >= -1e-12) continue
      const sign = (p: { x: number; z: number }, q: { x: number; z: number }) =>
        (q.x - p.x) * (point[1] - p.z) - (q.z - p.z) * (point[0] - p.x)
      const [s0, s1, s2] = [sign(a, b), sign(b, c), sign(c, a)]
      const negative = s0 < -1e-9 || s1 < -1e-9 || s2 < -1e-9
      const positive = s0 > 1e-9 || s1 > 1e-9 || s2 > 1e-9
      if (!(negative && positive)) return mesh
    }
  }
  return null
}

function roleAt(group: Group, point: readonly [number, number]): string | null {
  return (topMeshAt(group, point)?.userData.slotId as string | undefined) ?? null
}

function materialAt(group: Group, point: readonly [number, number]): Material | null {
  const mesh = topMeshAt(group, point)
  return mesh ? (mesh.material as Material) : null
}

/** Two 4 × 4 rooms sharing a divider; room A carries a finish region. */
function twoRoomScene(finishes: { a?: string; b?: string; region?: string } = {}) {
  const walls = [
    wall('wall_n', [0, 0], [8.2, 0]),
    wall('wall_e', [8.2, 0], [8.2, 4.2]),
    wall('wall_s', [8.2, 4.2], [0, 4.2]),
    wall('wall_w', [0, 4.2], [0, 0]),
    wall('wall_mid', [4.1, 0], [4.1, 4.2]),
  ]
  const zoneA = room(
    'zone_a',
    [
      [0, 0],
      [4.1, 0],
      [4.1, 4.2],
      [0, 4.2],
    ],
    {
      ...(finishes.a ? { finish: finishes.a } : {}),
      ...(finishes.region
        ? {
            regions: [
              {
                id: 'region_1',
                finish: finishes.region,
                polygon: [
                  [0.5, 0.5],
                  [2, 0.5],
                  [2, 2],
                  [0.5, 2],
                ],
              },
            ],
          }
        : {}),
    },
  )
  const zoneB = room(
    'zone_b',
    [
      [4.1, 0],
      [8.2, 0],
      [8.2, 4.2],
      [4.1, 4.2],
    ],
    finishes.b ? { finish: finishes.b } : undefined,
  )
  const plate = SlabNode.parse({
    id: 'slab_plate',
    parentId: 'level_1',
    boundary: 'auto',
    autoFromWalls: true,
    zoneIds: ['zone_a', 'zone_b'],
    elevation: 0.05,
    thickness: 0.2,
    polygon: [
      [-0.1, -0.1],
      [8.3, -0.1],
      [8.3, 4.3],
      [-0.1, 4.3],
    ],
  })
  const manual = SlabNode.parse({
    id: 'slab_manual',
    parentId: 'level_1',
    elevation: 0.05,
    thickness: 0.05,
    polygon: [
      [6, 2],
      [7.5, 2],
      [7.5, 3.5],
      [6, 3.5],
    ],
  })
  return { plate, ctx: context([...walls, zoneA, zoneB, plate, manual]) }
}

describe('floor plate rendering', () => {
  beforeEach(() => {
    clearPlateSurfaceCaches()
  })

  test('draws each room finish, the region and the plate slot on the same top', () => {
    const { plate, ctx } = twoRoomScene({ a: WOOD, b: TILE, region: TERRAZZO })
    const group = buildSlabGeometry(plate, ctx, 'rendered', true)

    expect(roleAt(group, [1, 1])).toBe('room:zone_a/region_1')
    expect(roleAt(group, [3, 3])).toBe('room:zone_a')
    expect(roleAt(group, [0.6, 3.5])).toBe('room:zone_a')
    expect(roleAt(group, [5, 1])).toBe('room:zone_b')
    expect(roleAt(group, [7, 1])).toBe('room:zone_b')
    // Under the divider wall and the outer wall the plate draws its own slot.
    expect(roleAt(group, [4.1, 2])).toBe('surface')
    expect(roleAt(group, [0, 2])).toBe('surface')
    // The manual slab covers the plate top here, so the plate draws nothing.
    expect(roleAt(group, [6.75, 2.75])).toBeNull()

    const roles = meshes(group).map((mesh) => mesh.userData.slotId as string)
    expect(roles).toEqual([
      'room:zone_a/region_1',
      'room:zone_a',
      'room:zone_b',
      'surface',
      'edge',
      'underside',
    ])
    // Six meshes, four materials: the plate's `surface` default is the same
    // wood room A is painted with, and `edge`/`underside` share the side default.
    expect(new Set(meshes(group).map((mesh) => (mesh.material as Material).uuid)).size).toBe(4)
  })

  test('rooms painted alike share one material instance, so batches stay whole', () => {
    const { plate, ctx } = twoRoomScene({ a: WOOD, b: WOOD })
    const group = buildSlabGeometry(plate, ctx, 'rendered', true)
    expect(materialAt(group, [3, 3])).toBe(materialAt(group, [5, 1])!)
    const tiled = twoRoomScene({ a: WOOD, b: TILE })
    clearPlateSurfaceCaches()
    const mixed = buildSlabGeometry(tiled.plate, tiled.ctx, 'rendered', true)
    expect(materialAt(mixed, [3, 3])).not.toBe(materialAt(mixed, [5, 1])!)
  })

  test('the top and its UVs are identical across two builds', () => {
    const { plate, ctx } = twoRoomScene({ a: WOOD, b: TILE, region: TERRAZZO })
    const first = buildSlabGeometry(plate, ctx, 'rendered', true)
    clearPlateSurfaceCaches()
    const second = buildSlabGeometry(plate, ctx, 'rendered', true)
    const dump = (group: Group) =>
      meshes(group).map((mesh) => [
        mesh.userData.slotId,
        Array.from(mesh.geometry.getAttribute('position').array as Float32Array),
        Array.from(mesh.geometry.getAttribute('uv').array as Float32Array),
      ])
    expect(dump(second)).toEqual(dump(first))
  })

  test('a finish keeps the plate UV mapping, so it tiles across the room', () => {
    const { plate, ctx } = twoRoomScene({ a: WOOD, b: TILE })
    const group = buildSlabGeometry(plate, ctx, 'rendered', true)
    const mesh = topMeshAt(group, [3, 3])!
    const position = mesh.geometry.getAttribute('position')
    const uv = mesh.geometry.getAttribute('uv')
    // The slab cap maps UVs to metres as (x, −z) — unchanged by the partition.
    for (let index = 0; index < position.count; index += 1) {
      expect(uv.getX(index)).toBeCloseTo(position.getX(index), 5)
      expect(uv.getY(index)).toBeCloseTo(-position.getZ(index), 5)
    }
  })

  test('an unfinished plate keeps a single surface mesh', () => {
    const { plate, ctx } = twoRoomScene()
    const group = buildSlabGeometry(plate, ctx, 'rendered', true)
    expect(meshes(group).map((mesh) => mesh.userData.slotId)).toEqual([
      'surface',
      'edge',
      'underside',
    ])
  })

  test('a manual slab still renders exactly two meshes', () => {
    const manual = SlabNode.parse({
      id: 'slab_manual_only',
      parentId: 'level_1',
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
      ],
    })
    const group = buildSlabGeometry(manual, context([manual]), 'rendered', true)
    expect(meshes(group).map((mesh) => mesh.userData.slotId)).toEqual(['surface', 'side'])
  })
})

describe('plate side exposure rendering', () => {
  beforeEach(() => {
    clearPlateSurfaceCaches()
  })

  test('splits the sides into edge, riser and underside', () => {
    const plate = SlabNode.parse({
      id: 'slab_upper',
      parentId: 'level_1',
      boundary: 'auto',
      autoFromWalls: true,
      zoneIds: ['zone_upper'],
      elevation: 0.05,
      thickness: 0.2,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    const lower = SlabNode.parse({
      id: 'slab_lower',
      parentId: 'level_1',
      boundary: 'auto',
      autoFromWalls: true,
      zoneIds: ['zone_lower'],
      elevation: -0.25,
      thickness: 0.2,
      polygon: [
        [4, 0],
        [8, 0],
        [8, 4],
        [4, 4],
      ],
    })
    const nodes = [
      wall('wall_n', [0, 0], [4, 0]),
      room('zone_upper', [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ]),
      room('zone_lower', [
        [4, 0],
        [8, 0],
        [8, 4],
        [4, 4],
      ]),
      plate,
      lower,
    ]
    const group = buildSlabGeometry(plate, context(nodes), 'rendered', true)
    const byRole = new Map(meshes(group).map((mesh) => [mesh.userData.slotId as string, mesh]))
    expect([...byRole.keys()].sort()).toEqual(['edge', 'riser', 'surface', 'underside'])

    // Every riser triangle sits on the east edge, where the step down is.
    const riser = byRole.get('riser')!.geometry.getAttribute('position')
    for (let index = 0; index < riser.count; index += 1) expect(riser.getX(index)).toBeCloseTo(4, 6)
    // The downturn closes below the soffit with a bottom and back returns.
    const underside = byRole.get('underside')!.geometry.getAttribute('position')
    for (let index = 0; index < underside.count; index += 1) {
      expect(underside.getY(index)).toBeGreaterThanOrEqual(-0.250001)
      expect(underside.getY(index)).toBeLessThanOrEqual(-0.149999)
    }
    // The north edge (under the wall) and the outer edges draw with `edge`.
    const edge = byRole.get('edge')!.geometry.getAttribute('position')
    let onNorth = 0
    for (let index = 0; index < edge.count; index += 1) {
      if (Math.abs(edge.getZ(index)) < 1e-6) onNorth += 1
    }
    expect(onNorth).toBeGreaterThan(0)
  })
})

test('only the wall draws the underpinned part of a solid plate perimeter', () => {
  const facade = {
    ...wall('wall_front', [1, 0], [3, 0]),
    underpinning: { rim: 0.02, stem: 0.14 },
    fillToTerrain: true,
  }
  const plate = SlabNode.parse({
    id: 'slab_house',
    parentId: 'level_1',
    boundary: 'auto',
    plateRole: 'base',
    elevation: 0.2,
    thickness: 0.1,
    foundation: { type: 'solid' },
    polygon: [
      [0, -0.1],
      [4, -0.1],
      [4, 3],
      [0, 3],
    ],
  })
  const build = (walls: WallNode[]) => {
    const group = buildSlabGeometry(plate, context([...walls, plate]), 'rendered', false)
    group.updateMatrixWorld(true)
    return (x: number, y: number) =>
      new Raycaster(new Vector3(x, y, -1), new Vector3(0, 0, 1), 0, 1)
        .intersectObject(group, true)
        .map((hit) => hit.object.userData.slotId)
  }
  const original = build([])
  const clipped = build([facade])
  for (const [height, slot] of [
    [0.15, 'edge'],
    [0.075, 'foundation'],
  ] as const) {
    expect(original(2.12, height)).toContain(slot)
    expect(clipped(2.12, height)).toEqual([])
    expect(clipped(0.52, height)).toContain(slot)
    expect(clipped(3.52, height)).toContain(slot)
  }
  const noStem = { ...facade, underpinning: undefined }
  const level = context([facade, plate]).parent!
  const nodes = { [level.id]: level, [plate.id]: plate, [facade.id]: facade }
  expect(createSlabDependencyTracker(nodes)({ ...nodes, [facade.id]: noStem })).toContain(plate.id)
  expect(build([noStem])(2.12, 0.15)).toContain('edge')
  // The concrete below the short stem still reaches the ground.
  expect(clipped(2.12, 0.015)).toContain('foundation')
})

test('rotated facades keep underpinned perimeter ownership across oblique angles', () => {
  const rotate = ([x, z]: readonly [number, number], deg: number): [number, number] => {
    const rad = (deg * Math.PI) / 180
    const c = Math.cos(rad)
    const s = Math.sin(rad)
    return [x * c - z * s, x * s + z * c]
  }
  for (const deg of [0, 10, 20, 30, 40, 50]) {
    clearPlateSurfaceCaches()
    const facade = {
      ...wall('wall_front', rotate([1, 0], deg), rotate([3, 0], deg)),
      underpinning: { rim: 0.02, stem: 0.14 },
      fillToTerrain: true,
    }
    const plate = SlabNode.parse({
      id: 'slab_house',
      parentId: 'level_1',
      boundary: 'auto',
      plateRole: 'base',
      elevation: 0.2,
      thickness: 0.1,
      foundation: { type: 'solid' },
      polygon: [
        [0, -0.1],
        [4, -0.1],
        [4, 3],
        [0, 3],
      ].map((p) => rotate(p as [number, number], deg)),
    })
    const partition = computePlateSurfacePartition(plate, {
      slabs: [plate],
      zones: [],
      walls: [facade],
      openings: [],
      resolve: () => undefined,
    })
    const underpinned = partition.sides.filter((side) => side.underpinning)
    expect(underpinned).toHaveLength(1)
    expect(
      Math.hypot(
        underpinned[0]!.end[0] - underpinned[0]!.start[0],
        underpinned[0]!.end[1] - underpinned[0]!.start[1],
      ),
    ).toBeCloseTo(2, 2)
    expect(underpinned[0]!.underpinning).toEqual({
      top: 0.2,
      bottom: expect.closeTo(0.04, 6),
    })

    const group = buildSlabGeometry(plate, context([facade, plate]), 'rendered', false)
    group.updateMatrixWorld(true)
    const rad = (deg * Math.PI) / 180
    const dir = new Vector3(-Math.sin(rad), 0, Math.cos(rad)).normalize()
    const cast = (u: number, y: number) => {
      const [ox, oz] = rotate([u, -1], deg)
      return new Raycaster(new Vector3(ox, y, oz), dir, 0, 2)
        .intersectObject(group, true)
        .map((hit) => hit.object.userData.slotId)
    }
    for (const [height, slot] of [
      [0.15, 'edge'],
      [0.075, 'foundation'],
    ] as const) {
      expect(cast(2.12, height)).toEqual([])
      expect(cast(0.52, height)).toContain(slot)
      expect(cast(3.52, height)).toContain(slot)
    }
    expect(cast(2.12, 0.015)).toContain('foundation')
  }
})

test('an adjacent exterior slab abutting an underpinned wall is not clipped by that wall stem', () => {
  clearPlateSurfaceCaches()
  const facade = {
    ...wall('wall_front', [1, 0], [3, 0]),
    underpinning: { rim: 0.02, stem: 0.14 },
    fillToTerrain: true,
  }
  const porch = SlabNode.parse({
    id: 'slab_porch',
    parentId: 'level_1',
    boundary: 'auto',
    plateRole: 'platform',
    elevation: 0.2,
    thickness: 0.1,
    foundation: { type: 'solid' },
    polygon: [
      [1, -1.5],
      [3, -1.5],
      [3, -0.1],
      [1, -0.1],
    ],
  })
  const partition = computePlateSurfacePartition(porch, {
    slabs: [porch],
    zones: [],
    walls: [facade],
    openings: [],
    resolve: () => undefined,
  })
  expect(partition.sides.some((side) => side.underpinning)).toBe(false)
})

test('fillToTerrain underpinning clips both flat and sloped lower terrain skirts even 0.1 mm inside face tolerance', () => {
  const buildWithField = (heights: (x: number, z: number) => number) => {
    clearPlateSurfaceCaches()
    const field = createTerrainField({ cols: 11, rows: 11, spacing: 1, origin: [-3, -3] })
    for (let row = 0; row < field.rows; row += 1) {
      for (let col = 0; col < field.cols; col += 1) {
        const x = field.origin[0] + col * field.spacing
        const z = field.origin[1] + row * field.spacing
        field.heights[row * field.cols + col] = Math.round(heights(x, z) / field.step)
      }
    }
    const facade = {
      ...wall('wall_front', [1, 0], [3, 0]),
      underpinning: { rim: 0.02, stem: 0.14 },
      fillToTerrain: true,
    }
    const plate = SlabNode.parse({
      id: 'slab_house',
      parentId: 'level_1',
      boundary: 'auto',
      plateRole: 'base',
      elevation: 0.2,
      thickness: 0.1,
      foundation: { type: 'solid' },
      polygon: [
        [0, -0.1 + 1e-4],
        [4, -0.1 + 1e-4],
        [4, 3],
        [0, 3],
      ],
    })
    const baseCtx = context([facade, plate])
    const site = SiteNode.parse({
      id: 'site_1',
      children: ['building_1'],
      terrain: encodeTerrainField(field),
    })
    const updatedNodes: Record<string, AnyNode> = {
      [site.id]: site,
      building_1: baseCtx.resolve('building_1' as AnyNodeId)!,
      level_1: baseCtx.parent!,
      [facade.id]: facade,
      [plate.id]: plate,
    }
    const ctx: GeometryContext = {
      ...baseCtx,
      resolve: (id) => updatedNodes[id],
    }
    const group = buildSlabGeometry(plate, ctx, 'rendered', false)
    group.updateMatrixWorld(true)
    return (x: number, y: number) =>
      new Raycaster(new Vector3(x, y, -1), new Vector3(0, 0, 1), 0, 1)
        .intersectObject(group, true)
        .map((hit) => hit.object.userData.slotId)
  }

  // Case 1: flat terrain at y = -0.1 drops stem past fixed bottom (0.04) down to terrain (-0.1).
  const flatCast = buildWithField(() => -0.1)
  expect(flatCast(2.12, 0.15)).toEqual([])
  expect(flatCast(2.12, 0.015)).toEqual([])
  expect(flatCast(0.52, 0.015)).toContain('foundation')
  expect(flatCast(3.52, 0.015)).toContain('foundation')

  // Case 2: sloped terrain descending eastward (x=1 at y=0, x=3 at y=-0.2) clips diagonally.
  const slopedCast = buildWithField((x) => (x <= 1 ? 0 : x >= 3 ? -0.2 : -0.1 * (x - 1)))
  expect(slopedCast(2.5, -0.05)).toEqual([])
  expect(slopedCast(0.5, -0.05)).toEqual([])
  expect(slopedCast(3.5, -0.05)).toContain('foundation')

  // Case 3: thick plate extending below a sloping terrain-extended stem retains the exposed wedge below the higher stem endpoint.
  const thickPlate = SlabNode.parse({
    id: 'slab_thick_slope',
    parentId: 'level_1',
    boundary: 'auto',
    plateRole: 'base',
    elevation: 0.2,
    thickness: 0.4, // bottom = -0.2
    foundation: { type: 'solid' },
    polygon: [
      [0, -0.1 + 1e-4],
      [4, -0.1 + 1e-4],
      [4, 3],
      [0, 3],
    ],
  })
  const slopedStemWall = {
    ...wall('wall_slope_wedge', [1, 0], [2, 0]),
    underpinning: { rim: 0.02, stem: 0.14 }, // fixed bottom = 0.04 at x=1, sloping down to -0.3 at x=2
    fillToTerrain: true,
  }
  const wedgeField = createTerrainField({ cols: 9, rows: 9, spacing: 1, origin: [-2, -2] })
  for (let r = 0; r < wedgeField.rows; r += 1) {
    for (let c = 0; c < wedgeField.cols; c += 1) {
      const wx = wedgeField.origin[0] + c * wedgeField.spacing
      const h = wx <= 1 ? 0.1 : wx >= 2 ? -0.3 : 0.1 - 0.4 * (wx - 1)
      wedgeField.heights[r * wedgeField.cols + c] = Math.round(h / wedgeField.step)
    }
  }
  const baseCtx = context([slopedStemWall, thickPlate])
  const wedgeSite = SiteNode.parse({
    id: 'site_1',
    children: ['building_1'],
    terrain: encodeTerrainField(wedgeField),
  })
  const wedgeNodes: Record<string, AnyNode> = {
    [wedgeSite.id]: wedgeSite,
    building_1: baseCtx.resolve('building_1' as AnyNodeId)!,
    level_1: baseCtx.parent!,
    [slopedStemWall.id]: slopedStemWall,
    [thickPlate.id]: thickPlate,
  }
  const wedgeGroup = buildSlabGeometry(
    thickPlate,
    { ...baseCtx, resolve: (id) => wedgeNodes[id] },
    'rendered',
    false,
  )
  wedgeGroup.updateMatrixWorld(true)
  const hitWedge = (x: number, y: number) =>
    new Raycaster(new Vector3(x, y, -1), new Vector3(0, 0, 1), 0, 1)
      .intersectObject(wedgeGroup, true)
      .map((hit) => hit.object.userData.slotId)
  // At x=1.1, stem bottom is above 0.0 while slab bottom is -0.2 -> plate edge MUST still appear at y=-0.05!
  expect(hitWedge(1.1, -0.05)).toContain('edge')
  // At x=1.9, stem dropped below -0.2 -> plate edge is fully hidden at y=-0.05.
  expect(hitWedge(1.9, -0.05)).toEqual([])
  wedgeGroup.traverse((obj) => {
    if (obj instanceof Mesh) obj.geometry.dispose()
  })

  // Case 4: thickness 0.35m (bottom = -0.15) crosses the slope mid-station at x=1.625 inside [1.5, 1.75];
  // the covered [1.625, 1.75] solid skirt strip must still be clipped cleanly while the exposed [1.5, 1.625] wedge remains.
  clearPlateSurfaceCaches()
  const crossPlate = SlabNode.parse({
    ...thickPlate,
    id: 'slab_mid_cross_slope',
    thickness: 0.35, // bottom = -0.15
  })
  const crossNodes: Record<string, AnyNode> = {
    [wedgeSite.id]: wedgeSite,
    building_1: baseCtx.resolve('building_1' as AnyNodeId)!,
    level_1: baseCtx.parent!,
    [slopedStemWall.id]: slopedStemWall,
    [crossPlate.id]: crossPlate,
  }
  const crossGroup = buildSlabGeometry(
    crossPlate,
    { ...baseCtx, resolve: (id) => crossNodes[id] },
    'rendered',
    false,
  )
  crossGroup.updateMatrixWorld(true)
  const hitCross = (x: number, y: number) =>
    new Raycaster(new Vector3(x, y, -1), new Vector3(0, 0, 1), 0, 1)
      .intersectObject(crossGroup, true)
      .map((hit) => hit.object.userData.slotId)
  expect(hitCross(1.55, -0.135)).toContain('edge')
  expect(hitCross(1.68, -0.16)).toEqual([])
  crossGroup.traverse((obj) => {
    if (obj instanceof Mesh) obj.geometry.dispose()
  })
})
