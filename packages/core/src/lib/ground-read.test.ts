import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  createTerrainField,
  encodeTerrainField,
  FLAT_GROUND,
  getRenderableSlabPolygon,
  ItemNode,
  LevelNode,
  levelLocalToWorldXZ,
  PlantingNode,
  planPlanting,
  RockNode,
  resolvePlantingAccept,
  resolvePlantingGround,
  resolveSiteGround,
  rockSlabHoles,
  SiteNode,
  SlabNode,
  useScene,
  WallNode,
  withHostedCutterHoles,
} from '../index'
import { editRecord } from '../runtime/record-edits'
import { pointInPolygon, pointOnPolygonBoundary } from '../systems/slab/slab-support'
import { levelFrame } from './building-footprint'
import { groundLevelOf } from './ground-level'
import { resolveGroundSlab } from './ground-read'

type Point = [number, number]
const rectangle = (x0: number, z0: number, x1: number, z1: number): Point[] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const site = SiteNode.parse({ id: 'site_ground' })
const scene = (...nodes: AnyNode[]) =>
  Object.fromEntries(
    nodes.map((node) => [
      node.id,
      'children' in node
        ? {
            ...node,
            children: nodes.filter((child) => child.parentId === node.id).map((child) => child.id),
          }
        : node,
    ]),
  ) as Record<string, AnyNode>

// Provenance: main's rendered Site plane is -0.05; its slab schema defines elevation
// as the top and thickness downward. The quarter-turn examples are analytical Site
// coordinates, not results copied from the frame or ground implementation.
describe('garden ground on main', () => {
  test('a flat Site uses its rendered plane without changing the generator fixture datum', () => {
    const ground = resolveSiteGround(site.id, scene(site))
    expect(ground.heightAt(0, 0)).toBe(-0.05)
    expect(ground.heightAt(12, -8)).toBe(-0.05)
    expect(FLAT_GROUND.heightAt(12, -8)).toBe(0)
  })

  test('reads slab tops, not undersides, and holes reveal the next support or the Site', () => {
    const lower = SlabNode.parse({
      id: 'slab_lower',
      parentId: site.id,
      polygon: rectangle(-4, -4, 4, 4),
      elevation: 0.4,
      thickness: 0.3,
    })
    const upper = SlabNode.parse({
      id: 'slab_upper_support',
      parentId: site.id,
      polygon: rectangle(-3, -3, 3, 3),
      holes: [rectangle(-1, -1, 1, 1)],
      elevation: 1.2,
      thickness: 0.8,
    })
    const ground = resolveSiteGround(site.id, scene(site, lower, upper))
    expect(ground.heightAt(2, 0)).toBe(1.2)
    expect(ground.heightAt(0, 0)).toBe(0.4)
    expect(ground.heightAt(3.5, 0)).toBe(0.4)
    expect(ground.heightAt(5, 0)).toBe(-0.05)
    expect(resolveSiteGround(site.id, scene(site, upper)).heightAt(0, 0)).toBe(-0.05)
    expect(
      resolveSiteGround(site.id, scene(site, lower, { ...upper, thickness: 0.1 })).heightAt(2, 0),
    ).toBe(1.2)
    expect(ground.regionAt?.(2, 0)).not.toBe(ground.regionAt?.(0, 0))
  })

  test('coplanar neighboring slabs do not invent a vertical face at their seam', () => {
    const west = SlabNode.parse({
      id: 'slab_west',
      parentId: site.id,
      polygon: rectangle(-2, -2, 0, 2),
      elevation: 0.5,
    })
    const east = SlabNode.parse({
      id: 'slab_east',
      parentId: site.id,
      polygon: rectangle(0, -2, 2, 2),
      elevation: 0.5,
    })
    const ground = resolveSiteGround(site.id, scene(site, west, east))
    expect(ground.heightAt(-0.1, 0)).toBe(0.5)
    expect(ground.heightAt(0.1, 0)).toBe(0.5)
    expect(ground.regionAt?.(-0.1, 0)).toBe(ground.regionAt?.(0.1, 0))
  })

  test('supports the rendered wall-band extension of a manual slab, not only its stored ring', () => {
    const building = BuildingNode.parse({ id: 'building_wall_band', parentId: site.id })
    const level = LevelNode.parse({ id: 'level_wall_band', parentId: building.id, level: 0 })
    const slab = SlabNode.parse({
      id: 'slab_wall_band',
      parentId: level.id,
      polygon: rectangle(0, 0, 4, 3),
      elevation: 0.05,
      thickness: 0.05,
      autoFromWalls: false,
    })
    const walls = [
      WallNode.parse({
        id: 'wall_band_front',
        parentId: level.id,
        start: [0, 0],
        end: [4, 0],
        thickness: 0.1,
      }),
      WallNode.parse({
        id: 'wall_band_right',
        parentId: level.id,
        start: [4, 0],
        end: [4, 3],
        thickness: 0.1,
      }),
      WallNode.parse({
        id: 'wall_band_rear',
        parentId: level.id,
        start: [4, 3],
        end: [0, 3],
        thickness: 0.1,
      }),
      WallNode.parse({
        id: 'wall_band_left',
        parentId: level.id,
        start: [0, 3],
        end: [0, 0],
        thickness: 0.3,
      }),
    ]
    // Fixture control through main's public render polygon. The independent
    // expected facade is centreline x=0 minus half the 0.3 m wall thickness.
    const rendered = getRenderableSlabPolygon(slab, { walls, siblingSlabs: [] })
    expect(Math.min(...rendered.map(([x]) => x))).toBeCloseTo(-0.15, 9)
    const ground = resolveSiteGround(site.id, scene(site, building, level, slab, ...walls))
    expect(ground.heightAt(-0.1, 1.5)).toBe(0.05)
    expect(ground.heightAt(-0.2, 1.5)).toBe(-0.05)
    expect(ground.heightAt(2, 1.5)).toBe(0.05)

    const thinWalls = walls.map((wall) => ({ ...wall, thickness: 0.1 }))
    const changed = resolveSiteGround(site.id, scene(site, building, level, slab, ...thinWalls))
    expect(changed.heightAt(-0.1, 1.5)).toBe(-0.05)
  })

  test('a hosted through-cutter opens the rendered slab for ground and a contained planting crown', () => {
    const slab = SlabNode.parse({
      id: 'slab_cut_support',
      parentId: site.id,
      polygon: rectangle(0, 0, 10, 10),
      elevation: 1,
      thickness: 1,
      holes: [],
    })
    const cutter = ItemNode.parse({
      id: 'item_ground_cut',
      parentId: slab.id,
      position: [5, 0, 5],
      asset: {
        id: 'ground-cut-fixture',
        category: 'test',
        name: 'Ground opening',
        thumbnail: '',
        src: 'https://example.invalid/ground-cut.glb',
        dimensions: [2, 2, 2],
      },
      source: {
        kind: 'script',
        script: 'a'.repeat(64),
        artifact: 'b'.repeat(64),
        manifest: {
          bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
          triangles: 12,
          cutters: [{ host: 'mounted', polygon: rectangle(-1, -1, 1, 1), minY: -1, maxY: 1 }],
        },
      },
    })
    const bed = PlantingNode.parse({ id: 'planting_cut_support', parentId: site.id, area: 12 })
    const nodes = scene(site, slab, cutter, bed)
    // A two-metre cutter centred at (5,5) gives [4,6]², without persisting a hole.
    expect(withHostedCutterHoles(slab, nodes).holes).toContainEqual(rectangle(4, 4, 6, 6))
    expect(slab.holes).toEqual([])
    const ground = resolveSiteGround(site.id, nodes)
    const accept = resolvePlantingAccept(bed, nodes)
    expect(ground.heightAt(5, 5)).toBe(-0.05)
    expect(ground.heightAt(3, 5)).toBe(1)
    expect(ground.regionAt?.(5, 5)).not.toBe(ground.regionAt?.(3, 5))
    expect(accept(5, 5, 0.2)).toBe(true)
    expect(accept(4.1, 5, 0.2)).toBe(false)
    expect(accept(3, 5, 0.2)).toBe(false)

    const moved = scene(site, slab, { ...cutter, position: [7, 0, 5] }, bed)
    expect(resolveSiteGround(site.id, moved).heightAt(5, 5)).toBe(1)
    expect(resolveSiteGround(site.id, moved).heightAt(7, 5)).toBe(-0.05)
    expect(resolvePlantingAccept(bed, moved)(5, 5, 0.2)).toBe(false)
    expect(resolvePlantingAccept(bed, moved)(7, 5, 0.2)).toBe(true)
    const removed = scene(site, slab, bed)
    expect(resolveSiteGround(site.id, removed).heightAt(5, 5)).toBe(1)
    expect(resolvePlantingAccept(bed, removed)(5, 5, 0.2)).toBe(false)

    const above = scene(site, slab, { ...cutter, position: [5, 2, 5] }, bed)
    expect(resolveSiteGround(site.id, above).heightAt(5, 5)).toBe(1)
    expect(resolvePlantingAccept(bed, above)(5, 5, 0.2)).toBe(false)
  })

  test('composes building yaw, translation and level offset, excluding upper floors and other Sites', () => {
    const building = BuildingNode.parse({
      id: 'building_ground',
      parentId: site.id,
      position: [10, 1.5, -3],
      rotation: [0, Math.PI / 2, 0],
      groundLevelId: 'level_ground',
    })
    const level = LevelNode.parse({
      id: 'level_ground',
      parentId: building.id,
      level: 0,
      height: 3,
      baseElevation: 0.4,
    })
    const upper = LevelNode.parse({
      id: 'level_roof',
      parentId: building.id,
      level: 1,
      height: 3,
    })
    const floor = SlabNode.parse({
      id: 'slab_ground_floor',
      parentId: level.id,
      polygon: rectangle(0, 0, 6, 4),
      holes: [rectangle(2, 1, 4, 3)],
      elevation: 0.6,
      thickness: 0.2,
    })
    const roof = SlabNode.parse({
      id: 'slab_roof',
      parentId: upper.id,
      polygon: rectangle(-5, -5, 12, 12),
      elevation: 0.9,
    })
    const otherSite = SiteNode.parse({ id: 'site_unrelated' })
    const foreign = SlabNode.parse({
      id: 'slab_foreign',
      parentId: otherSite.id,
      polygon: rectangle(-100, -100, 100, 100),
      elevation: 20,
    })
    const nodes = scene(site, building, level, upper, floor, roof, otherSite, foreign)
    const ground = resolveSiteGround(site.id, nodes)
    // Local (1,1) -> (11,-4), top 1.5 + 0.4 + 0.6.
    expect(ground.heightAt(11, -4)).toBeCloseTo(2.5, 9)
    // Local (3,2) is the hole, local (9,2) is beneath upper-floor-only coverage.
    expect(ground.heightAt(12, -6)).toBe(-0.05)
    expect(ground.heightAt(12, -12)).toBe(-0.05)
    expect(ground.heightAt(1, 1)).toBe(-0.05)
    expect(resolveSiteGround(otherSite.id, nodes).heightAt(11, -4)).toBe(20)

    const bed = PlantingNode.parse({ area: 12, parentId: site.id })
    const accept = resolvePlantingAccept(bed, nodes, FLAT_GROUND)
    expect(accept(11, -4, 0.2)).toBe(false)
    expect(accept(12, -6, 0.2)).toBe(true)
    expect(accept(11.1, -6, 0.2)).toBe(false)
    expect(accept(12, -12, 0.2)).toBe(true)
  })

  test('keeps main’s existing persisted single-grid terrain without importing lab terrain nodes', () => {
    const field = createTerrainField({ origin: [0, 0], cols: 3, rows: 3, spacing: 1, step: 0.01 })
    // Plane y = 1 + x/2 + z/4, exact on either triangulation of each cell.
    field.heights.set([100, 150, 200, 125, 175, 225, 150, 200, 250])
    const sculpted = { ...site, terrain: encodeTerrainField(field) }
    const ground = resolveSiteGround(site.id, scene(sculpted))
    expect(ground.heightAt(0.5, 1.5)).toBeCloseTo(1.625, 9)
    expect(ground.heightAt(1.5, 0.5)).toBeCloseTo(1.875, 9)
  })

  test('planting roots use the same slab height while lawns remain plantable', () => {
    const lawn = SlabNode.parse({
      id: 'slab_lawn',
      parentId: site.id,
      polygon: rectangle(-20, -20, 20, 20),
      elevation: 0.8,
      metadata: { flatwork: 'lawn' },
    })
    const bed = PlantingNode.parse({ id: 'planting_ground', parentId: site.id, area: 12, seed: 19 })
    const nodes = scene(site, lawn, bed)
    const ground = resolvePlantingGround(bed, nodes)
    const raised = planPlanting(bed, ground, resolvePlantingAccept(bed, nodes, ground))
    const flat = planPlanting(bed, FLAT_GROUND)
    expect(raised.placements.length).toBeGreaterThan(0)
    expect(raised.placements.length).toBe(flat.placements.length)
    raised.placements.forEach((plant, i) => {
      const reference = flat.placements[i]!
      expect([plant.x, plant.z, plant.species]).toEqual([
        reference.x,
        reference.z,
        reference.species,
      ])
      expect(plant.y - reference.y).toBeCloseTo(0.8, 9)
    })
  })
})

describe('one ground read per committed scene', () => {
  const sampleGrid = (ground: ReturnType<typeof resolveSiteGround>, from: number, to: number) => {
    const samples: [number, number, number, string | undefined][] = []
    for (let x = from; x <= to; x += 0.37)
      for (let z = from; z <= to; z += 0.41)
        samples.push([x, z, ground.heightAt(x, z), ground.regionAt?.(x, z)])
    return samples
  }

  const rockyHouse = () => {
    const building = BuildingNode.parse({
      id: 'building_rocky',
      parentId: site.id,
      position: [3, 0, -2],
      rotation: [0, 0.6, 0],
    })
    const level = LevelNode.parse({ id: 'level_rocky', parentId: building.id, level: 0 })
    const floor = SlabNode.parse({
      id: 'slab_rocky_floor',
      parentId: level.id,
      polygon: rectangle(-5, -4, 5, 4),
      elevation: 0.3,
      autoFromWalls: false,
    })
    const terrace = SlabNode.parse({
      id: 'slab_rocky_terrace',
      parentId: level.id,
      polygon: rectangle(5, -2, 9, 2),
      elevation: 0.15,
      autoFromWalls: false,
    })
    const walls = [
      WallNode.parse({ id: 'wall_rocky_a', parentId: level.id, start: [-5, -4], end: [5, -4] }),
      WallNode.parse({
        id: 'wall_rocky_b',
        parentId: level.id,
        start: [-5, -4],
        end: [-5, 4],
        thickness: 0.4,
      }),
    ]
    const paving = SlabNode.parse({
      id: 'slab_rocky_paving',
      parentId: site.id,
      polygon: rectangle(-14, -14, -8, -8),
      elevation: 0.1,
    })
    const cutter = ItemNode.parse({
      id: 'item_rocky_cut',
      parentId: paving.id,
      position: [-11, 0, -11],
      asset: {
        id: 'rocky-cut-fixture',
        category: 'test',
        name: 'Paving opening',
        thumbnail: '',
        src: 'https://example.invalid/rocky-cut.glb',
        dimensions: [2, 2, 2],
      },
      source: {
        kind: 'script',
        script: 'a'.repeat(64),
        artifact: 'b'.repeat(64),
        manifest: {
          bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
          triangles: 12,
          cutters: [{ host: 'mounted', polygon: rectangle(-1, -1, 1, 1), minY: -1, maxY: 1 }],
        },
      },
    })
    // One rock through the floor, one beside the house, one far away.
    const rocks = [
      RockNode.parse({ id: 'rock_rocky_in', parentId: site.id, polygon: rectangle(2, -3, 5, 0) }),
      RockNode.parse({
        id: 'rock_rocky_edge',
        parentId: site.id,
        polygon: rectangle(8, 1, 10, 3),
        rockType: 'granite',
      }),
      RockNode.parse({
        id: 'rock_rocky_far',
        parentId: site.id,
        polygon: rectangle(40, 40, 43, 43),
      }),
    ]
    return { building, level, floor, terrace, walls, paving, cutter, rocks }
  }

  test('resolving every slab in one pass reads what a slab-by-slab resolve reads', () => {
    const { building, level, floor, terrace, walls, paving, cutter, rocks } = rockyHouse()
    const nodes = scene(site, building, level, floor, terrace, ...walls, paving, cutter, ...rocks)
    const ground = resolveSiteGround(site.id, nodes)

    // The reference resolves each slab on its own, scanning the scene each time.
    const supports = [
      { slab: resolveGroundSlab(paving, nodes), top: 0, building: null as BuildingNode | null },
      ...[floor, terrace].map((slab) => ({
        slab: resolveGroundSlab(slab, nodes),
        top: 0,
        building: building as BuildingNode | null,
      })),
    ]
      .map((support) => ({ ...support, top: support.slab.elevation }))
      .sort((a, b) => b.top - a.top || a.slab.id.localeCompare(b.slab.id))
    const inside = (ring: Point[], x: number, z: number) =>
      pointInPolygon(x, z, ring) || pointOnPolygonBoundary(x, z, ring)
    const reference = (x: number, z: number) => {
      for (const support of supports) {
        if (support.top <= -0.05) continue
        const [localX, localZ] = levelFrame(support.building)(x, z)
        if (
          inside(support.slab.polygon as Point[], localX, localZ) &&
          !support.slab.holes.some((hole) => inside(hole as Point[], localX, localZ))
        )
          return support.top
      }
      return -0.05
    }
    expect(supports.some((support) => support.slab.holes.length > 0)).toBe(true)
    const heights = new Set<number>()
    for (const [x, z, height] of sampleGrid(ground, -16, 16)) {
      expect(height).toBe(reference(x, z))
      heights.add(height)
    }
    // Site ground, the paving, the terrace and the floor are all met by the grid.
    expect([...heights].sort()).toEqual([-0.05, 0.1, 0.15, 0.3])
    // The rock leaves the floor open where it rises through it, in the building's frame.
    expect(ground.heightAt(...levelLocalToWorldXZ(building, -3, 2))).toBe(0.3)
    const through = rockSlabHoles(floor, nodes)
    expect(through.length).toBeGreaterThan(0)
    const [holeX, holeZ] = through[0]!.reduce<Point>(
      (sum, [x, z]) => [sum[0] + x / through[0]!.length, sum[1] + z / through[0]!.length],
      [0, 0],
    )
    expect(ground.heightAt(...levelLocalToWorldXZ(building, holeX, holeZ))).toBe(-0.05)
  })

  test('a committed record answers every asker with one read, and the next commit with its own', () => {
    const { building, level, floor, terrace, walls, paving, cutter, rocks } = rockyHouse()
    const all = [site, building, level, floor, terrace, ...walls, paving, cutter, ...rocks]
    const before = useScene.getState()
    try {
      useScene.getState().setScene(scene(...all), [site.id])
      const committed = useScene.getState().nodes
      const plain = scene(...all)
      const first = resolveSiteGround(site.id, committed)
      expect(resolveSiteGround(site.id, committed)).toBe(first)
      expect(sampleGrid(first, -16, 16)).toEqual(
        sampleGrid(resolveSiteGround(site.id, plain), -16, 16),
      )

      // A committed edit is a new record: the read follows it, the old record keeps its own.
      useScene.getState().updateNode(floor.id, { elevation: 0.6 })
      const next = useScene.getState().nodes
      expect(next).not.toBe(committed)
      const [insideX, insideZ] = levelLocalToWorldXZ(building, -3, 2)
      expect(resolveSiteGround(site.id, next)).not.toBe(first)
      expect(resolveSiteGround(site.id, next).heightAt(insideX, insideZ)).toBe(0.6)
      expect(resolveSiteGround(site.id, committed).heightAt(insideX, insideZ)).toBe(0.3)
      expect(resolveSiteGround('site_missing', next)).toBe(FLAT_GROUND)
    } finally {
      useScene.setState(before, true)
    }
  })

  test('a record its owner may still edit in place is read afresh each time', () => {
    const { building, level, floor, terrace } = rockyHouse()
    const draft = scene(site, building, level, floor, terrace)
    const [insideX, insideZ] = levelLocalToWorldXZ(building, -3, 2)
    const first = resolveSiteGround(site.id, draft)
    expect(first.heightAt(insideX, insideZ)).toBe(0.3)

    draft[floor.id] = { ...draft[floor.id], elevation: 0.9 } as AnyNode
    expect(resolveSiteGround(site.id, draft)).not.toBe(first)
    expect(resolveSiteGround(site.id, draft).heightAt(insideX, insideZ)).toBe(0.9)
    ;(draft[floor.id] as SlabNode).elevation = 1.2
    expect(resolveSiteGround(site.id, draft).heightAt(insideX, insideZ)).toBe(1.2)
  })

  test('a building told in place to stand on another storey is read on it at once', () => {
    const building = BuildingNode.parse({ id: 'building_named_ground', parentId: site.id })
    const lower = LevelNode.parse({ id: 'level_named_lower', parentId: building.id, level: 0 })
    const upper = LevelNode.parse({ id: 'level_named_upper', parentId: building.id, level: 1 })
    const floor = SlabNode.parse({
      parentId: lower.id,
      polygon: rectangle(-8, -8, 8, 8),
      elevation: 0.6,
    })
    const deck = SlabNode.parse({
      parentId: upper.id,
      polygon: rectangle(-8, -8, 8, 8),
      elevation: 1.6,
    })
    const draft = structuredClone(scene(site, building, lower, upper, floor, deck))
    expect(groundLevelOf(draft, building.id)?.level.id).toBe(lower.id)
    expect(resolveSiteGround(site.id, draft).heightAt(2, 2)).toBe(0.6)

    // The record and the building are the same objects: no identity changes to key a cache on.
    ;(draft[building.id] as BuildingNode).groundLevelId = upper.id
    expect(groundLevelOf(draft, building.id)).toMatchObject({
      explicit: true,
      level: { id: upper.id },
    })
    // The upper storey's plane (2.5 m) plus its slab: the ground the building now names.
    expect(resolveSiteGround(site.id, draft).heightAt(2, 2)).toBe(4.1)
  })

  test('a committed record still resolves each building’s ground storey once', () => {
    const building = BuildingNode.parse({ id: 'building_memo_ground', parentId: site.id })
    const level = LevelNode.parse({ id: 'level_memo_ground', parentId: building.id, level: 0 })
    const before = useScene.getState()
    try {
      useScene.getState().setScene(scene(site, building, level), [site.id])
      const committed = useScene.getState().nodes
      const first = groundLevelOf(committed, building.id)
      expect(first?.level.id).toBe(level.id)
      expect(groundLevelOf(committed, building.id)).toBe(first)
    } finally {
      useScene.setState(before, true)
    }
  })

  test('copy-on-write drafts never keep a stale groundLevelOf answer when an entry mutates in place', () => {
    const building = BuildingNode.parse({ id: 'building_cow_ground', parentId: site.id })
    const lower = LevelNode.parse({ id: 'level_cow_lower', parentId: building.id, level: 0 })
    const upper = LevelNode.parse({
      id: 'level_cow_upper',
      parentId: building.id,
      level: 1,
      elevation: 2.5,
    })
    const floor = SlabNode.parse({
      parentId: lower.id,
      polygon: rectangle(-8, -8, 8, 8),
      elevation: 0.6,
    })
    const deck = SlabNode.parse({
      parentId: upper.id,
      polygon: rectangle(-8, -8, 8, 8),
      elevation: 1.6,
    })
    const before = useScene.getState()
    try {
      useScene.getState().setScene(scene(site, building, lower, upper, floor, deck), [site.id])
      const committed = useScene.getState().nodes
      const parentDraft = editRecord(committed)
      const draftBuilding = { ...building, groundLevelId: upper.id }
      parentDraft[building.id] = draftBuilding
      expect(resolveSiteGround(site.id, parentDraft).heightAt(2, 2)).toBe(4.1)

      const childDraft = editRecord(parentDraft)
      expect(resolveSiteGround(site.id, childDraft).heightAt(2, 2)).toBe(4.1)

      // Mutate the assigned draft entry in place without bumping any record key.
      draftBuilding.groundLevelId = lower.id
      expect(groundLevelOf(parentDraft, building.id)?.level.id).toBe(lower.id)
      expect(resolveSiteGround(site.id, parentDraft).heightAt(2, 2)).toBe(0.6)
      expect(groundLevelOf(childDraft, building.id)?.level.id).toBe(lower.id)
      expect(resolveSiteGround(site.id, childDraft).heightAt(2, 2)).toBe(0.6)
    } finally {
      useScene.setState(before, true)
    }
  })
})
