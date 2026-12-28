import { describe, expect, test } from 'bun:test'
import { FLOOR_SCRIPT_LIFT, floorFinishTopAt } from '../lib/floor-script'
import { encodeTerrainField } from '../lib/terrain-codec'
import { applyHeightPatch, createTerrainField, flattenPatch } from '../lib/terrain-field'
import { planDesignPlacement } from '../procedural-items/design-placement'
import { jointReach, partMoves } from '../procedural-items/joints'
import { evaluateRecipe, parseRecipe, sweptEvaluationBoundsAtYaw } from '../procedural-items/recipe'
import { nodeLevelFrame } from '../procedural-items/world-pose'
import {
  type AnyNode,
  BlockNode,
  BuildingNode,
  CeilingNode,
  createBoxBlockTopology,
  DoorNode,
  ItemNode,
  LevelNode,
  ProceduralItemNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '../schema'
import {
  aabbsOverlap,
  clipPolygonToAabb,
  findBlockedDoors as findBlockedDoorsDirect,
  inspectItemPlanFootprint,
  inspectProceduralItemPlanFootprint,
  itemNodePlanAabb,
  itemNodePlanCorners,
  proceduralNodePlanCorners,
  resolveNodeLevelId,
} from '../services/door-clearance'
import {
  anchorOf,
  furnitureKind,
  isFloorUnderlay,
  isWallDressing,
  wallBoundWord,
} from '../services/furniture-kind'
import {
  electSupportFloorLift,
  itemHosts,
  itemLevelPose,
  itemPlanAabbInLevel,
  proceduralItemLevelPose,
  proceduralPlanAabbInLevel,
  resolveProceduralLevelFrame3D,
  resolveSupportRootElevation,
  supportAwareItemHeightRange,
  supportAwareProceduralHeightRange,
} from '../services/item-space'
import {
  classifyPlacement,
  collectOccupiedFootprints,
  findBlockedDoors,
  findItemItemCollisions,
  findItemsMidRoom,
  findValidPlacement,
  gapToWalls,
  generatePlacementCandidates,
  itemHeightsInLevel,
  itemPlanAabb,
  itemSolidsInLevel,
  lateralSteps,
  layoutIssuesFromScene,
  scriptItemBoundsInLevel,
  scriptItemToLevel,
  wallFacesOn,
} from '../services/layout-clearance'
import { authoredItem } from './__fixtures__/add-object-cases'
import savedWallScreen from './__fixtures__/wall-screen.json'
import { AGENT_OPERATIONS, applySceneChanges, verifyScene } from './index'

function item(
  id: string,
  position: [number, number, number],
  dimensions: [number, number, number],
  name = 'Item',
  rotY = 0,
  parentId = 'level_1',
  scale: [number, number, number] = [1, 1, 1],
) {
  return {
    object: 'node' as const,
    id,
    type: 'item' as const,
    parentId,
    visible: true,
    metadata: {},
    name,
    position,
    rotation: [0, rotY, 0] as [number, number, number],
    scale,
    asset: {
      id: 'x',
      name,
      category: 'furniture',
      thumbnail: '',
      src: 'asset://x',
      dimensions,
    },
  }
}

describe('layout-clearance', () => {
  function wallScreenScene() {
    return Object.fromEntries(
      Object.entries(structuredClone(savedWallScreen)).map(([id, node]) => [
        id,
        node.type === 'item'
          ? ItemNode.parse(node)
          : node.type === 'wall'
            ? WallNode.parse(node)
            : LevelNode.parse(node),
      ]),
    )
  }

  function wallObservations(nodes: Record<string, AnyNode>) {
    const before = structuredClone(nodes)
    const result = verifyScene(nodes, {}, { activeLevelId: null }).result
    expect(nodes).toEqual(before)
    return (result.issues as { type: string; message: string }[]).filter((issue) =>
      /^item_(wall_|through_wall|faces_wall)/.test(issue.type),
    )
  }

  test('saved cinema screen bounds penetrate the wall and its front faces its host', () => {
    const nodes = wallScreenScene()
    const observations = wallObservations(nodes)
    expect(observations).toContainEqual(
      expect.objectContaining({
        type: 'item_wall_body_overlap',
        itemId: 'item_7j1l6855lxvbemw5',
        wallId: 'wall_fseg8ncv7q8u5kqn',
        overlapDepthMeters: expect.closeTo(0.22, 6),
        coordinateFrame: 'building',
        bounds: {
          min: [expect.closeTo(-10.8), expect.closeTo(0.55), expect.closeTo(2.7775)],
          max: [expect.closeTo(-4.2), expect.closeTo(3.05), expect.closeTo(3.11)],
        },
      }),
    )
    expect(observations).toContainEqual(
      expect.objectContaining({
        type: 'item_through_wall',
        beyondOppositeFaceMeters: expect.closeTo(0.1125, 6),
      }),
    )
    expect(observations).toContainEqual(
      expect.objectContaining({ type: 'item_faces_wall', frontDotOutward: -1 }),
    )
    expect(observations.every((issue) => !/should|must|fix|move|rotate/i.test(issue.message))).toBe(
      true,
    )
  })

  test('an item with no side is observed on the face the renderer draws it on, the back', () => {
    const saved = wallObservations(wallScreenScene())
    const withoutSide = wallScreenScene()
    const front = wallScreenScene()
    for (const [nodes, side] of [
      [withoutSide, undefined],
      [front, 'front' as const],
    ] as const) {
      const screen = nodes.item_7j1l6855lxvbemw5!
      if (screen.type !== 'item') throw new Error('screen missing')
      screen.side = side
    }

    expect(saved.length).toBeGreaterThan(0)
    expect(wallObservations(withoutSide)).toEqual(saved)
    expect(wallObservations(front)).not.toEqual(saved)
  })

  test('turning the saved back-side screen outward leaves its hidden contact face silent', () => {
    const nodes = wallScreenScene()
    const screen = nodes.item_7j1l6855lxvbemw5!
    if (screen.type !== 'item') throw new Error('screen missing')
    screen.rotation[1] = Math.PI
    expect(wallObservations(nodes)).toEqual([])
  })

  test('wall observations honor corrective scales, offsets and justified faces', () => {
    const nodes = wallScreenScene()
    const screen = nodes.item_7j1l6855lxvbemw5!
    const wall = nodes.wall_fseg8ncv7q8u5kqn!
    if (screen.type !== 'item' || wall.type !== 'wall') throw new Error('fixture missing')
    screen.rotation[1] = Math.PI
    screen.asset.offset[2] = -0.003
    screen.scale[2] = 2
    wall.justification = 'a'
    expect(wallObservations(nodes)).toContainEqual(
      expect.objectContaining({
        type: 'item_wall_body_overlap',
        overlapDepthMeters: expect.closeTo(0.006, 6),
      }),
    )
    screen.asset.offset[2] = -0.0004
    expect(wallObservations(nodes)).toEqual([])
    screen.asset.offset[2] = 0
    screen.asset.rotation[1] = Math.PI
    expect(wallObservations(nodes)).toContainEqual(
      expect.objectContaining({ type: 'item_faces_wall', frontDotOutward: -1 }),
    )
  })

  test('wall observations exclude opening nodes and bounds entirely inside a wall cutout', () => {
    const nodes = wallScreenScene()
    const wall = nodes.wall_fseg8ncv7q8u5kqn!
    if (wall.type !== 'wall') throw new Error('wall missing')
    const window = WindowNode.parse({
      id: 'window_screen',
      parentId: wall.id,
      wallId: wall.id,
      position: [4.5, 1.8, 0],
      width: 7,
      height: 2.8,
    })
    wall.children.push(window.id)
    nodes[window.id] = window
    expect(wallObservations(nodes)).toEqual([])
    delete nodes[window.id]
    nodes.door_screen = DoorNode.parse({
      id: 'door_screen',
      parentId: wall.id,
      wallId: wall.id,
      position: [4.5, 1.6, 0],
      width: 7,
      height: 3.2,
    })
    wall.children = ['door_screen']
    expect(wallObservations(nodes)).toEqual([])
  })

  test('unknown catalog raw origins do not manufacture a wall-depth collision', () => {
    const nodes = wallScreenScene()
    const screen = nodes.item_7j1l6855lxvbemw5!
    if (screen.type !== 'item') throw new Error('screen missing')
    delete screen.source
    screen.rotation[1] = Math.PI
    screen.asset.attachTo = 'wall'
    screen.asset.dimensions = [0.8, 0.6, 0.04]
    screen.asset.offset = [0.013, 0, 0.024]
    expect(wallObservations(nodes)).toEqual([])
  })

  test('wall bounds stay in the owning building frame through stacked elevations', () => {
    const nodes = wallScreenScene()
    const level = nodes.level_qqolzyn207xv0jj9!
    if (level.type !== 'level') throw new Error('level missing')
    const building = BuildingNode.parse({
      id: 'building_wall_bounds',
      position: [40, 8, -30],
      rotation: [0, 0.7, 0],
    })
    const ground = LevelNode.parse({ id: 'level_wall_ground', parentId: building.id, height: 3 })
    level.parentId = building.id
    level.level = 1
    level.baseElevation = 0.7
    nodes[building.id] = building
    nodes[ground.id] = ground
    expect(wallObservations(nodes)).toContainEqual(
      expect.objectContaining({
        type: 'item_wall_body_overlap',
        bounds: {
          min: [expect.closeTo(-10.8), expect.closeTo(4.25), expect.closeTo(2.7775)],
          max: [expect.closeTo(-4.2), expect.closeTo(6.75), expect.closeTo(3.11)],
        },
      }),
    )
  })

  test('partial openings subtract area without hiding the remaining wall overlap', () => {
    const nodes = wallScreenScene()
    const wall = nodes.wall_fseg8ncv7q8u5kqn!
    if (wall.type !== 'wall') throw new Error('wall missing')
    const window = WindowNode.parse({
      id: 'window_partial_screen',
      parentId: wall.id,
      wallId: wall.id,
      position: [4.5, 1.8, 0],
      width: 1,
      height: 1,
    })
    nodes[window.id] = window
    wall.children.push(window.id)
    expect(wallObservations(nodes)).toContainEqual(
      expect.objectContaining({
        type: 'item_wall_body_overlap',
        overlapAreaSquareMeters: expect.closeTo(15.5, 4),
      }),
    )
  })

  test('bounds wholly beyond the opposite face are observed without inventing body overlap', () => {
    const nodes = wallScreenScene()
    const screen = nodes.item_7j1l6855lxvbemw5!
    if (screen.type !== 'item') throw new Error('screen missing')
    screen.rotation[1] = Math.PI
    screen.asset.offset[2] = -0.7
    expect(wallObservations(nodes).map((issue) => issue.type)).toEqual(['item_through_wall'])
    expect(wallObservations(nodes)[0]).toMatchObject({
      beyondOppositeFaceMeters: expect.closeTo(0.48, 4),
    })
  })

  test('unsupported curved, animated and scripted-cut hosts withhold depth evidence', () => {
    for (const mode of ['curved', 'animated', 'cutout'] as const) {
      const nodes = wallScreenScene()
      const wall = nodes.wall_fseg8ncv7q8u5kqn!
      const screen = nodes.item_7j1l6855lxvbemw5!
      if (wall.type !== 'wall' || screen.type !== 'item') throw new Error('fixture missing')
      if (mode === 'curved') wall.curveOffset = 0.3
      if (mode === 'animated') screen.source!.manifest.animations = [{ name: 'swing', duration: 1 }]
      if (mode === 'cutout') screen.source!.manifest.cutout = true
      expect(wallObservations(nodes)).toEqual([])
    }
  })

  test.each([null, 'level_missing'])(
    'an underlay with unresolved parent %s remains an occupied footprint',
    (parentId) => {
      const rug = ItemNode.parse({
        id: 'item_rug',
        parentId,
        position: [3, 0, 3],
        asset: {
          id: 'large-rug',
          name: 'Large rug',
          category: 'furniture',
          thumbnail: '',
          src: 'asset://large-rug',
          dimensions: [4, 0.02, 4],
        },
      })
      expect(collectOccupiedFootprints([rug])).toMatchObject([
        {
          id: 'item_rug',
          levelId: null,
          aabb: { minX: 1, maxX: 5, minZ: 1, maxZ: 5 },
        },
      ])
      const level = LevelNode.parse({ id: 'level_floor' })
      const floorRug = ItemNode.parse({ ...rug, parentId: level.id })
      expect(collectOccupiedFootprints([level, floorRug])).toEqual([])
    },
  )

  function bedRoom(blocker?: 'large-rug' | 'solid-cabinet' | 'thick-rug' | 'raised-rug') {
    const level = LevelNode.parse({ id: 'level_r' })
    const zone = ZoneNode.parse({
      id: 'zone_r',
      parentId: level.id,
      name: 'Room',
      polygon: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
    })
    const underlay = ItemNode.parse({
      id: 'item_underlay',
      parentId: level.id,
      position: [3, blocker === 'raised-rug' ? 0.5 : 0, 3],
      asset: {
        id: blocker ?? 'large-rug',
        name: blocker ?? 'large-rug',
        category: 'furniture',
        thumbnail: '',
        src: 'asset://underlay',
        dimensions: [4, blocker === 'solid-cabinet' || blocker === 'thick-rug' ? 0.8 : 0.02, 4],
        ...(blocker === 'thick-rug' ? { surface: { height: 0.02 } } : {}),
      },
    })
    const catalog = [
      {
        ...underlay.asset,
        id: 'double-bed',
        name: 'double-bed',
        dimensions: [1.6, 0.6, 2] as [number, number, number],
        surface: undefined,
      },
    ]
    const nodes = Object.fromEntries(
      [level, zone, ...(blocker ? [underlay] : [])].map((node) => [node.id, node]),
    )
    return { nodes, catalog }
  }

  test.each([undefined, 'large-rug'] as const)(
    'automatic bed fits against a wall with floor covering %s',
    (blocker) => {
      const { nodes, catalog } = bedRoom(blocker)
      const before = structuredClone(nodes)
      const outcome = AGENT_OPERATIONS.place_in_room(
        nodes,
        { assetId: 'double-bed', zoneId: 'zone_r' },
        { catalog },
      )
      const after = applySceneChanges(nodes, outcome.changes!)
      const bed = after[outcome.result.itemId as string]
      expect(nodes).toEqual(before)
      expect(outcome.result).toMatchObject({ ok: true })
      expect(bed).toMatchObject({ type: 'item', parentId: 'level_r' })
      if (bed?.type !== 'item') throw new Error('bed missing')
      const footprint = itemNodePlanAabb(bed)!
      expect([footprint.minX, footprint.minZ].every((value) => value >= 0)).toBe(true)
      expect([footprint.maxX, footprint.maxZ].every((value) => value <= 6)).toBe(true)
      expect(
        Math.min(footprint.minX, footprint.minZ, 6 - footprint.maxX, 6 - footprint.maxZ),
      ).toBeLessThanOrEqual(0.2)
      expect(bed.position[1]).toBe(0)
      if (blocker) {
        expect(after.item_underlay).toEqual(before.item_underlay)
        expect(aabbsOverlap(footprint, itemNodePlanAabb(after.item_underlay!)!)).toBe(true)
        expect(findItemItemCollisions({ nodes: Object.values(after) })).toEqual([])
      }
    },
  )

  test.each(['solid-cabinet', 'thick-rug', 'raised-rug'] as const)(
    'automatic bed remains blocked by %s',
    (blocker) => {
      const { nodes, catalog } = bedRoom(blocker)
      expect(() =>
        AGENT_OPERATIONS.place_in_room(
          nodes,
          { assetId: 'double-bed', zoneId: 'zone_r' },
          { catalog },
        ),
      ).toThrow(expect.objectContaining({ code: 'no_free_spot' }))
    },
  )

  test('automatic bed over a rug still respects reserved clearance', () => {
    const { nodes, catalog } = bedRoom('large-rug')
    expect(() =>
      AGENT_OPERATIONS.place_in_room(
        nodes,
        {
          assetId: 'double-bed',
          zoneId: 'zone_r',
          clearanceAreas: [{ id: 'reserved-floor', minX: 0, maxX: 6, minZ: 0, maxZ: 6 }],
        },
        { catalog },
      ),
    ).toThrow(expect.objectContaining({ code: 'stair_blocked' }))
  })

  test('scripted plan bounds keep their offset through yaw and scale', () => {
    const node = authoredItem('item_offset', 'level_1', {
      name: 'Offset',
      category: 'furniture',
      size: [2, 1, 3],
    })
    node.position = [10, 0, 20]
    node.rotation = [0, Math.PI / 2, 0]
    node.scale = [2, 1, 3]
    node.source!.manifest.bounds.min = [1, 0, 2]
    node.source!.manifest.bounds.max = [3, 1, 5]
    const expected = { minX: 16, maxX: 25, minZ: 14, maxZ: 18 }
    expect(itemNodePlanAabb(node)).toMatchObject(expected)
    expect(inspectItemPlanFootprint(node)).toMatchObject({ ok: true, aabb: expected })
    const blocker = authoredItem('item_blocker', 'level_1', {
      name: 'Blocker',
      category: 'furniture',
      size: [1, 1, 1],
    })
    blocker.position = [20, 0, 16]
    expect(findItemItemCollisions({ nodes: [node, blocker] })).toHaveLength(1)
  })

  test("scripted plan bounds carry the asset's own corrective scale, offset and rotation", () => {
    const level = LevelNode.parse({ id: 'level_1', height: 3 })
    const node = authoredItem('item_asset_pose', 'level_1', {
      name: 'Posed',
      category: 'furniture',
      size: [2, 1, 2],
    })
    node.position = [10, 0, 20]
    node.source!.manifest.bounds.min = [-1, 0, -1]
    node.source!.manifest.bounds.max = [1, 1, 1]
    node.asset.scale = [2, 1, 3]
    node.asset.rotation = [0, Math.PI / 2, 0]
    node.asset.offset = [1, 0, 0.5]
    // The 2 x 2 box grows to 4 x 6, turns a quarter about its own origin (3 m along x, 2 m along z)
    // and moves 1 m along x and 0.5 m along z, all before the node's own pose.
    const expected = { minX: 8, maxX: 14, minZ: 18.5, maxZ: 22.5 }
    expect(itemNodePlanAabb(node)).toMatchObject(expected)
    expect(inspectItemPlanFootprint(node)).toMatchObject({ ok: true, aabb: expected })
    // The same box the vertical checks measure.
    const measured = scriptItemBoundsInLevel(node, { [level.id]: level, [node.id]: node })!.bounds
    expect([measured.min[0], measured.max[0], measured.min[2], measured.max[2]]).toEqual([
      expected.minX,
      expected.maxX,
      expected.minZ,
      expected.maxZ,
    ])
    const blocker = authoredItem('item_blocker', 'level_1', {
      name: 'Blocker',
      category: 'furniture',
      size: [1, 1, 1],
    })
    blocker.position = [13, 0, 22]
    expect(findItemItemCollisions({ nodes: [node, blocker] })).toHaveLength(1)
  })

  function ceilingBoundsScene() {
    const building = BuildingNode.parse({
      id: 'building_bounds',
      position: [30, 7, -20],
      rotation: [0, Math.PI / 3, 0],
    })
    const level = LevelNode.parse({
      id: 'level_bounds',
      parentId: building.id,
      height: 3.6,
      baseElevation: 0.7,
    })
    const upper = LevelNode.parse({
      id: 'level_bounds_upper',
      parentId: building.id,
      level: 1,
      height: 3,
    })
    const polygon: [number, number][] = [
      [-12, -8],
      [12, -8],
      [12, 8],
      [-12, 8],
    ]
    const ceiling = CeilingNode.parse({
      id: 'ceiling_bounds',
      parentId: level.id,
      polygon,
    })
    const slab = SlabNode.parse({
      id: 'slab_bounds',
      parentId: upper.id,
      polygon,
      elevation: 0.05,
      thickness: 0.05,
    })
    const lamp = authoredItem('item_bounds', ceiling.id, {
      name: 'Chef Kitchen alabaster light',
      category: 'lighting',
      size: [1.528, 0.8285, 1.528],
    })
    lamp.position = [8, 0, -1]
    lamp.asset.attachTo = 'ceiling'
    const nodes = [building, level, upper, ceiling, slab, lamp]
    for (const node of nodes) {
      const parent = nodes.find((candidate) => candidate.id === node.parentId)
      if (parent && 'children' in parent) parent.children.push(node.id as never)
    }
    return { building, level, upper, ceiling, slab, lamp, nodes }
  }

  function boundsObservations(nodes: AnyNode[]) {
    const graph = Object.fromEntries(nodes.map((node) => [node.id, node]))
    const before = JSON.stringify(graph)
    const issues = verifyScene(graph, {}, { activeLevelId: 'level_bounds' }).result.issues
    expect(JSON.stringify(graph)).toBe(before)
    return issues.filter(
      (issue) => issue.type === 'item_above_ceiling' || issue.type === 'item_covering_slab_overlap',
    )
  }

  test('ceiling bounds observations measure saved positive-Y lamps without changing them', () => {
    const { nodes, lamp, ceiling, slab } = ceilingBoundsScene()
    const observations = boundsObservations(nodes)
    expect(observations).toContainEqual(
      expect.objectContaining({
        type: 'item_above_ceiling',
        itemId: lamp.id,
        ceilingId: ceiling.id,
        aboveAttachmentMeters: expect.closeTo(0.8285, 6),
        attachmentElevation: expect.closeTo(4.28, 6),
        coordinateFrame: 'building',
      }),
    )
    expect(observations).toContainEqual(
      expect.objectContaining({
        type: 'item_covering_slab_overlap',
        itemId: lamp.id,
        ceilingId: ceiling.id,
        slabId: slab.id,
        overlapHeightMeters: expect.closeTo(0.05, 6),
        overlapAreaSquareMeters: expect.closeTo(1.528 ** 2, 6),
      }),
    )
    expect(observations[0]!.message).toContain('0.829 m above ceiling attachment ceiling_bounds')
  })

  test('ceiling bounds observations leave top-anchored negative-Y lamps clear', () => {
    const { nodes, lamp } = ceilingBoundsScene()
    lamp.source!.manifest.bounds.min[1] = -0.8285
    lamp.source!.manifest.bounds.max[1] = 0
    expect(boundsObservations(nodes)).toEqual([])
  })

  test('ceiling bounds observations apply asset and node corrective transforms', () => {
    const { nodes, lamp } = ceilingBoundsScene()
    lamp.source!.manifest.bounds.min[1] = -0.8285
    lamp.source!.manifest.bounds.max[1] = 0
    lamp.asset.offset = [0, 0.1, 0]
    lamp.asset.scale = [2, 3, 1]
    lamp.asset.rotation = [0, 0, Math.PI / 2]
    lamp.scale = [1, 2, 1]
    lamp.rotation = [0, Math.PI / 2, 0]
    expect(boundsObservations(nodes)).toContainEqual(
      expect.objectContaining({
        type: 'item_above_ceiling',
        aboveAttachmentMeters: expect.closeTo(3.256, 6),
      }),
    )
    lamp.asset.offset = [0, 0, 0]
    lamp.asset.scale = [1, 1, 1]
    lamp.asset.rotation = [0, 0, 0]
    lamp.scale = [1, 1, 1]
    lamp.rotation = [Math.PI / 2, 0, 0]
    expect(boundsObservations(nodes)).toContainEqual(
      expect.objectContaining({
        type: 'item_above_ceiling',
        aboveAttachmentMeters: expect.closeTo(0.764, 6),
      }),
    )
  })

  test('ceiling bounds observations subtract full holes but not just a covered centroid', () => {
    const { nodes, slab } = ceilingBoundsScene()
    slab.holes = [
      [
        [7, -2],
        [9, -2],
        [9, 0],
        [7, 0],
      ],
    ]
    expect(boundsObservations(nodes).map((issue) => issue.type)).toEqual(['item_above_ceiling'])
    slab.holes[0] = [
      [7.8, -1.2],
      [8.2, -1.2],
      [8.2, -0.8],
      [7.8, -0.8],
    ]
    expect(boundsObservations(nodes)).toContainEqual(
      expect.objectContaining({
        type: 'item_covering_slab_overlap',
        overlapAreaSquareMeters: expect.closeTo(1.528 ** 2 - 0.16, 6),
      }),
    )
  })

  test('ceiling bounds observations subtract derived authored slab cutters', () => {
    const { nodes, upper, slab } = ceilingBoundsScene()
    const cutter = authoredItem('item_slab_cutter', upper.id, {
      name: 'Slab opening',
      category: 'opening',
      size: [2, 0.2, 2],
    })
    cutter.position = [8, 0, -1]
    cutter.supportSlabId = slab.id
    cutter.source!.manifest.cutters = [
      {
        host: 'slab',
        polygon: [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ],
        minY: -0.1,
        maxY: 0.1,
      },
    ]
    upper.children.push(cutter.id)
    expect(boundsObservations([...nodes, cutter]).map((issue) => issue.type)).toEqual([
      'item_above_ceiling',
    ])
  })

  test('ceiling bounds observations exclude disjoint, unrelated and nonpenetrating coverings', () => {
    const { nodes, slab, lamp, upper } = ceilingBoundsScene()
    slab.polygon = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ]
    expect(boundsObservations(nodes).map((issue) => issue.type)).toEqual(['item_above_ceiling'])
    slab.polygon = [
      [7, -2],
      [9, -2],
      [9, 0],
      [7, 0],
    ]
    const unrelated = BuildingNode.parse({ id: 'building_unrelated' })
    upper.parentId = unrelated.id
    expect(boundsObservations([...nodes, unrelated]).map((issue) => issue.type)).toEqual([
      'item_above_ceiling',
    ])
    upper.parentId = 'building_bounds'
    lamp.position[1] = 2
    expect(boundsObservations(nodes).map((issue) => issue.type)).toEqual(['item_above_ceiling'])
    lamp.position[1] = 0.02 - 0.8285
    expect(boundsObservations(nodes).map((issue) => issue.type)).toEqual(['item_above_ceiling'])
  })

  function verticalScene() {
    const level = LevelNode.parse({ id: 'level_vertical', height: 3 })
    const ceiling = CeilingNode.parse({
      id: 'ceiling_vertical',
      parentId: level.id,
      height: 3,
      polygon: [
        [-3, -3],
        [3, -3],
        [3, 3],
        [-3, 3],
      ],
    })
    const furniture = authoredItem('item_furniture', level.id, {
      name: 'Table',
      category: 'furniture',
      size: [2, 1, 2],
    })
    const pendant = authoredItem('item_pendant', ceiling.id, {
      name: 'Pendant',
      category: 'lighting',
      size: [1, 0.4, 1],
    })
    pendant.asset.attachTo = 'ceiling'
    pendant.source!.manifest.bounds.min[1] = -0.4
    pendant.source!.manifest.bounds.max[1] = 0
    return { level, ceiling, furniture, pendant }
  }

  test('proven ceiling pendant height clears floor furniture through scene verification', () => {
    const { level, ceiling, furniture, pendant } = verticalScene()
    const nodes = [level, ceiling, furniture, pendant]
    expect(findItemItemCollisions({ nodes })).toEqual([])
    const result = verifyScene(
      Object.fromEntries(nodes.map((node) => [node.id, node])),
      {},
      { activeLevelId: level.id },
    ).result
    expect(result.issues).not.toContainEqual(expect.objectContaining({ type: 'item_overlap' }))
    expect(result.issues).not.toContainEqual(expect.objectContaining({ type: 'item_too_close' }))
    pendant.position[0] = 1.53
    expect(findItemItemCollisions({ nodes })).toEqual([])
  })

  test('low pendants, ceiling peers and floor collisions remain warnings', () => {
    const { level, ceiling, furniture, pendant } = verticalScene()
    pendant.position[1] = -2
    expect(findItemItemCollisions({ nodes: [level, ceiling, furniture, pendant] })).toHaveLength(1)
    pendant.position[1] = 0
    const peer = { ...pendant, id: 'item_peer' as const }
    expect(findItemItemCollisions({ nodes: [level, ceiling, pendant, peer] })).toHaveLength(1)
    expect(
      findItemItemCollisions({
        nodes: [level, furniture, { ...furniture, id: 'item_peer' }],
      }),
    ).toHaveLength(1)
  })

  test('vertical separation uses corrective transforms and elected slab support', () => {
    const { level, ceiling, furniture, pendant } = verticalScene()
    const slab = SlabNode.parse({
      parentId: level.id,
      polygon: ceiling.polygon,
      elevation: 2,
    })
    const nodes = [level, ceiling, slab, furniture, pendant]
    expect(findItemItemCollisions({ nodes })).toHaveLength(1)
    furniture.supportSlabId = 'ground'
    expect(findItemItemCollisions({ nodes })).toEqual([])
    pendant.asset.offset[1] = -2
    expect(findItemItemCollisions({ nodes })).toHaveLength(1)
    pendant.asset.offset[1] = 0
    pendant.asset.scale[1] = 6
    expect(findItemItemCollisions({ nodes })).toHaveLength(1)
    pendant.asset.scale[1] = 1
    pendant.scale[1] = 6
    expect(findItemItemCollisions({ nodes })).toHaveLength(1)
  })

  test('a pendant is read at the ceiling it follows: contact is touching, reaching into the furniture beyond what a model sinks is a collision', () => {
    const { level, ceiling, furniture, pendant } = verticalScene()
    const nodes = [level, ceiling, furniture, pendant]
    // The table is 1 m tall and the pendant, 0.4 m tall, hangs 2 cm under the level's ceiling plane.
    delete ceiling.height
    expect(findItemItemCollisions({ nodes })).toEqual([])
    level.height = 1.3
    expect(findItemItemCollisions({ nodes })).toHaveLength(1)
    level.height = 1.38
    expect(findItemItemCollisions({ nodes })).toHaveLength(1)
    // The pendant's bottom at the table top, then within the 2 cm a model sinks: touching.
    level.height = 1.42
    expect(findItemItemCollisions({ nodes })).toEqual([])
    level.height = 1.4
    expect(findItemItemCollisions({ nodes })).toEqual([])
    ceiling.height = 1.38
    expect(findItemItemCollisions({ nodes })).toHaveLength(1)
  })

  test('two catalogue recessed lights without raw bounds retain floor and ceiling warnings', () => {
    const { level, ceiling, furniture } = verticalScene()
    const lights = ['item_recessed_a', 'item_recessed_b'].map((id) =>
      ItemNode.parse({
        id,
        parentId: ceiling.id,
        asset: {
          id: 'recessed-light',
          name: 'Recessed Light',
          category: 'furniture',
          thumbnail: '',
          src: 'asset://recessed-light',
          dimensions: [0.23, 0.06, 0.23],
          offset: [0, 0.0057, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          attachTo: 'ceiling',
          recessed: true,
        },
      }),
    )
    const nodes = [level, ceiling, furniture, ...lights]
    const hits = findItemItemCollisions({ nodes })
    expect(hits).toHaveLength(3)
    expect(hits.filter((hit) => hit.aId === furniture.id)).toHaveLength(2)
    const result = verifyScene(
      Object.fromEntries(nodes.map((node) => [node.id, node])),
      {},
      { activeLevelId: level.id },
    ).result
    expect(result.issues.filter((issue) => issue.type === 'item_overlap')).toHaveLength(3)
  })

  test('unknown bounds and non-planar or malformed transforms cannot waive collisions', () => {
    const mutations = [
      (node: ReturnType<typeof authoredItem>) => {
        node.source = undefined
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.rotation[0] = 0.1
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.asset.rotation[2] = 0.1
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.scale[1] = -1
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.position[1] = Number.NaN
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.asset.offset[1] = Number.NaN
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.source!.manifest.bounds.min[1] = 1
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.source!.manifest.animations = [{ name: 'swing', duration: 1 }]
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.roofSegmentId = 'rseg_unknown'
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.blockFaceId = 'block_unknown'
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.parentId = 'missing_parent'
      },
      (node: ReturnType<typeof authoredItem>) => {
        node.parentId = 'item_furniture'
      },
    ]
    for (const mutate of mutations) {
      const { level, ceiling, furniture, pendant } = verticalScene()
      mutate(pendant)
      expect(findItemItemCollisions({ nodes: [level, ceiling, furniture, pendant] })).toHaveLength(
        1,
      )
    }
    const { level, ceiling, furniture, pendant } = verticalScene()
    level.height = Number.NaN
    expect(findItemItemCollisions({ nodes: [level, ceiling, furniture, pendant] })).toHaveLength(1)
  })

  test('findItemItemCollisions detects rotated footprint overlap', () => {
    // Two 2x1 footprints; second rotated 90° so it extends along X
    const a = item('a', [0, 0, 0], [2, 1, 1], 'A', 0)
    const b = item('b', [0.9, 0, 0], [2, 1, 1], 'B', Math.PI / 2)
    const hits = findItemItemCollisions({ nodes: [a, b] as unknown as AnyNode[] })
    expect(hits.length).toBe(1)
    expect(hits[0]!.message).toContain('overlap')
  })

  test('findItemItemCollisions ignores separated items', () => {
    const a = item('a', [0, 0, 0], [1, 1, 1], 'A')
    const b = item('b', [3, 0, 0], [1, 1, 1], 'B')
    expect(findItemItemCollisions({ nodes: [a, b] as unknown as AnyNode[] })).toEqual([])
  })

  test('classifyPlacement flags door keep-out and item overlap', () => {
    const aabb = itemPlanAabb([1, 0, 1], [1, 1, 1], 0)
    expect(
      classifyPlacement({
        aabb,
        doorKeepouts: [{ minX: 0.5, maxX: 1.5, minZ: 0.5, maxZ: 1.5 }],
        occupied: [],
      }),
    ).toBe('blocks_door_clearance')
    expect(
      classifyPlacement({
        aabb,
        doorKeepouts: [],
        occupied: [{ minX: 0.5, maxX: 1.5, minZ: 0.5, maxZ: 1.5 }],
      }),
    ).toBe('overlaps_item')
    expect(
      classifyPlacement({
        aabb,
        doorKeepouts: [],
        occupied: [{ minX: 5, maxX: 6, minZ: 5, maxZ: 6 }],
      }),
    ).toBe('ok')
  })

  test('findValidPlacement nudges off an overlapping neighbor', () => {
    const primary = { x: 2, z: 2, rotationDeg: 0 }
    // Blocker sits on primary
    const occupied = [itemPlanAabb([2, 0, 2], [1.2, 1, 1.2], 0)]
    const found = findValidPlacement({
      primary,
      dimensions: [1, 1, 1],
      doorKeepouts: [],
      occupied,
      roomBounds: { minX: 0, maxX: 6, minZ: 0, maxZ: 6 },
      along: { x: 1, z: 0 },
      inward: { x: 0, z: 1 },
    })
    expect(found.candidate).not.toBeNull()
    expect(found.candidate!.x !== 2 || found.candidate!.z !== 2).toBe(true)
  })

  test('generatePlacementCandidates includes primary and offsets', () => {
    const c = generatePlacementCandidates(
      { x: 0, z: 0, rotationDeg: 0 },
      { lateralsM: [0, 1], insetsM: [0, 0.5], along: { x: 1, z: 0 }, inward: { x: 0, z: 1 } },
    )
    expect(c.some((p) => p.x === 0 && p.z === 0)).toBe(true)
    expect(c.some((p) => p.x === 1 && p.z === 0)).toBe(true)
    expect(c.some((p) => p.x === 0 && p.z === 0.5)).toBe(true)
  })

  test('layoutIssuesFromScene merges door blocks and item overlaps', () => {
    const level = {
      object: 'node' as const,
      id: 'level_1',
      type: 'level' as const,
      parentId: null,
      visible: true,
      metadata: {},
      children: [] as string[],
    }
    const wall = {
      object: 'node' as const,
      id: 'wall_1',
      type: 'wall' as const,
      parentId: 'level_1',
      visible: true,
      metadata: {},
      start: [0, 2.5] as [number, number],
      end: [5.5, 2.5] as [number, number],
      height: 2.5,
      thickness: 0.15,
      children: [] as string[],
    }
    const door = {
      object: 'node' as const,
      id: 'door_1',
      type: 'door' as const,
      parentId: 'wall_1',
      wallId: 'wall_1',
      visible: true,
      metadata: {},
      position: [1.375, 1.05, 0] as [number, number, number],
      width: 0.8,
      height: 2.1,
    }
    const toilet = item('t', [0.7, 0, 1.95], [1, 0.9, 1], 'Toilet')
    const a = item('a', [3, 0, 4], [1.5, 1, 1.5], 'A')
    const b = item('b', [3.2, 0, 4.1], [1.5, 1, 1.5], 'B')
    const issues = layoutIssuesFromScene([level, wall, door, toilet, a, b] as unknown as AnyNode[])
    expect(issues.some((m) => m.message.includes('blocked'))).toBe(true)
    expect(issues.some((m) => m.message.includes('overlap'))).toBe(true)
  })

  test('item gap of 0.08 m flags near-touching items (L3)', () => {
    // centers 1.05 m apart, each half-width 0.5 → 0.05 m free space
    const a = item('a', [0, 0, 0], [1, 1, 1], 'A')
    const b = item('b', [1.05, 0, 0], [1, 1, 1], 'B')
    const hits = findItemItemCollisions({
      nodes: [a, b] as unknown as AnyNode[],
      gap: 0.08,
    })
    expect(hits.length).toBe(1)
  })

  test('scaled items collide via getScaledDimensions (L4)', () => {
    // base 1x1, scale 3 → large footprint at origin overlaps neighbor at 1.5
    const a = item('a', [0, 0, 0], [1, 1, 1], 'A', 0, 'level_1', [3, 1, 3])
    const b = item('b', [1.5, 0, 0], [1, 1, 1], 'B')
    const hits = findItemItemCollisions({ nodes: [a, b] as unknown as AnyNode[] })
    expect(hits.length).toBe(1)
  })

  test('mirrored scale uses a positive physical footprint', () => {
    const a = item('a', [0, 0, 0], [1, 1, 1], 'A', 0, 'level_1', [-2, 1, 1])
    const b = item('b', [1.2, 0, 0], [1, 1, 1], 'B')
    const hits = findItemItemCollisions({ nodes: [a, b] as unknown as AnyNode[], gap: 0 })
    expect(hits).toHaveLength(1)
  })

  test('rejects zero-area and non-planar item footprints', () => {
    const zero = item('zero', [0, 0, 0], [0, 1, 1], 'Zero') as unknown as Extract<
      AnyNode,
      { type: 'item' }
    >
    const tilted = item('tilted', [0, 0, 0], [1, 1, 1], 'Tilted') as unknown as Extract<
      AnyNode,
      { type: 'item' }
    >
    tilted.rotation = [0.1, 0, 0]

    expect(inspectItemPlanFootprint(zero)).toEqual({
      ok: false,
      reason: 'non_positive_plan_dimensions',
    })
    expect(inspectItemPlanFootprint(tilted)).toEqual({
      ok: false,
      reason: 'non_planar_rotation',
    })
    expect(itemNodePlanAabb(tilted)).not.toBeNull()
  })

  test('rejects missing, non-finite, and wall-attached floor-fit evidence', () => {
    const missing = item('missing', [0, 0, 0], [1, 1, 1], 'Missing') as unknown as Extract<
      AnyNode,
      { type: 'item' }
    >
    delete (missing.asset as { dimensions?: [number, number, number] }).dimensions
    const nonFinite = item(
      'non-finite',
      [0, 0, 0],
      [Number.POSITIVE_INFINITY, 1, 1],
      'Non-finite',
    ) as unknown as Extract<AnyNode, { type: 'item' }>
    const nonFiniteY = item(
      'non-finite-y',
      [0, Number.NaN, 0],
      [1, 1, 1],
      'Non-finite Y',
    ) as unknown as Extract<AnyNode, { type: 'item' }>
    const attached = item('attached', [0, 0, 0], [1, 1, 1], 'Attached') as unknown as Extract<
      AnyNode,
      { type: 'item' }
    >
    attached.asset.attachTo = 'wall'

    expect(inspectItemPlanFootprint(missing)).toEqual({ ok: false, reason: 'missing_dimensions' })
    expect(inspectItemPlanFootprint(nonFinite)).toEqual({
      ok: false,
      reason: 'non_finite_dimensions',
    })
    expect(inspectItemPlanFootprint(nonFiniteY)).toEqual({
      ok: false,
      reason: 'non_finite_position',
    })
    expect(inspectItemPlanFootprint(attached, { floorOnly: true })).toEqual({
      ok: false,
      reason: 'unsupported_attachment',
    })
  })

  test('rejects a positive scale and dimension whose effective extent underflows to zero', () => {
    const underflow = item(
      'underflow',
      [0, 0, 0],
      [Number.MIN_VALUE, 1, 1],
      'Underflow',
      0,
      'level_1',
      [Number.MIN_VALUE, 1, 1],
    ) as unknown as Extract<AnyNode, { type: 'item' }>
    expect(inspectItemPlanFootprint(underflow)).toEqual({
      ok: false,
      reason: 'non_positive_plan_dimensions',
    })
  })

  test('resolves a level through children when parentId is dangling', () => {
    const child = item('child', [0, 0, 0], [1, 1, 1], 'Child', 0, 'missing_parent')
    const level = {
      object: 'node' as const,
      id: 'level_1',
      type: 'level' as const,
      parentId: null,
      visible: true,
      metadata: {},
      level: 0,
      baseElevation: 0,
      height: 2.7,
      children: ['child'],
    }
    const nodes = [level, child] as unknown as AnyNode[]
    expect(resolveNodeLevelId('child', new Map(nodes.map((node) => [node.id, node])))).toBe(
      'level_1',
    )
  })

  test('findValidPlacement reports primary door failure not last OOB (L7)', () => {
    // Tiny room so lateral nudges go out of bounds; primary sits in door keep-out.
    const found = findValidPlacement({
      primary: { x: 1, z: 1, rotationDeg: 0 },
      dimensions: [1, 1, 1],
      doorKeepouts: [{ minX: 0, maxX: 2, minZ: 0, maxZ: 2 }],
      occupied: [],
      roomBounds: { minX: 0, maxX: 2.2, minZ: 0, maxZ: 2.2 },
      along: { x: 1, z: 0 },
      inward: { x: 0, z: 1 },
    })
    expect(found.candidate).toBeNull()
    expect(found.reason).toBe('blocks_door_clearance')
  })

  describe('procedural-item collision parity (#1255)', () => {
    const overlapBlockRecipe = {
      version: 1,
      name: 'M0 D2.5 Overlap Block',
      description: 'A solid 2 m by 2 m by 0.9 m floor-standing test block.',
      classification: {
        category: 'test_furniture',
        functionTags: ['test'],
        tags: ['collision'],
      },
      parameters: [
        {
          id: 'width',
          label: 'Width',
          default: 2,
          min: 2,
          max: 2,
          step: 0.1,
          unit: 'm',
          axis: 'x',
        },
        {
          id: 'depth',
          label: 'Depth',
          default: 2,
          min: 2,
          max: 2,
          step: 0.1,
          unit: 'm',
          axis: 'z',
        },
        {
          id: 'height',
          label: 'Height',
          default: 0.9,
          min: 0.9,
          max: 0.9,
          step: 0.1,
          unit: 'm',
          axis: 'y',
        },
      ],
      slots: [{ id: 'wood', label: 'Wood', color: '#8b5a2b', finish: 'wood' }],
      parts: [
        {
          id: 'block',
          label: 'Block',
          count: 1,
          shapes: [
            {
              id: 'body',
              primitive: 'box',
              slot: 'wood',
              size: ['width', 'height', 'depth'],
              position: [0, { op: 'div', args: ['height', 2] }, 0],
              support: true,
            },
          ],
        },
      ],
      constraints: [],
    }

    function makeProcedural(
      id: string,
      parentId: string,
      position: [number, number, number] = [0, 0, 0],
      rotation: [number, number, number] = [0, 0, 0],
      recipeOverride: Record<string, unknown> = overlapBlockRecipe,
      extra: Record<string, unknown> = {},
    ) {
      return ProceduralItemNode.parse({
        object: 'node',
        id,
        type: 'procedural-item',
        name: id,
        parentId,
        visible: true,
        metadata: {},
        recipe: recipeOverride,
        parameters: {},
        slots: {},
        position,
        rotation,
        children: [],
        attachments: {},
        ...extra,
      })
    }

    test('reports exact overlap between two floor procedural-item nodes in findItemItemCollisions and verifyScene', () => {
      const level = LevelNode.parse({ id: 'level_proc', name: 'G', level: 0 })
      const a = makeProcedural('procedural-item_a', level.id, [0, 0, 0])
      const b = makeProcedural('procedural-item_b', level.id, [0, 0, 0])
      const nodes = [level, a, b]

      const hits = findItemItemCollisions({ nodes, levelId: level.id, gap: 0 })
      expect(hits).toHaveLength(1)
      expect(hits[0]).toMatchObject({
        aId: 'procedural-item_a',
        bId: 'procedural-item_b',
        kind: 'item-aabb',
        violation: 'overlap',
      })

      const verified = verifyScene(
        Object.fromEntries(nodes.map((node) => [node.id, node])),
        {},
        { activeLevelId: level.id },
      ).result
      expect(verified.hasIssues).toBe(true)
      expect(verified.issues).toContainEqual(
        expect.objectContaining({
          type: 'item_overlap',
          nodeIds: ['procedural-item_a', 'procedural-item_b'],
        }),
      )
    })

    test('detects rotated off-center procedural-item footprint overlap against an item', () => {
      const level = LevelNode.parse({ id: 'level_off', name: 'G', level: 0 })
      // Local X in [-0.5, 0.5], local Z in [0, 1.0] (back-datum bench). Rotated +90 deg around Y:
      // world X spans [0, 1.0], world Z spans [-0.5, 0.5].
      const offCenterRecipe = {
        ...overlapBlockRecipe,
        name: 'Back-datum bench',
        parts: [
          {
            id: 'bench',
            label: 'Bench',
            count: 1,
            shapes: [
              {
                id: 'body',
                primitive: 'box',
                slot: 'wood',
                size: [1, 0.5, 1],
                position: [0, 0.25, 0.5],
                support: true,
              },
            ],
          },
        ],
      }
      const bench = makeProcedural(
        'procedural-item_bench',
        level.id,
        [0, 0, 0],
        [0, Math.PI / 2, 0],
        offCenterRecipe,
      )
      const overlapChair = ItemNode.parse(
        item('item_chair', [0.8, 0, 0], [0.5, 0.8, 0.5], 'Chair', 0, level.id),
      )
      const clearBehind = ItemNode.parse(
        item('item_clear', [-0.6, 0, 0], [0.5, 0.8, 0.5], 'Clear', 0, level.id),
      )

      expect(collectOccupiedFootprints([level, bench])[0]?.aabb).toEqual({
        minX: expect.closeTo(0, 6),
        maxX: expect.closeTo(1, 6),
        minZ: expect.closeTo(-0.5, 6),
        maxZ: expect.closeTo(0.5, 6),
      })
      const hits = findItemItemCollisions({
        nodes: [level, bench, overlapChair, clearBehind],
        levelId: level.id,
        gap: 0,
      })
      expect(hits).toHaveLength(1)
      expect([hits[0]!.aId, hits[0]!.bId].sort()).toEqual(['item_chair', 'procedural-item_bench'])
    })

    test('treats an item hosted on or resting atop a procedural-item surface as stacked, not colliding', () => {
      const level = LevelNode.parse({ id: 'level_stack', name: 'G', level: 0 })
      const tableRecipe = {
        ...overlapBlockRecipe,
        name: 'Procedural Table',
        surfaces: [
          {
            id: 'top',
            label: 'Tabletop',
            position: [0, 0.9, 0],
            size: [1.8, 1.8],
          },
        ],
      }
      const table = makeProcedural(
        'procedural-item_table',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        tableRecipe,
        {
          children: ['item_hosted_lamp'],
          attachments: { item_hosted_lamp: 'top' },
        },
      )
      const hostedLamp = ItemNode.parse(
        item('item_hosted_lamp', [0, 0, 0], [0.3, 0.4, 0.3], 'Hosted Lamp', 0, table.id),
      )
      const siblingVase = ItemNode.parse(
        item('item_vase', [0.4, 0.9, 0], [0.2, 0.3, 0.2], 'Vase', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, table, hostedLamp, siblingVase],
          levelId: level.id,
        }),
      ).toEqual([])
    })

    test('waives clearance (but not overlap) for designedTogether procedural dining pairs', () => {
      const level = LevelNode.parse({ id: 'level_dining', name: 'G', level: 0 })
      const diningTable = makeProcedural(
        'procedural-item_dining_table',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          name: 'Dining table',
          classification: { category: 'dining_table', functionTags: ['dining'], tags: [] },
        },
      )
      // 0.03 m away from the 2x2 table ([1.28, 0, 0] with width 0.5 -> minX = 1.03, gap = 0.03 < 0.08)
      const diningChair = makeProcedural(
        'procedural-item_dining_chair',
        level.id,
        [1.28, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          name: 'Dining chair',
          classification: { category: 'dining_chair', functionTags: ['seating'], tags: [] },
          parameters: [
            {
              id: 'width',
              label: 'Width',
              default: 0.5,
              min: 0.5,
              max: 0.5,
              step: 0.1,
              unit: 'm',
              axis: 'x',
            },
            {
              id: 'depth',
              label: 'Depth',
              default: 0.5,
              min: 0.5,
              max: 0.5,
              step: 0.1,
              unit: 'm',
              axis: 'z',
            },
            {
              id: 'height',
              label: 'Height',
              default: 0.85,
              min: 0.85,
              max: 0.85,
              step: 0.1,
              unit: 'm',
              axis: 'y',
            },
          ],
        },
      )
      const closeIssues = layoutIssuesFromScene([level, diningTable, diningChair])
      expect(
        closeIssues.filter((i) => i.type === 'item_too_close' || i.type === 'item_overlap'),
      ).toEqual([])

      const overlappingChair = {
        ...diningChair,
        id: 'procedural-item_overlap_chair' as const,
        position: [0.9, 0, 0] as [number, number, number],
      }
      const overlapIssues = layoutIssuesFromScene([level, diningTable, overlappingChair])
      expect(overlapIssues).toContainEqual(expect.objectContaining({ type: 'item_overlap' }))

      // Non-generic category ("lighting") named "Table lamp" must not match as a worktop pair
      const floorTableLamp = makeProcedural(
        'procedural-item_table_lamp',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          name: 'Table lamp',
          classification: { category: 'lighting', functionTags: ['lighting'], tags: [] },
        },
      )
      const lampChairIssues = layoutIssuesFromScene([level, floorTableLamp, diningChair])
      expect(lampChairIssues).toContainEqual(expect.objectContaining({ type: 'item_too_close' }))

      // Snake-case floor_mat procedural underlay is excluded from occupied footprints
      const floorMat = makeProcedural('procedural-item_floor_mat', level.id, [0, 0, 0], [0, 0, 0], {
        ...overlapBlockRecipe,
        name: 'Entry cover',
        classification: { category: 'floor_mat', functionTags: ['decor'], tags: [] },
        parameters: [
          {
            id: 'width',
            label: 'Width',
            default: 2,
            min: 2,
            max: 2,
            step: 0.1,
            unit: 'm',
            axis: 'x',
          },
          {
            id: 'depth',
            label: 'Depth',
            default: 2,
            min: 2,
            max: 2,
            step: 0.1,
            unit: 'm',
            axis: 'z',
          },
          {
            id: 'height',
            label: 'Height',
            default: 0.01,
            min: 0.01,
            max: 0.01,
            step: 0.005,
            unit: 'm',
            axis: 'y',
          },
        ],
      })
      expect(collectOccupiedFootprints([level, floorMat])).toEqual([])
    })

    test('resolves mounting origin and ceiling elevation for items hosted on a hanging procedural shelf', () => {
      const level = LevelNode.parse({ id: 'level_hang', name: 'G', level: 0, height: 2.8 })
      const ceiling = CeilingNode.parse({
        id: 'ceiling_hang',
        parentId: level.id,
        polygon: [
          [-3, -3],
          [3, -3],
          [3, 3],
          [-3, 3],
        ],
      })
      const hangingShelfRecipe = {
        ...overlapBlockRecipe,
        name: 'Hanging Shelf',
        mounting: { attachTo: 'ceiling', reference: 'mount' },
        parts: [
          {
            id: 'shelf',
            label: 'Shelf',
            count: 1,
            shapes: [
              {
                id: 'deck_board',
                primitive: 'box',
                slot: 'wood',
                size: [1, 0.1, 0.4],
                position: [0, 0.05, 0],
              },
              {
                id: 'left_rod',
                primitive: 'box',
                slot: 'wood',
                size: [0.04, 0.7, 0.04],
                position: [-0.48, 0.45, 0],
              },
              {
                id: 'right_rod',
                primitive: 'box',
                slot: 'wood',
                size: [0.04, 0.7, 0.04],
                position: [0.48, 0.45, 0],
              },
            ],
          },
        ],
        surfaces: [
          { id: 'mount', label: 'Mount', position: [0.5, 0.8, 0], size: [0.2, 0.2] },
          { id: 'deck', label: 'Deck', position: [0, 0.1, 0], size: [0.8, 0.4] },
        ],
        parameters: [
          {
            id: 'width',
            label: 'Width',
            default: 1,
            min: 1,
            max: 1,
            step: 0.1,
            unit: 'm',
            axis: 'x',
          },
          {
            id: 'depth',
            label: 'Depth',
            default: 0.4,
            min: 0.4,
            max: 0.4,
            step: 0.1,
            unit: 'm',
            axis: 'z',
          },
          {
            id: 'height',
            label: 'Height',
            default: 0.8,
            min: 0.8,
            max: 0.8,
            step: 0.1,
            unit: 'm',
            axis: 'y',
          },
        ],
      }
      const shelf = makeProcedural(
        'procedural-item_hanging_shelf',
        ceiling.id,
        [0.5, 0, 0],
        [0, 0, 0],
        hangingShelfRecipe,
        {
          children: ['item_pot', 'procedural-item_hanging_bowl'],
          attachments: {
            item_pot: 'deck',
            'procedural-item_hanging_bowl': 'deck',
          },
        },
      )
      const hostedPot = ItemNode.parse(
        item('item_pot', [0, 0, 0], [0.2, 0.25, 0.2], 'Pot', 0, shelf.id),
      )
      const hostedBowl = makeProcedural(
        'procedural-item_hanging_bowl',
        shelf.id,
        [0.3, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          name: 'Hanging Bowl',
          parameters: [
            {
              id: 'width',
              label: 'Width',
              default: 0.2,
              min: 0.2,
              max: 0.2,
              step: 0.1,
              unit: 'm',
              axis: 'x',
            },
            {
              id: 'depth',
              label: 'Depth',
              default: 0.2,
              min: 0.2,
              max: 0.2,
              step: 0.1,
              unit: 'm',
              axis: 'z',
            },
            {
              id: 'height',
              label: 'Height',
              default: 0.15,
              min: 0.15,
              max: 0.15,
              step: 0.05,
              unit: 'm',
              axis: 'y',
            },
          ],
        },
      )
      const floorTable = ItemNode.parse(
        item('item_below', [0, 0, 0], [1, 0.9, 1], 'Floor Table', 0, level.id),
      )
      const allNodes = [level, ceiling, shelf, hostedPot, hostedBowl, floorTable]
      const footprints = collectOccupiedFootprints(allNodes)
      const potFp = footprints.find((entry) => entry.id === 'item_pot')
      expect(potFp?.aabb).toEqual({
        minX: expect.closeTo(-0.1, 6),
        maxX: expect.closeTo(0.1, 6),
        minZ: expect.closeTo(-0.1, 6),
        maxZ: expect.closeTo(0.1, 6),
      })
      expect(
        collectOccupiedFootprints(allNodes, { levelId: level.id, floorOnly: true }).map(
          (entry) => entry.id,
        ),
      ).toEqual([floorTable.id])
      expect(
        findItemItemCollisions({
          nodes: allNodes,
          levelId: level.id,
        }),
      ).toEqual([])
    })

    test('resolves swept heights for non-recessed ceiling procedural items with motions', () => {
      const level = LevelNode.parse({ id: 'level_fan', name: 'G', level: 0, height: 2.8 })
      const ceiling = CeilingNode.parse({
        id: 'ceiling_fan',
        parentId: level.id,
        polygon: [
          [-3, -3],
          [3, -3],
          [3, 3],
          [-3, 3],
        ],
      })
      const ceilingFanRecipe = {
        ...overlapBlockRecipe,
        version: 2,
        name: 'Ceiling Fan',
        description: 'Surface-mounted ceiling fan with spinning blades',
        mounting: { attachTo: 'ceiling', reference: 'canopy' },
        surfaces: [{ id: 'canopy', label: 'Canopy', position: [0, 0.4, 0], size: [0.2, 0.2] }],
        parts: [
          {
            id: 'rod',
            label: 'Downrod',
            count: 1,
            shapes: [
              {
                id: 'shaft',
                primitive: 'cylinder',
                slot: 'wood',
                size: [0.08, 0.4, 0.08],
                position: [0, 0.2, 0],
              },
            ],
          },
          {
            id: 'blades',
            label: 'Blades',
            count: 1,
            motion: {
              kind: 'spin',
              pivot: [0, 0.05, 0],
              axis: 'y',
              radiansPerSecond: 4,
            },
            shapes: [
              {
                id: 'blade_x',
                primitive: 'box',
                slot: 'wood',
                size: [1.2, 0.04, 0.14],
                position: [0, 0.05, 0],
              },
            ],
          },
        ],
      }
      const fan = makeProcedural(
        'procedural-item_ceiling_fan',
        ceiling.id,
        [0, 0, 0],
        [0, 0, 0],
        ceilingFanRecipe,
      )
      const floorTable = ItemNode.parse(
        item('item_under_fan', [0, 0, 0], [1.2, 0.8, 1.2], 'Dining Table', 0, level.id),
      )

      // Fan hangs at ~2.4..2.8 m, well above the 0..0.8 m table: must not collide.
      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, fan, floorTable],
          levelId: level.id,
        }),
      ).toEqual([])
      expect(
        layoutIssuesFromScene([level, ceiling, fan, floorTable]).filter(
          (issue) => issue.type === 'item_overlap' || issue.type === 'item_too_close',
        ),
      ).toEqual([])

      // A ceiling fixture whose vertical motion sweeps down into the table must still collide.
      const dropFixtureRecipe = {
        ...ceilingFanRecipe,
        name: 'Drop Pendant',
        parts: [
          ceilingFanRecipe.parts[0]!,
          {
            id: 'drop',
            label: 'Drop Body',
            count: 1,
            motion: {
              kind: 'slide',
              axis: 'y',
              distance: -2.0,
              duration: 1,
            },
            shapes: [
              {
                id: 'pendant',
                primitive: 'box',
                slot: 'wood',
                size: [0.5, 0.2, 0.5],
                position: [0, 0.1, 0],
              },
            ],
          },
        ],
      }
      const dropFixture = makeProcedural(
        'procedural-item_drop_fixture',
        ceiling.id,
        [0, 0, 0],
        [0, 0, 0],
        dropFixtureRecipe,
      )
      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, dropFixture, floorTable],
          levelId: level.id,
        }),
      ).toContainEqual(
        expect.objectContaining({
          aId: dropFixture.id,
          bId: floorTable.id,
          violation: 'overlap',
        }),
      )
    })
    test('named attachment waives resting contact but still flags penetration into the host surface', () => {
      const level = LevelNode.parse({ id: 'level_attach_y', name: 'G', level: 0 })
      const tableRecipe = {
        ...overlapBlockRecipe,
        name: 'Procedural Table',
        surfaces: [
          {
            id: 'top',
            label: 'Tabletop',
            position: [0, 0.9, 0],
            size: [1.8, 1.8],
          },
        ],
      }
      const restingLamp = ItemNode.parse(
        item(
          'item_lamp_rest',
          [0, 0, 0],
          [0.25, 0.4, 0.25],
          'Lamp',
          0,
          'procedural-item_attach_table',
        ),
      )
      const sunkLamp = ItemNode.parse(
        item(
          'item_lamp_sunk',
          [0, -0.2, 0],
          [0.25, 0.4, 0.25],
          'Lamp',
          0,
          'procedural-item_attach_table',
        ),
      )

      const restingTable = makeProcedural(
        'procedural-item_attach_table',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        tableRecipe,
        { children: [restingLamp.id], attachments: { [restingLamp.id]: 'top' } },
      )
      expect(
        findItemItemCollisions({ nodes: [level, restingTable, restingLamp], gap: 0.08 }),
      ).toEqual([])

      const sunkTable = makeProcedural(
        'procedural-item_attach_table',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        tableRecipe,
        { children: [sunkLamp.id], attachments: { [sunkLamp.id]: 'top' } },
      )
      const sunkHits = findItemItemCollisions({ nodes: [level, sunkTable, sunkLamp], gap: 0.08 })
      expect(sunkHits).toHaveLength(1)
      expect(sunkHits[0]?.violation).toBe('overlap')
    })

    test('projects swept reach X/Z bounds so a spinning ceiling fan collides with a tall cabinet in its sweep', () => {
      const level = LevelNode.parse({ id: 'level_fan_sweep', name: 'G', level: 0, height: 2.8 })
      const ceiling = CeilingNode.parse({
        id: 'ceiling_sweep',
        parentId: level.id,
        polygon: [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ],
        height: 2.8,
      })
      const fanRecipe = {
        ...overlapBlockRecipe,
        version: 2,
        name: 'Sweep Fan',
        description:
          'Ceiling fan whose 1.2m blade extends 0.07m along Z at rest but sweeps to 0.60m',
        mounting: { attachTo: 'ceiling', reference: 'canopy' },
        surfaces: [{ id: 'canopy', label: 'Canopy', position: [0, 0.4, 0], size: [0.2, 0.2] }],
        parts: [
          {
            id: 'rod',
            label: 'Downrod',
            count: 1,
            shapes: [
              {
                id: 'shaft',
                primitive: 'cylinder',
                slot: 'wood',
                size: [0.08, 0.4, 0.08],
                position: [0, 0.2, 0],
              },
            ],
          },
          {
            id: 'blades',
            label: 'Blades',
            count: 1,
            motion: {
              kind: 'spin',
              pivot: [0, 0.05, 0],
              axis: 'y',
              radiansPerSecond: 4,
            },
            shapes: [
              {
                id: 'blade_x',
                primitive: 'box',
                slot: 'wood',
                size: [1.2, 0.04, 0.14],
                position: [0, 0.05, 0],
              },
            ],
          },
        ],
      }
      const fan = makeProcedural(
        'procedural-item_sweep_fan',
        ceiling.id,
        [0, 0, 0],
        [0, 0, 0],
        fanRecipe,
      )
      // Tall cabinet at Z = 0.50m (outside static blade Z=0.07m, inside swept radius Z=0.60m) reaching fan height ~2.44m
      const tallCabinet = ItemNode.parse(
        item('item_tall_cab', [0, 0, 0.5], [0.4, 2.65, 0.2], 'Cabinet', 0, level.id),
      )
      const hits = findItemItemCollisions({ nodes: [level, ceiling, fan, tallCabinet], gap: 0 })
      expect(
        hits.some(
          (h) => [h.aId, h.bId].sort().join(',') === 'item_tall_cab,procedural-item_sweep_fan',
        ),
      ).toBe(true)
    })

    test('collectOccupiedFootprints and collision checks project non-planar tilted procedural items conservatively', () => {
      const level = LevelNode.parse({ id: 'level_tilt', name: 'G', level: 0 })
      const tilted = makeProcedural('procedural-item_tilted', level.id, [0, 0, 0], [0.2, 0, 0])
      expect(
        collectOccupiedFootprints([level, tilted], { levelId: level.id }).map((f) => f.id),
      ).toEqual([tilted.id])
      // Near-zero Euler round-trip tilt (<= 1e-6) matches inspectProceduralItemPlanFootprint and stays checked
      const nearZero = makeProcedural(
        'procedural-item_near_zero_tilt',
        level.id,
        [0, 0, 0],
        [1e-9, 0, -1e-9],
      )
      const neighbor = makeProcedural('procedural-item_near_zero_neighbor', level.id, [0, 0, 0])
      expect(
        collectOccupiedFootprints([level, nearZero], { levelId: level.id }).map((f) => f.id),
      ).toEqual([nearZero.id])
      expect(
        findItemItemCollisions({ nodes: [level, nearZero, neighbor], levelId: level.id }),
      ).toHaveLength(1)
      expect(
        findItemItemCollisions({ nodes: [level, tilted, neighbor], levelId: level.id }),
      ).toHaveLength(1)
      expect(findItemItemCollisions({ nodes: [level, tilted], levelId: level.id })).toEqual([])
    })

    test('itemHosts, collisions, heights, and scriptItemBoundsInLevel terminate cleanly on parent cycles', () => {
      const a = makeProcedural('procedural-item_cyc_a', 'procedural-item_cyc_b', [0, 0, 0])
      const b = makeProcedural('procedural-item_cyc_b', 'procedural-item_cyc_a', [0, 0, 0])
      const itemA = authoredItem('item_cyc_a', 'item_cyc_b', {
        name: 'Cycle Lamp A',
        category: 'lighting',
        size: [0.2, 0.3, 0.2],
      })
      const itemB = authoredItem('item_cyc_b', 'item_cyc_a', {
        name: 'Cycle Lamp B',
        category: 'lighting',
        size: [0.2, 0.3, 0.2],
      })
      const byId = new Map<string, AnyNode>([
        [a.id, a],
        [b.id, b],
        [itemA.id, itemA],
        [itemB.id, itemB],
      ])
      const nodesRecord = Object.fromEntries(byId)
      expect([...itemHosts(a, byId)]).toEqual([b.id])
      expect(findItemItemCollisions({ nodes: [a, b, itemA, itemB] })).toEqual([])
      expect(itemHeightsInLevel(itemA, nodesRecord, byId)).toBeUndefined()
      expect(scriptItemBoundsInLevel(itemA, nodesRecord)).toBeUndefined()
    })

    test('renaming a generic-category catalog chair preserves its dining-table clearance exemption', () => {
      const level = LevelNode.parse({ id: 'level_rename_chair', name: 'G', level: 0 })
      const table = ItemNode.parse({
        id: 'item_opaque_table',
        parentId: level.id,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        name: 'T',
        asset: {
          id: 'opaque_tbl_01',
          category: 'furniture',
          name: 'Dining table',
          src: '/items/t.glb',
          dimensions: [1.4, 0.75, 0.9],
          thumbnail: '',
        },
      })
      const chair = ItemNode.parse({
        id: 'item_opaque_chair',
        parentId: level.id,
        position: [0, 0, 0.72],
        rotation: [0, 0, 0],
        name: 'A',
        asset: {
          id: 'opaque_chr_01',
          category: 'furniture',
          name: 'Dining chair',
          src: '/items/c.glb',
          dimensions: [0.5, 0.85, 0.5],
          thumbnail: '',
        },
      })
      const issues = layoutIssuesFromScene([level, table, chair]).filter(
        (issue) => issue.type === 'item_too_close',
      )
      expect(issues).toEqual([])
    })

    test('proceduralNodePlanCorners returns corners in non-self-intersecting perimeter winding order', () => {
      const proc = makeProcedural(
        'procedural-item_winding',
        'level_1',
        [1, 0, 2],
        [0, Math.PI / 4, 0],
      )
      const corners = proceduralNodePlanCorners(proc)
      expect(corners).not.toBeNull()
      expect(corners!.length).toBe(4)
      // Signed shoelace area must be strictly positive (non-bowtie rectangle), not 0!
      let twiceArea = 0
      for (let i = 0; i < 4; i++) {
        const [x1, z1] = corners![i]!
        const [x2, z2] = corners![(i + 1) % 4]!
        twiceArea += x1 * z2 - x2 * z1
      }
      expect(Math.abs(twiceArea) / 2).toBeGreaterThan(0.5)
      // Opposite edges must have equal lengths (a bowtie has diagonals on two edges)
      const edges = corners!.map((a, i) => {
        const b = corners![(i + 1) % 4]!
        return Math.hypot(b[0] - a[0], b[1] - a[1])
      })
      expect(edges[0]!).toBeCloseTo(edges[2]!, 5)
      expect(edges[1]!).toBeCloseTo(edges[3]!, 5)
    })

    test('inspectProceduralItemPlanFootprint rejects wallId procedural items consistently', () => {
      const wallProc = makeProcedural(
        'procedural-item_wall_mounted',
        'wall_1',
        [1, 1, 0],
        [0, 0, 0],
        overlapBlockRecipe,
        { wallId: 'wall_1' },
      )
      expect(inspectProceduralItemPlanFootprint(wallProc)).toEqual({
        ok: false,
        reason: 'unsupported_attachment',
      })
    })

    test('named mid-height bookcase shelf waives the supporting shelf only and flags a too-tall vase intersecting the shelf above', () => {
      const level = LevelNode.parse({ id: 'level_bookcase', name: 'G', level: 0 })
      // Bookcase: width 0.80 m, depth 0.30 m, height 1.24 m.
      // Middle shelf top at y = 0.42 m (named surface), upper shelf at y = [0.82, 0.84] -> 0.40 m clear bay.
      // Left/right side panels at x = [-0.40, -0.38] and [0.38, 0.40], back panel at z = [-0.15, -0.13].
      const bookcaseRecipe = {
        ...overlapBlockRecipe,
        name: 'Bookcase',
        parts: [
          {
            id: 'frame',
            label: 'Frame',
            count: 1,
            shapes: [
              {
                id: 'bottom',
                primitive: 'box',
                slot: 'wood',
                size: [0.8, 0.02, 0.3],
                position: [0, 0.01, 0],
              },
              {
                id: 'mid',
                primitive: 'box',
                slot: 'wood',
                size: [0.76, 0.02, 0.3],
                position: [0, 0.41, 0],
              },
              {
                id: 'upper',
                primitive: 'box',
                slot: 'wood',
                size: [0.76, 0.02, 0.3],
                position: [0, 0.83, 0],
              },
              {
                id: 'top',
                primitive: 'box',
                slot: 'wood',
                size: [0.8, 0.02, 0.3],
                position: [0, 1.23, 0],
              },
              {
                id: 'left',
                primitive: 'box',
                slot: 'wood',
                size: [0.02, 1.24, 0.3],
                position: [-0.39, 0.62, 0],
              },
              {
                id: 'right',
                primitive: 'box',
                slot: 'wood',
                size: [0.02, 1.24, 0.3],
                position: [0.39, 0.62, 0],
              },
              {
                id: 'back',
                primitive: 'box',
                slot: 'wood',
                size: [0.8, 1.24, 0.02],
                position: [0, 0.62, -0.14],
              },
            ],
          },
        ],
        surfaces: [
          {
            id: 'mid_shelf',
            label: 'Middle shelf',
            position: [0, 0.42, 0.02],
            size: [0.76, 0.28],
          },
        ],
      }

      const makeVase = (id: string, height: number, xOffset = 0) =>
        ItemNode.parse({
          id,
          parentId: 'procedural-item_bookcase',
          position: [xOffset, 0, 0],
          rotation: [0, 0, 0],
          name: id,
          asset: {
            id: `vase_${height}`,
            category: 'decor',
            name: 'Vase',
            src: '/items/vase.glb',
            dimensions: [0.16, height, 0.16],
            thumbnail: '',
          },
        })

      // 1. Short 30 cm vase fits inside the 40 cm shelf opening (even within 5 cm of the back panel)
      const shortVase = makeVase('item_short_vase', 0.3)
      const bookcaseWithShort = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        { children: [shortVase.id], attachments: { [shortVase.id]: 'mid_shelf' } },
      )
      expect(
        findItemItemCollisions({ nodes: [level, bookcaseWithShort, shortVase], levelId: level.id }),
      ).toEqual([])

      // 2. Too-tall 60 cm vase intersects the 2 cm upper shelf board (40 cm above mid_shelf) -> overlap!
      const tallVase = makeVase('item_tall_vase', 0.6)
      const bookcaseWithTall = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        { children: [tallVase.id], attachments: { [tallVase.id]: 'mid_shelf' } },
      )
      const tallHits = findItemItemCollisions({
        nodes: [level, bookcaseWithTall, tallVase],
        levelId: level.id,
      })
      expect(tallHits).toHaveLength(1)
      expect(tallHits[0]).toMatchObject({
        aId: bookcaseWithTall.id,
        bId: tallVase.id,
        violation: 'overlap',
      })

      // 3. Short vase shifted into the left side panel -> overlap!
      const sidePenetratingVase = makeVase('item_side_vase', 0.3, -0.35)
      const bookcaseWithSideHit = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        {
          children: [sidePenetratingVase.id],
          attachments: { [sidePenetratingVase.id]: 'mid_shelf' },
        },
      )
      const sideHits = findItemItemCollisions({
        nodes: [level, bookcaseWithSideHit, sidePenetratingVase],
        levelId: level.id,
      })
      expect(sideHits).toHaveLength(1)
      expect(sideHits[0]).toMatchObject({
        aId: bookcaseWithSideHit.id,
        bId: sidePenetratingVase.id,
        violation: 'overlap',
      })

      // 4. Child elevated to slice the bottom 15 mm of the 20 mm upper shelf board ([0.82, 0.84]) -> overlap!
      const slicingVase = ItemNode.parse({
        ...makeVase('item_slicing_vase', 0.25),
        position: [0, 0.405, 0],
      })
      const bookcaseWithSlicing = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 4, 0],
        bookcaseRecipe,
        { children: [slicingVase.id], attachments: { [slicingVase.id]: 'mid_shelf' } },
      )
      const sliceHits = findItemItemCollisions({
        nodes: [level, bookcaseWithSlicing, slicingVase],
        levelId: level.id,
      })
      expect(sliceHits).toHaveLength(1)
      expect(sliceHits[0]).toMatchObject({
        aId: bookcaseWithSlicing.id,
        bId: slicingVase.id,
        violation: 'overlap',
      })

      // 5. Script-backed catalog item on a procedural host resolves manifest bounds through
      //    corrective asset pose, attachment frame, and host floor lift before waiving support.
      const slab = SlabNode.parse({
        id: 'slab_bookcase_floor',
        parentId: level.id,
        polygon: [
          [0, 0],
          [6, 0],
          [6, 6],
          [0, 6],
        ],
        elevation: 0.05,
        thickness: 0.05,
      })
      const makeScriptLamp = (id: string) => {
        const lamp = authoredItem(id, 'procedural-item_bookcase', {
          name: 'Shelf Lamp',
          category: 'lighting',
          size: [0.16, 0.3, 0.16],
        })
        lamp.position = [0, 0, 0]
        lamp.rotation = [0, 0, 0]
        lamp.scale = [1, 1, 1]
        lamp.asset.offset = [0, 0, 0]
        lamp.asset.rotation = [0, 0, 0]
        lamp.asset.scale = [1, 1, 1]
        lamp.source!.manifest.bounds = {
          min: [-0.08, -0.2, -0.08],
          max: [0.08, 0.1, 0.08],
        }
        return lamp
      }

      // 5a. Identity asset corrections with bounds [-0.20, +0.10] at local Y=0 on mid_shelf (0.42 + 0.05 slab lift):
      //     occupies level Y [0.27, 0.57], piercing the 0.45..0.47 board -> must report overlap.
      const piercingLamp = makeScriptLamp('item_script_lamp_piercing')
      const bookcaseWithPiercingLamp = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        { children: [piercingLamp.id], attachments: { [piercingLamp.id]: 'mid_shelf' } },
      )
      const piercingNodes = {
        [level.id]: level,
        [slab.id]: slab,
        [bookcaseWithPiercingLamp.id]: bookcaseWithPiercingLamp,
        [piercingLamp.id]: piercingLamp,
      }
      const measuredPiercing = scriptItemBoundsInLevel(piercingLamp, piercingNodes)
      expect(measuredPiercing?.levelId).toBe(level.id)
      expect(measuredPiercing?.bounds.min[1]).toBeCloseTo(0.27, 6)
      expect(measuredPiercing?.bounds.max[1]).toBeCloseTo(0.57, 6)
      const toLevel = scriptItemToLevel(piercingLamp, piercingNodes)
      expect(toLevel?.([0, -0.2, 0])[1]).toBeCloseTo(0.27, 6)
      const piercingHits = findItemItemCollisions({
        nodes: [level, slab, bookcaseWithPiercingLamp, piercingLamp],
        levelId: level.id,
      })
      expect(piercingHits).toHaveLength(1)
      expect(piercingHits[0]).toMatchObject({
        aId: bookcaseWithPiercingLamp.id,
        bId: piercingLamp.id,
        violation: 'overlap',
      })

      // 5b. Corrective asset.offset [0, 0.20, 0] seats the lamp cleanly on mid_shelf ([0.47, 0.77]) -> fits in 40 cm bay.
      const seatedLamp = makeScriptLamp('item_script_lamp_seated')
      seatedLamp.asset.offset = [0, 0.2, 0]
      const bookcaseWithSeatedLamp = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        { children: [seatedLamp.id], attachments: { [seatedLamp.id]: 'mid_shelf' } },
      )
      expect(
        findItemItemCollisions({
          nodes: [level, slab, bookcaseWithSeatedLamp, seatedLamp],
          levelId: level.id,
        }),
      ).toEqual([])

      // 5c. Corrective offset + 2x vertical node scale puts the top at 1.07 (hitting 0.87..0.89 upper board) -> overlap.
      const tallScriptLamp = makeScriptLamp('item_script_lamp_tall')
      tallScriptLamp.asset.offset = [0, 0.2, 0]
      tallScriptLamp.scale = [1, 2, 1]
      const bookcaseWithTallScriptLamp = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        { children: [tallScriptLamp.id], attachments: { [tallScriptLamp.id]: 'mid_shelf' } },
      )
      const tallScriptHits = findItemItemCollisions({
        nodes: [level, slab, bookcaseWithTallScriptLamp, tallScriptLamp],
        levelId: level.id,
      })
      expect(tallScriptHits).toHaveLength(1)
      expect(tallScriptHits[0]).toMatchObject({
        aId: bookcaseWithTallScriptLamp.id,
        bId: tallScriptLamp.id,
        violation: 'overlap',
      })

      // 5d. Animated script lamp cannot fall back to catalog itemLevelHeightRange to waive the host board.
      const animatedLamp = makeScriptLamp('item_script_lamp_animated')
      animatedLamp.source!.manifest.bounds = {
        min: [-0.08, 0, -0.08],
        max: [0.08, 0.3, 0.08],
      }
      animatedLamp.source!.manifest.animations = [{ name: 'flicker', duration: 1 }]
      const bookcaseWithAnimatedLamp = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        { children: [animatedLamp.id], attachments: { [animatedLamp.id]: 'mid_shelf' } },
      )
      expect(
        findItemItemCollisions({
          nodes: [level, slab, bookcaseWithAnimatedLamp, animatedLamp],
          levelId: level.id,
        }),
      ).toHaveLength(1)

      // 5e. Plain catalog item with near-zero Euler tilt still resolves height via PLANAR_ROTATION_EPSILON.
      const microTiltedVase = ItemNode.parse({
        ...makeVase('item_micro_tilted_vase', 0.3),
        rotation: [1e-9, 0, -1e-9],
      })
      const bookcaseWithMicroTilt = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        { children: [microTiltedVase.id], attachments: { [microTiltedVase.id]: 'mid_shelf' } },
      )
      expect(
        findItemItemCollisions({
          nodes: [level, slab, bookcaseWithMicroTilt, microTiltedVase],
          levelId: level.id,
        }),
      ).toEqual([])

      // 6. Nested descendant (bookcase -> tray -> script lamp) on a rotated bookcase standing on
      //    a slab with a 0.100 m floor finish (0.050 + 0.001 + 0.100 = 0.151 m) with nonzero X/Z offsets.
      const finishedSlab = SlabNode.parse({
        id: 'slab_bookcase_finished',
        parentId: level.id,
        polygon: [
          [0, 0],
          [6, 0],
          [6, 6],
          [0, 6],
        ],
        elevation: 0.05,
        thickness: 0.05,
        surfaceScript: {
          kind: 'script',
          script: '1'.repeat(64),
          artifact: '0'.repeat(64),
          params: {},
          inputs: 'finished_slab_inputs',
          manifest: {
            version: 1,
            bounds: { min: [0, 0, 0], max: [6, 0.1, 6] },
            triangles: 12,
            materials: [],
          },
        },
      })
      const tray = ItemNode.parse({
        id: 'item_shelf_tray',
        parentId: 'procedural-item_bookcase',
        position: [0.15, 0, -0.02],
        rotation: [0, Math.PI / 4, 0],
        name: 'Shelf Tray',
        asset: {
          id: 'tray_4cm',
          category: 'decor',
          name: 'Tray',
          src: '/items/tray.glb',
          dimensions: [0.22, 0.04, 0.2],
          thumbnail: '',
        },
      })
      const makeNestedLamp = (id: string, height: number) => {
        const lamp = authoredItem(id, tray.id, {
          name: 'Nested Lamp',
          category: 'lighting',
          size: [0.12, height, 0.12],
        })
        lamp.position = [0.04, 0.04, 0.03]
        lamp.rotation = [0, 0, 0]
        lamp.scale = [1, 1, 1]
        lamp.asset.offset = [0, 0, 0]
        lamp.asset.rotation = [0, 0, 0]
        lamp.asset.scale = [1, 1, 1]
        lamp.source!.manifest.bounds = {
          min: [-0.06, 0, -0.06],
          max: [0.06, height, 0.06],
        }
        return lamp
      }
      const shortNestedLamp = makeNestedLamp('item_nested_lamp_short', 0.2)
      const bookcaseWithNestedShort = makeProcedural(
        'procedural-item_bookcase',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        {
          children: [tray.id],
          attachments: { [tray.id]: 'mid_shelf' },
        },
      )
      const trayWithShort = { ...tray, children: [shortNestedLamp.id] }
      const nestedShortNodes: AnyNode[] = [
        level,
        finishedSlab,
        bookcaseWithNestedShort,
        trayWithShort,
        shortNestedLamp,
      ]
      const nestedShortRecord = Object.fromEntries(nestedShortNodes.map((n) => [n.id, n]))
      const nestedBounds = scriptItemBoundsInLevel(shortNestedLamp, nestedShortRecord)
      // 0.151 (slab+finish) + 0.42 (mid_shelf) + 0.04 (tray) = 0.611 .. 0.811
      expect(nestedBounds?.bounds.min[1]).toBeCloseTo(0.611, 5)
      expect(nestedBounds?.bounds.max[1]).toBeCloseTo(0.811, 5)
      // Two-hop rotated X/Z: bookcase yaw=+pi/2 maps local (x,z) -> (2+z, 2-x)
      // tray origin in bookcase local: (0.15, 0.42, 0.00); lamp local (0.04, 0.04, 0.03) turned by +pi/4:
      const c45 = Math.SQRT1_2
      const localX = 0.15 + 0.04 * c45 + 0.03 * c45
      const localZ = 0.0 + (-0.04 * c45 + 0.03 * c45)
      const expectedWorldX = 2 + localZ
      const expectedWorldZ = 2 - localX
      expect((nestedBounds!.bounds.min[0] + nestedBounds!.bounds.max[0]) / 2).toBeCloseTo(
        expectedWorldX,
        5,
      )
      expect((nestedBounds!.bounds.min[2] + nestedBounds!.bounds.max[2]) / 2).toBeCloseTo(
        expectedWorldZ,
        5,
      )
      // Both fit cleanly below the upper shelf board ([0.971, 0.991]) in findItemItemCollisions & verifyScene.
      expect(
        findItemItemCollisions({ nodes: nestedShortNodes, levelId: level.id, gap: 0 }),
      ).toEqual([])
      const nestedLevelWithChildren = {
        ...level,
        children: [finishedSlab.id, bookcaseWithNestedShort.id],
      }
      const nestedVerify = verifyScene(
        {
          ...nestedShortRecord,
          [level.id]: nestedLevelWithChildren,
        },
        {},
        { activeLevelId: level.id },
      ).result
      expect(
        nestedVerify.issues.filter(
          (issue) =>
            issue.type === 'item_overlap' &&
            issue.nodeIds?.includes(bookcaseWithNestedShort.id) &&
            issue.nodeIds?.includes(shortNestedLamp.id),
        ),
      ).toEqual([])

      // 6b. Floor finish lift (0.151 vs bare 0.050) catches a ceiling obstruction hanging down to 0.750 m
      //     (lamp spans [0.611, 0.811], overlapping by 61 mm).
      const ceiling = CeilingNode.parse({
        id: 'ceiling_finish_check',
        parentId: level.id,
        height: 3,
        polygon: [
          [0, 0],
          [6, 0],
          [6, 6],
          [0, 6],
        ],
      })
      const ceilingObstruction = authoredItem('item_ceiling_obstruction', ceiling.id, {
        name: 'Low Pendant',
        category: 'lighting',
        size: [0.2, 2.24, 0.2],
      })
      ceilingObstruction.position = [expectedWorldX, 0, expectedWorldZ]
      ceilingObstruction.asset.attachTo = 'ceiling'
      ceilingObstruction.source!.manifest.bounds = {
        min: [-0.1, -2.24, -0.1],
        max: [0.1, 0, 0.1],
      }
      // ceiling underside = 3 - 0.01 = 2.99; obstruction bottom = 2.99 - 2.24 = 0.750 m
      const obstructionHits = findItemItemCollisions({
        nodes: [...nestedShortNodes, ceiling, ceilingObstruction],
        levelId: level.id,
        gap: 0,
      })
      expect(
        obstructionHits.some(
          (hit) =>
            (hit.aId === shortNestedLamp.id && hit.bId === ceilingObstruction.id) ||
            (hit.bId === shortNestedLamp.id && hit.aId === ceilingObstruction.id),
        ),
      ).toBe(true)

      // 6c. Tall-lamp control: a 45 cm nested lamp on the tray ([0.611, 1.061]) hits the upper board ([0.971, 0.991]).
      const tallNestedLamp = makeNestedLamp('item_nested_lamp_tall', 0.45)
      const trayWithTall = { ...tray, children: [tallNestedLamp.id] }
      const tallNestedHits = findItemItemCollisions({
        nodes: [level, finishedSlab, bookcaseWithNestedShort, trayWithTall, tallNestedLamp],
        levelId: level.id,
        gap: 0,
      })
      expect(tallNestedHits).toContainEqual(
        expect.objectContaining({
          aId: bookcaseWithNestedShort.id,
          bId: tallNestedLamp.id,
          violation: 'overlap',
        }),
      )

      // 6d. Moving procedural descendant on a named-attachment surface (bookcase -> 4 cm procedural tray -> riser):
      //     a riser sliding +0.31 m upward pierces the upper shelf board ([0.971, 0.991]) and must report the same
      //     0.006 m² overlap as its frozen +0.31 m endpoint, while a riser sliding -0.31 m downward or staying
      //     under the board must stay clear.
      const proceduralTrayRecipe = {
        ...overlapBlockRecipe,
        version: 1 as const,
        name: 'Procedural Shelf Tray',
        parts: [
          {
            id: 'tray_body',
            label: 'Tray Body',
            count: 1,
            shapes: [
              {
                id: 'deck',
                primitive: 'box' as const,
                slot: 'wood',
                size: [0.22, 0.04, 0.2],
                position: [0, 0.02, 0],
              },
            ],
          },
        ],
        surfaces: [{ id: 'top', label: 'Tray Top', position: [0, 0.04, 0], size: [0.2, 0.18] }],
      }
      const makeSlidingRiserRecipe = (opts: {
        axis: 'x' | 'y' | 'z'
        distance?: number
        carriageHeight?: number
        carriageCenterY?: number
      }) => {
        const carriageHeight = opts.carriageHeight ?? 0.12
        const carriageCenterY = opts.carriageCenterY ?? 0.08
        return {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Shelf Riser',
          parts: [
            {
              id: 'foot',
              label: 'Foot',
              count: 1,
              shapes: [
                {
                  id: 'base',
                  primitive: 'box' as const,
                  slot: 'wood',
                  size: [0.1, 0.02, 0.06],
                  position: [0, 0.01, 0],
                },
              ],
            },
            {
              id: 'carriage',
              label: 'Carriage',
              count: 1,
              ...(opts.distance !== undefined
                ? {
                    motion: {
                      kind: 'slide' as const,
                      axis: opts.axis,
                      distance: opts.distance,
                      duration: 1,
                    },
                  }
                : {}),
              shapes: [
                {
                  id: 'column',
                  primitive: 'box' as const,
                  slot: 'wood',
                  size: [0.1, carriageHeight, 0.06],
                  position: [0, carriageCenterY, 0],
                },
              ],
            },
          ],
        }
      }

      const buildBookcaseTrayRiserScene = (
        riserId: string,
        riserDesign: Record<string, unknown>,
      ): Record<string, AnyNode> => {
        let scene: Record<string, AnyNode> = {
          [level.id]: { ...level, children: [finishedSlab.id] },
          [finishedSlab.id]: finishedSlab,
        }
        const placedBookcase = planDesignPlacement(scene, {
          id: 'procedural-item_bookcase_riser',
          design: bookcaseRecipe,
          hostId: level.id,
          position: [2, 0, 2],
          rotation: Math.PI / 2,
        })
        scene = {
          ...scene,
          [level.id]: {
            ...(scene[level.id] as LevelNode),
            children: [finishedSlab.id, placedBookcase.node.id],
          },
          [placedBookcase.node.id]: placedBookcase.node,
        }
        const placedTray = planDesignPlacement(scene, {
          id: 'procedural-item_shelf_tray',
          design: proceduralTrayRecipe,
          hostId: placedBookcase.node.id,
          surfaceId: 'mid_shelf',
          position: [0, 0, 0],
        })
        scene = {
          ...scene,
          [placedBookcase.node.id]: {
            ...placedBookcase.node,
            children: [placedTray.node.id],
            attachments: placedTray.hostUpdate!.attachments,
          },
          [placedTray.node.id]: placedTray.node,
        }
        const placedRiser = planDesignPlacement(scene, {
          id: riserId,
          design: riserDesign,
          hostId: placedTray.node.id,
          surfaceId: 'top',
          position: [0, 0, 0],
        })
        return {
          ...scene,
          [placedTray.node.id]: {
            ...placedTray.node,
            children: [placedRiser.node.id],
            attachments: placedRiser.hostUpdate!.attachments,
          },
          [placedRiser.node.id]: placedRiser.node,
        }
      }

      // Frozen +0.31 m endpoint control: carriage centered at y = 0.08 + 0.31 = 0.39 ([0.33, 0.45] -> level [0.941, 1.061]).
      const frozenEndpointScene = buildBookcaseTrayRiserScene(
        'procedural-item_riser_frozen',
        makeSlidingRiserRecipe({ axis: 'y', carriageCenterY: 0.39 }),
      )
      const frozenHits = findItemItemCollisions({
        nodes: Object.values(frozenEndpointScene),
        levelId: level.id,
        gap: 0,
      })
      expect(frozenHits).toEqual([
        expect.objectContaining({
          aId: 'procedural-item_bookcase_riser',
          bId: 'procedural-item_riser_frozen',
          violation: 'overlap',
          reading: { overlapAreaM2: 0.006 },
        }),
      ])

      // Moving +0.31 m upward riser: rest [0, 0.14] clears the upper board, swept [0, 0.45] pierces it.
      const risingUpScene = buildBookcaseTrayRiserScene(
        'procedural-item_riser_up',
        makeSlidingRiserRecipe({ axis: 'y', distance: 0.31 }),
      )
      const risingUpHits = findItemItemCollisions({
        nodes: Object.values(risingUpScene),
        levelId: level.id,
        gap: 0,
      })
      expect(risingUpHits).toEqual([
        expect.objectContaining({
          aId: 'procedural-item_bookcase_riser',
          bId: 'procedural-item_riser_up',
          violation: 'overlap',
          reading: { overlapAreaM2: 0.006 },
        }),
      ])
      const risingUpVerified = verifyScene(risingUpScene, {}, { activeLevelId: level.id }).result
      expect(risingUpVerified.issues).toContainEqual(
        expect.objectContaining({
          type: 'item_overlap',
          nodeIds: expect.arrayContaining([
            'procedural-item_bookcase_riser',
            'procedural-item_riser_up',
          ]),
        }),
      )

      // Control: riser sliding -0.31 m downward within the shelf opening ([0.31, 0.34] -> [0, 0.34], level [0.611, 0.951]) stays clear.
      const slidingDownScene = buildBookcaseTrayRiserScene(
        'procedural-item_riser_down',
        makeSlidingRiserRecipe({
          axis: 'y',
          distance: -0.31,
          carriageHeight: 0.03,
          carriageCenterY: 0.325,
        }),
      )
      expect(
        findItemItemCollisions({
          nodes: Object.values(slidingDownScene),
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])
      expect(
        verifyScene(slidingDownScene, {}, { activeLevelId: level.id }).result.issues.filter(
          (issue) => issue.type === 'item_overlap',
        ),
      ).toEqual([])

      // Control: riser sliding +0.20 m upward but staying under the upper board ([0, 0.34], level [0.611, 0.951]) stays clear.
      const stayingUnderScene = buildBookcaseTrayRiserScene(
        'procedural-item_riser_under',
        makeSlidingRiserRecipe({ axis: 'y', distance: 0.2 }),
      )
      expect(
        findItemItemCollisions({
          nodes: Object.values(stayingUnderScene),
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])

      // Swept X/Z: riser sliding -0.36 m horizontally into the left bookcase panel ([-0.40, -0.38]) must report overlap,
      // while +0.10 m staying inside the bay stays clear.
      const slidingSideHitScene = buildBookcaseTrayRiserScene(
        'procedural-item_riser_side_hit',
        makeSlidingRiserRecipe({ axis: 'x', distance: -0.36 }),
      )
      expect(
        findItemItemCollisions({
          nodes: Object.values(slidingSideHitScene),
          levelId: level.id,
          gap: 0,
        }),
      ).toContainEqual(
        expect.objectContaining({
          aId: 'procedural-item_bookcase_riser',
          bId: 'procedural-item_riser_side_hit',
          violation: 'overlap',
        }),
      )
      const slidingSideClearScene = buildBookcaseTrayRiserScene(
        'procedural-item_riser_side_clear',
        makeSlidingRiserRecipe({ axis: 'x', distance: 0.1 }),
      )
      expect(
        findItemItemCollisions({
          nodes: Object.values(slidingSideClearScene),
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])

      // Overhanging descendant sunk below surfaceY - STACK_TOLERANCE whose rest AABB is outside the
      // bookcase's rest AABB, sliding horizontally into mid_shelf: fallback uses sweptPlanAabb so it
      // still reports overlap instead of skipping on disjoint rest AABBs.
      const overhangingTray = ItemNode.parse({
        ...tray,
        id: 'item_overhanging_tray',
        parentId: 'procedural-item_bookcase_overhang',
        position: [0.46, 0, 0],
        rotation: [0, 0, 0],
      })
      const sunkenOverhangingRiser = makeProcedural(
        'procedural-item_riser_overhang_sunk',
        overhangingTray.id,
        [0.05, -0.05, 0],
        [0, 0, 0],
        makeSlidingRiserRecipe({ axis: 'x', distance: -0.25 }),
      )
      const bookcaseWithOverhang = makeProcedural(
        'procedural-item_bookcase_overhang',
        level.id,
        [2, 0, 2],
        [0, Math.PI / 2, 0],
        bookcaseRecipe,
        {
          children: [overhangingTray.id],
          attachments: { [overhangingTray.id]: 'mid_shelf' },
        },
      )
      const overhangHits = findItemItemCollisions({
        nodes: [
          level,
          finishedSlab,
          bookcaseWithOverhang,
          { ...overhangingTray, children: [sunkenOverhangingRiser.id] },
          sunkenOverhangingRiser,
        ],
        levelId: level.id,
        gap: 0,
      })
      expect(overhangHits).toContainEqual(
        expect.objectContaining({
          aId: bookcaseWithOverhang.id,
          bId: sunkenOverhangingRiser.id,
          violation: 'overlap',
        }),
      )

      // v2 part-tree prismatic joint descendant on mid_shelf also sweeps upward into the upper board.
      const v2PrismaticRiser = makeProcedural(
        'procedural-item_riser_v2_joint',
        'procedural-item_shelf_tray',
        [0, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 2 as const,
          name: 'Prismatic Shelf Riser',
          parts: [
            {
              id: 'foot',
              label: 'Foot',
              count: 1,
              shapes: [
                {
                  id: 'base',
                  primitive: 'box' as const,
                  slot: 'wood',
                  size: [0.1, 0.02, 0.06],
                  position: [0, 0.01, 0],
                },
              ],
            },
            {
              id: 'carriage',
              label: 'Carriage',
              count: 1,
              parent: 'foot',
              shapes: [
                {
                  id: 'column',
                  primitive: 'box' as const,
                  slot: 'wood',
                  size: [0.1, 0.12, 0.06],
                  position: [0, 0.08, 0],
                },
              ],
            },
          ],
          joints: [
            {
              child: 'carriage',
              kind: 'prismatic' as const,
              origin: [0, 0, 0],
              axis: [0, 1, 0],
              open: 0.31,
            },
          ],
        },
      )
      const v2TrayBase = risingUpScene['procedural-item_shelf_tray'] as ProceduralItemNode
      const v2SceneNodes: AnyNode[] = [
        risingUpScene[level.id]!,
        finishedSlab,
        risingUpScene['procedural-item_bookcase_riser']!,
        {
          ...v2TrayBase,
          children: [v2PrismaticRiser.id],
          attachments: { [v2PrismaticRiser.id]: 'top' },
        },
        v2PrismaticRiser,
      ]
      expect(
        findItemItemCollisions({ nodes: v2SceneNodes, levelId: level.id, gap: 0 }),
      ).toContainEqual(
        expect.objectContaining({
          aId: 'procedural-item_bookcase_riser',
          bId: v2PrismaticRiser.id,
          violation: 'overlap',
        }),
      )
    })

    test('ground fallback samples sloping terrain at the node origin rather than off-center footprint center', () => {
      const baseTerrain = createTerrainField({ cols: 17, rows: 17, spacing: 1, origin: [-8, -8] })
      const plateau = flattenPatch(baseTerrain, { minX: 2, minZ: 2, maxX: 5, maxZ: 5 }, 2.5)
      const building = BuildingNode.parse({
        id: 'building_terrain_origin',
        parentId: 'site_terrain_origin',
        children: ['level_terrain_origin'],
      })
      const level = LevelNode.parse({
        id: 'level_terrain_origin',
        parentId: building.id,
        name: 'G',
        level: 0,
        children: ['procedural-item_offcenter_terrain', 'item_plateau_block', 'item_low_block'],
      })
      const site = {
        id: 'site_terrain_origin',
        type: 'site',
        object: 'node',
        parentId: null,
        visible: true,
        metadata: {},
        children: [building.id],
        terrain: encodeTerrainField(applyHeightPatch(baseTerrain, plateau as never)),
      } as unknown as AnyNode

      // Off-center procedural item: node origin at [0, 0, 3] (ground = 0 m), shape centered at local [3, 0.5, 0]
      // -> world footprint center at [3, 0, 3] (over the 2.5 m plateau!).
      const offCenterRecipe = {
        ...overlapBlockRecipe,
        name: 'Cantilever Bench',
        parts: [
          {
            id: 'seat',
            label: 'Seat',
            count: 1,
            shapes: [
              {
                id: 'bar',
                primitive: 'box' as const,
                slot: 'wood',
                size: [0.6, 1.0, 0.6],
                position: [3, 0.5, 0],
              },
            ],
          },
        ],
      }
      const offCenter = makeProcedural(
        'procedural-item_offcenter_terrain',
        level.id,
        [0, 0, 3],
        [0, 0, 0],
        offCenterRecipe,
      )
      // Floor item at [3, 0, 3] sits on the 2.5 m plateau ([2.5, 3.5]) -> clears offCenter ([0, 1]).
      const plateauBlock = ItemNode.parse({
        id: 'item_plateau_block',
        parentId: level.id,
        position: [3, 0, 3],
        rotation: [0, 0, 0],
        name: 'Plateau Block',
        asset: {
          id: 'blk_plateau',
          category: 'furniture',
          name: 'Block',
          src: '/items/b.glb',
          dimensions: [0.5, 1.0, 0.5],
          thumbnail: '',
        },
      })
      // If offCenter had wrongly sampled ground at its footprint center (2.5 m), it would collide with plateauBlock!
      expect(
        findItemItemCollisions({
          nodes: [site, building, level, offCenter, plateauBlock],
          levelId: level.id,
        }),
      ).toEqual([])
      // Conversely, a block placed down at world y=[0, 1] collides with offCenter.
      const lowBlock = ItemNode.parse({
        ...plateauBlock,
        id: 'item_low_block',
        position: [3, -2.5, 3],
      })
      expect(
        findItemItemCollisions({
          nodes: [site, building, level, offCenter, lowBlock],
          levelId: level.id,
        }),
      ).toHaveLength(1)
    })

    test('named-attachment host check sweeps moving host parts instead of testing rest pose only', () => {
      const level = LevelNode.parse({
        id: 'level_moving_host',
        name: 'G',
        level: 0,
        height: 3,
        children: ['ceiling_moving_host'],
      })
      const ceiling = CeilingNode.parse({
        id: 'ceiling_moving_host',
        parentId: level.id,
        height: 3,
        polygon: [
          [0, 0],
          [6, 0],
          [6, 6],
          [0, 6],
        ],
        children: ['procedural-item_sliding_host'],
      })
      const makeSlidingCeilingHostRecipe = (slideDistance: number) => ({
        ...overlapBlockRecipe,
        version: 2 as const,
        name: 'Sliding Ceiling Rack',
        mounting: { attachTo: 'ceiling' as const, reference: 'mount' },
        parts: [
          {
            id: 'frame',
            label: 'Frame',
            count: 1,
            shapes: [
              {
                id: 'top_bar',
                primitive: 'box' as const,
                slot: 'wood',
                size: [1.0, 0.04, 0.4],
                position: [0, 0.58, 0],
              },
              {
                id: 'deck',
                primitive: 'box' as const,
                slot: 'wood',
                size: [1.0, 0.04, 0.4],
                position: [0, 0.02, 0],
              },
            ],
          },
          {
            id: 'sliding_panel',
            label: 'Sliding Panel',
            count: 1,
            motion: {
              kind: 'slide' as const,
              axis: 'x' as const,
              distance: slideDistance,
              duration: 1,
            },
            shapes: [
              {
                id: 'panel',
                primitive: 'box' as const,
                slot: 'wood',
                size: [0.1, 0.35, 0.3],
                position: [-0.26, 0.25, 0],
              },
            ],
          },
        ],
        surfaces: [
          { id: 'mount', label: 'Mount', position: [0, 0.6, 0], size: [1.0, 0.4] },
          { id: 'deck', label: 'Deck', position: [0, 0.04, 0], size: [0.9, 0.35] },
        ],
      })

      const deckItem = ItemNode.parse({
        id: 'item_on_sliding_deck',
        parentId: 'procedural-item_sliding_host',
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        name: 'Deck Box',
        asset: {
          id: 'deck_box',
          category: 'decor',
          name: 'Box',
          src: '/items/box.glb',
          dimensions: [0.16, 0.25, 0.16],
          thumbnail: '',
        },
      })

      // Panel at rest is x=[-0.31, -0.21], clear of deckItem x=[-0.08, +0.08],
      // but sliding +0.28 m sweeps it to x=[-0.03, +0.07] right through deckItem -> must report overlap.
      const hostColliding = makeProcedural(
        'procedural-item_sliding_host',
        ceiling.id,
        [2, 0, 2],
        [0, 0, 0],
        makeSlidingCeilingHostRecipe(0.28),
        {
          children: [deckItem.id],
          attachments: { [deckItem.id]: 'deck' },
        },
      )
      const collidingNodes: AnyNode[] = [level, ceiling, hostColliding, deckItem]
      const hits = findItemItemCollisions({ nodes: collidingNodes, levelId: level.id, gap: 0 })
      expect(hits).toHaveLength(1)
      expect(hits[0]).toMatchObject({
        aId: hostColliding.id,
        bId: deckItem.id,
        violation: 'overlap',
      })
      const verified = verifyScene(
        Object.fromEntries(collidingNodes.map((n) => [n.id, n])),
        {},
        { activeLevelId: level.id },
      ).result
      expect(verified.issues).toContainEqual(
        expect.objectContaining({
          type: 'item_overlap',
          nodeIds: expect.arrayContaining([hostColliding.id, deckItem.id]),
        }),
      )

      // Control: panel slides -0.28 m away from deckItem -> stays clear with 0 collisions.
      const hostClear = makeProcedural(
        'procedural-item_sliding_host',
        ceiling.id,
        [2, 0, 2],
        [0, 0, 0],
        makeSlidingCeilingHostRecipe(-0.28),
        {
          children: [deckItem.id],
          attachments: { [deckItem.id]: 'deck' },
        },
      )
      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, hostClear, deckItem],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])
    })

    test('findBlockedDoors does not fall back to itemLevelHeightRange when heightsOf returns null, and raw source without manifest never throws', () => {
      const level = LevelNode.parse({ id: 'level_door_anim', name: 'G', level: 0, height: 3 })
      const wall = WallNode.parse({
        id: 'wall_door_anim',
        parentId: level.id,
        start: [0, 0],
        end: [4, 0],
        height: 3,
      })
      const door = DoorNode.parse({
        id: 'door_anim',
        parentId: wall.id,
        position: [2, 0, 0],
        width: 0.9,
        height: 2.1,
      })
      // Animated script item positioned high in Y at the doorway: heightsOf returns null (unproven),
      // so findBlockedDoors must NOT fall back to itemLevelHeightRange and waive the doorway block.
      const animatedLamp = authoredItem('item_anim_door_lamp', level.id, {
        name: 'Animated Door Lamp',
        category: 'lighting',
        size: [0.5, 0.3, 0.5],
      })
      animatedLamp.position = [2, 2.5, 0.4]
      animatedLamp.source!.manifest.animations = [{ name: 'bob', duration: 1 }]
      const blocked = findBlockedDoors({
        nodes: [level, wall, door, animatedLamp],
        levelId: level.id,
      })
      expect(blocked).toHaveLength(1)
      expect(blocked[0]?.itemId).toBe(animatedLamp.id)

      // Raw item with `source` present but `manifest` missing must not throw in plan corners or underlay check.
      const rawSourceItem = {
        ...ItemNode.parse({
          id: 'item_raw_source',
          parentId: level.id,
          position: [1, 0, 1],
          rotation: [0, 0, 0],
          name: 'Rug',
          asset: {
            id: 'rug_raw',
            category: 'rug',
            name: 'Rug',
            src: '/items/rug.glb',
            dimensions: [1.5, 0.02, 1.0],
            thumbnail: '',
          },
        }),
        source: {},
      } as unknown as ItemNode
      expect(() => itemNodePlanCorners(rawSourceItem)).not.toThrow()
      expect(() => isFloorUnderlay(rawSourceItem)).not.toThrow()
      expect(isFloorUnderlay(rawSourceItem)).toBe(true)
    })

    test('inspectProceduralItemPlanFootprint enforces 3-tuple rotation and proceduralItemLevelPose rejects self-tilted procedural items', () => {
      const level = LevelNode.parse({ id: 'level_proc_rot_guard', name: 'G', level: 0 })
      const baseProc = makeProcedural('procedural-item_rot_guard', level.id, [1, 0, 1])

      const nonArrayRot = { ...baseProc, rotation: null } as unknown as ProceduralItemNode
      expect(inspectProceduralItemPlanFootprint(nonArrayRot)).toEqual({
        ok: false,
        reason: 'non_finite_rotation',
      })

      const shortTupleRot = { ...baseProc, rotation: [0, 1] } as unknown as ProceduralItemNode
      expect(inspectProceduralItemPlanFootprint(shortTupleRot)).toEqual({
        ok: false,
        reason: 'non_finite_rotation',
      })

      const tiltedProc = makeProcedural(
        'procedural-item_self_tilted',
        level.id,
        [1, 0, 1],
        [Math.PI / 2, 0, 0],
      )
      const byId = new Map<string, AnyNode>([
        [level.id, level],
        [tiltedProc.id, tiltedProc],
      ])
      expect(proceduralItemLevelPose(tiltedProc, byId)).toBeNull()

      const fiveMicroTilt = makeProcedural(
        'procedural-item_five_micro_tilt',
        level.id,
        [1, 0, 1],
        [5e-6, 0, 0],
      )
      const fiveMicroById = new Map<string, AnyNode>([
        [level.id, level],
        [fiveMicroTilt.id, fiveMicroTilt],
      ])
      expect(proceduralItemLevelPose(fiveMicroTilt, fiveMicroById)).toBeNull()
      expect(
        collectOccupiedFootprints([level, fiveMicroTilt], { levelId: level.id }).map((f) => f.id),
      ).toEqual([fiveMicroTilt.id])

      // Roof-mounted and block-mounted items are excluded from floorOnly footprints.
      const roofMounted = ItemNode.parse({
        id: 'item_roof_mounted',
        parentId: level.id,
        position: [2, 0, 2],
        rotation: [0, 0, 0],
        roofSegmentId: 'roof-segment_1',
        name: 'Roof Mounted',
        asset: {
          id: 'roof_unit',
          category: 'equipment',
          name: 'Unit',
          src: '/items/u.glb',
          dimensions: [1, 1, 1],
          thumbnail: '',
        },
      })
      expect(
        collectOccupiedFootprints([level, roofMounted], { levelId: level.id, floorOnly: true }),
      ).toEqual([])

      // Malformed intermediate non-floor hosts (e.g. wall-attached or roof-mounted item parented to
      // a floor table) and cyclic runtime metadata cannot fabricate vertical separation waivers.
      const floorTable = ItemNode.parse(
        item('item_floor_table_host', [2, 0, 2], [1, 0.8, 1], 'Table', 0, level.id),
      )
      const malformedWallMountIntermediate = ItemNode.parse({
        ...item('item_wall_intermediate', [0, 0.8, 0], [0.4, 0.4, 0.4], 'Sconce', 0, floorTable.id),
        asset: {
          id: 'wall_sconce',
          category: 'lighting',
          name: 'Sconce',
          src: '/items/s.glb',
          dimensions: [0.4, 0.4, 0.4],
          thumbnail: '',
          attachTo: 'wall',
        },
      })
      const hostedCatalogVase = ItemNode.parse(
        item(
          'item_vase_on_malformed_host',
          [0, 0.4, 0],
          [0.2, 0.3, 0.2],
          'Vase',
          0,
          malformedWallMountIntermediate.id,
        ),
      )
      const hostedProceduralBox = makeProcedural(
        'procedural-item_on_malformed_host',
        malformedWallMountIntermediate.id,
        [0, 0.4, 0],
        [0, 0, 0],
      )
      const malformedNodesList: AnyNode[] = [
        level,
        { ...floorTable, children: [malformedWallMountIntermediate.id] },
        {
          ...malformedWallMountIntermediate,
          children: [hostedCatalogVase.id, hostedProceduralBox.id],
        },
        hostedCatalogVase,
        hostedProceduralBox,
      ]
      const malformedRecord = Object.fromEntries(malformedNodesList.map((n) => [n.id, n]))
      const malformedById = new Map(malformedNodesList.map((n) => [n.id, n]))
      expect(itemHeightsInLevel(hostedCatalogVase, malformedRecord, malformedById)).toBeUndefined()
      const malformedHits = findItemItemCollisions({
        nodes: malformedNodesList,
        levelId: level.id,
        gap: 0,
      })
      expect(
        malformedHits.some(
          (hit) =>
            (hit.aId === floorTable.id && hit.bId === hostedCatalogVase.id) ||
            (hit.bId === floorTable.id && hit.aId === hostedCatalogVase.id),
        ),
      ).toBe(true)
      expect(
        malformedHits.some(
          (hit) =>
            (hit.aId === floorTable.id && hit.bId === hostedProceduralBox.id) ||
            (hit.bId === floorTable.id && hit.aId === hostedProceduralBox.id),
        ),
      ).toBe(true)

      const cyclicMeta: Record<string, unknown> = {}
      cyclicMeta.self = cyclicMeta
      const cyclicLevel = { ...level, metadata: cyclicMeta } as unknown as AnyNode
      expect(() =>
        findItemItemCollisions({ nodes: [cyclicLevel, floorTable], levelId: level.id, gap: 0 }),
      ).not.toThrow()

      // Shared non-cyclic DAG tuple references on host nodes remain valid finite context.
      const sharedZero: [number, number, number] = [0, 0, 0]
      const dagTable = {
        ...floorTable,
        position: sharedZero,
        rotation: sharedZero,
      }
      const dagTopVase = ItemNode.parse(
        item('item_vase_on_dag_table', [0, 0.8, 0], [0.2, 0.3, 0.2], 'Vase', 0, dagTable.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, { ...dagTable, children: [dagTopVase.id] }, dagTopVase],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])
    })

    test('level-parented attachTo items preserve vertical separation and wall-panelling real strips', () => {
      const level = LevelNode.parse({ id: 'level_mounted_heights', name: 'G', level: 0, height: 3 })
      const wall = WallNode.parse({
        id: 'wall_mounted_heights',
        parentId: level.id,
        start: [0, 0],
        end: [5, 0],
        height: 3,
        thickness: 0.15,
      })
      const door = DoorNode.parse({
        id: 'door_mounted_heights',
        parentId: wall.id,
        wallId: wall.id,
        position: [2.5, 1.05, 0],
        width: 0.9,
        height: 2.1,
      })
      wall.children = [door.id]

      const floorTable = ItemNode.parse(
        item('item_table_under_mounted', [2.5, 0, 1.2], [1.2, 0.75, 0.8], 'Table', 0, level.id),
      )

      // Level-parented catalog chandelier with attachTo: 'ceiling' at y = 2.25 m overlaps both the door keep-out
      // (z <= 0.65) and the 0.75 m table (z >= 0.80) in plan, yet clears both vertically.
      const levelCatalogPendant = ItemNode.parse({
        ...item('item_level_pendant', [2.5, 2.25, 0.7], [0.8, 0.4, 0.8], 'Chandelier', 0, level.id),
        asset: {
          id: 'chandelier_01',
          category: 'lighting',
          name: 'Chandelier',
          src: '/items/chandelier.glb',
          dimensions: [0.8, 0.4, 0.8],
          thumbnail: '',
          attachTo: 'ceiling',
        },
      })
      // Lowered to y = 0.50 m, the same chandelier genuinely collides with the table and blocks the door.
      const lowCatalogPendant = {
        ...levelCatalogPendant,
        id: 'item_level_pendant_low' as const,
        position: [2.5, 0.5, 0.7] as [number, number, number],
      }

      // Level-parented room-wide wall panelling with attachTo: 'wall': thin strip along z = [-2.05, -1.99]
      // while bounds span [-2.5..2.5, 0..2.4, -2.05..2.05], enclosing the table and doorway in plan.
      const panelling = authoredItem('item_room_panelling', level.id, {
        name: 'Boiserie',
        category: 'panelling',
        size: [5, 2.4, 4.1],
      })
      panelling.position = [2.5, 0, 1.5]
      panelling.asset.attachTo = 'wall'
      panelling.source!.manifest.bounds = {
        min: [-2.5, 0, -2.05],
        max: [2.5, 2.4, 2.05],
      }
      panelling.source!.manifest.surfaces = [
        {
          y: 2.4,
          polygon: [
            [-2.5, 1.99],
            [2.5, 1.99],
            [2.5, 2.05],
            [-2.5, 2.05],
          ],
        },
      ]
      panelling.source!.manifest.undersides = []

      const cleanNodes: AnyNode[] = [level, wall, door, floorTable, levelCatalogPendant, panelling]
      const cleanRecord = Object.fromEntries(cleanNodes.map((n) => [n.id, n]))
      const cleanById = new Map(cleanNodes.map((n) => [n.id, n]))

      expect(itemHeightsInLevel(levelCatalogPendant, cleanRecord, cleanById)).toEqual({
        levelId: level.id,
        min: 2.25,
        max: 2.65,
      })
      expect(itemSolidsInLevel(panelling, cleanRecord)).not.toBeNull()
      expect(findItemItemCollisions({ nodes: cleanNodes, levelId: level.id })).toEqual([])
      expect(findBlockedDoors({ nodes: cleanNodes, levelId: level.id })).toEqual([])

      expect(
        findItemItemCollisions({
          nodes: [level, floorTable, lowCatalogPendant],
          levelId: level.id,
        }),
      ).toHaveLength(1)
      expect(
        findBlockedDoors({
          nodes: [level, wall, door, lowCatalogPendant],
          levelId: level.id,
        }),
      ).toHaveLength(1)

      // A static pot hosted by a level-parented attachTo shelf keeps the shelf's level height:
      // shelf at y = 1.50 m (0.04 m thick), pot at local y = 0.04 m, table top at 0.75 m below.
      const shelf = ItemNode.parse(
        item('item_level_shelf', [2.5, 1.5, 1.2], [1.0, 0.04, 0.3], 'Shelf', 0, level.id),
      )
      shelf.asset.attachTo = 'wall-side'
      const shelfPot = ItemNode.parse(
        item('item_shelf_pot', [0, 0.04, 0], [0.2, 0.3, 0.2], 'Pot', 0, shelf.id),
      )
      shelf.children = [shelfPot.id]
      const shelfNodes: AnyNode[] = [level, floorTable, shelf, shelfPot]
      const shelfRecord = Object.fromEntries(shelfNodes.map((n) => [n.id, n]))
      const shelfById = new Map(shelfNodes.map((n) => [n.id, n]))
      expect(itemHeightsInLevel(shelfPot, shelfRecord, shelfById)).toEqual({
        levelId: level.id,
        min: 1.54,
        max: 1.84,
      })
      expect(findItemItemCollisions({ nodes: shelfNodes, levelId: level.id, gap: 0 })).toEqual([])
    })

    test('a tilted floor hinge whose swept box dips below the floor still loads and collides', () => {
      const level = LevelNode.parse({ id: 'level_tilted_hinge', name: 'G', level: 0, height: 3 })
      // A 1.00 x 0.02 x 0.10 m bar centred at y = 0.40, rotated +pi/4 about Z, hinging -pi/4
      // to horizontal. Its lowest real corner stays 39 mm above the floor, while the swept
      // axis-aligned box of the rotated bar reaches about 110 mm below it.
      const foldingArm = (angle: number) => ({
        ...overlapBlockRecipe,
        version: 1 as const,
        name: 'Folding Arm',
        parts: [
          {
            id: 'arm',
            label: 'Arm',
            count: 1,
            motion: { kind: 'hinge' as const, pivot: [0, 0.4, 0], axis: 'z' as const, angle },
            shapes: [
              {
                id: 'bar',
                primitive: 'box' as const,
                slot: 'wood',
                size: [1.0, 0.02, 0.1],
                position: [0, 0.4, 0],
                rotation: [0, 0, Math.PI / 4],
              },
            ],
          },
        ],
      })

      const recipe = foldingArm(-Math.PI / 4)
      expect(() => evaluateRecipe(recipe as never, {})).not.toThrow()
      const arm = makeProcedural(
        'procedural-item_folding_arm',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        recipe,
      )
      const chair = ItemNode.parse(
        item('item_chair_by_arm', [0.35, 0, 0], [0.3, 0.5, 0.3], 'Chair', 0, level.id),
      )
      expect(
        findItemItemCollisions({ nodes: [level, arm, chair], levelId: level.id, gap: 0 }),
      ).toContainEqual(
        expect.objectContaining({ aId: arm.id, bId: chair.id, violation: 'overlap' }),
      )

      // Hinging +pi/4 instead swings the bar vertical, its low end 0.10 m into the floor.
      expect(() => evaluateRecipe(foldingArm(Math.PI / 4) as never, {})).toThrow(
        'Motion envelope for arm extends below the floor',
      )
    })

    test('floor procedural items sweep moving parts into neighbors without inflating unmoving body regions', () => {
      const level = LevelNode.parse({ id: 'level_floor_motion', name: 'G', level: 0, height: 3 })

      // Wide floor sideboard: static body spans x = [-1.0, +1.0], y = [0, 0.75], z = [-0.25, +0.25];
      // left drawer (x = [-0.9, -0.4], y = [0.55, 0.72]) slides +0.45 m forward in +Z to z = +0.70;
      // left flip-up lid (x = [-0.9, -0.4], y = [0.75, 0.78]) slides +0.42 m upward in +Y to y = 1.20.
      const sideboardRecipe = {
        ...overlapBlockRecipe,
        version: 1 as const,
        name: 'Animated Sideboard',
        parts: [
          {
            id: 'carcass',
            label: 'Carcass',
            count: 1,
            shapes: [
              {
                id: 'cabinet_body',
                primitive: 'box' as const,
                slot: 'wood',
                size: [2.0, 0.75, 0.5],
                position: [0, 0.375, 0],
              },
            ],
          },
          {
            id: 'left_drawer',
            label: 'Left Drawer',
            count: 1,
            motion: {
              kind: 'slide' as const,
              axis: 'z' as const,
              distance: 0.45,
              duration: 1,
            },
            shapes: [
              {
                id: 'drawer_box',
                primitive: 'box' as const,
                slot: 'wood',
                size: [0.5, 0.17, 0.45],
                position: [-0.65, 0.635, 0.025],
              },
            ],
          },
          {
            id: 'left_lid',
            label: 'Left Flip Lid',
            count: 1,
            motion: {
              kind: 'slide' as const,
              axis: 'y' as const,
              distance: 0.42,
              duration: 1,
            },
            shapes: [
              {
                id: 'lid_panel',
                primitive: 'box' as const,
                slot: 'wood',
                size: [0.5, 0.03, 0.4],
                position: [-0.65, 0.765, 0],
              },
            ],
          },
        ],
      }
      const sideboard = makeProcedural(
        'procedural-item_sideboard_motion',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        sideboardRecipe,
      )

      // 1. Occupied footprint includes the forward +0.45 m drawer slide (maxZ = 0.25 + 0.45 = 0.70).
      const [occ] = collectOccupiedFootprints([level, sideboard], { levelId: level.id })
      expect(occ?.aabb.maxZ).toBeCloseTo(0.7, 5)

      // 2. Tall chair directly in front of the left drawer (x = [-0.85, -0.45], z = [0.45, 0.85], y = [0, 0.85])
      //    is outside the rest footprint (z <= 0.25) yet hit by the sliding drawer (z <= 0.70).
      const chairInDrawerPath = ItemNode.parse(
        item('item_chair_drawer_hit', [-0.65, 0, 0.65], [0.4, 0.85, 0.4], 'Chair', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, sideboard, chairInDrawerPath],
          levelId: level.id,
          gap: 0.08,
        }),
      ).toContainEqual(
        expect.objectContaining({
          aId: sideboard.id,
          bId: chairInDrawerPath.id,
          violation: 'overlap',
        }),
      )

      // 3. Same chair in front of the UNMOVING right side (x = [+0.45, +0.85], z = [0.45, 0.85], 0.20 m clear of rest z = 0.25)
      //    must NOT be falsely flagged.
      const chairOnStaticRight = ItemNode.parse(
        item('item_chair_static_right', [0.65, 0, 0.65], [0.4, 0.85, 0.4], 'Chair', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, sideboard, chairOnStaticRight],
          levelId: level.id,
          gap: 0.08,
        }),
      ).toEqual([])

      // 4. Low footstool (y = [0, 0.40]) under the left drawer path (drawer bottom y = 0.55) clears vertically!
      const lowStoolUnderDrawer = ItemNode.parse(
        item('item_stool_under_drawer', [-0.65, 0, 0.65], [0.4, 0.4, 0.4], 'Stool', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, sideboard, lowStoolUnderDrawer],
          levelId: level.id,
          gap: 0.08,
        }),
      ).toEqual([])

      // 5. Overhead pendant hanging at y = [0.95, 1.35] over the UNMOVING right side (x = +0.65, carcass top y = 0.75)
      //    must NOT be flagged by the left lid's y = 1.20 swept height; whereas over the left lid (x = -0.65) it collides.
      const ceiling = CeilingNode.parse({
        id: 'ceiling_sideboard_motion',
        parentId: level.id,
        height: 3,
        polygon: [
          [-3, -3],
          [3, -3],
          [3, 3],
          [-3, 3],
        ],
      })
      const makeOverPendant = (id: string, x: number) => {
        const p = authoredItem(id, ceiling.id, {
          name: 'Pendant',
          category: 'lighting',
          size: [0.3, 2.04, 0.3],
        })
        p.position = [x, 0, 0]
        p.asset.attachTo = 'ceiling'
        // ceiling underside = 2.99 -> bottom = 2.99 - 2.04 = 0.95 m (above 0.75 m carcass, inside 1.20 m left lid)
        p.source!.manifest.bounds = {
          min: [-0.15, -2.04, -0.15],
          max: [0.15, 0, 0.15],
        }
        return p
      }
      const pendantRight = makeOverPendant('item_pendant_right_clear', 0.65)
      const pendantLeft = makeOverPendant('item_pendant_left_hit', -0.65)

      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, sideboard, pendantRight],
          levelId: level.id,
          gap: 0.08,
        }),
      ).toEqual([])
      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, sideboard, pendantLeft],
          levelId: level.id,
          gap: 0.08,
        }),
      ).toContainEqual(
        expect.objectContaining({
          aId: sideboard.id,
          bId: pendantLeft.id,
          violation: 'overlap',
        }),
      )

      // When moving parts are omitted/gated out (no emitted shape carries motionGroup despite jointGroups),
      // vertical separation stays intact and the left pendant at 0.95 m clears the 0.75 m carcass.
      const staticOnlySideboard: ProceduralItemNode = {
        ...sideboard,
        id: 'procedural-item_sideboard_zero_drawers',
        recipe: {
          ...sideboard.recipe,
          version: 2 as const,
          jointGroups: [
            {
              id: 'unused_lid_joint',
              kind: 'slide' as const,
              axis: 'y' as const,
              distance: 0.5,
            },
          ],
          parts: sideboard.recipe.parts.filter((part) => !('motion' in part && part.motion)),
        },
      }
      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, staticOnlySideboard, pendantLeft],
          levelId: level.id,
          gap: 0.08,
        }),
      ).toEqual([])

      // Named-attachment pair with unproven procedural motion: at [2e16, 0, 2e16], the 20 m
      // static base stays distinct in float64 (so collectOccupiedFootprints includes the child),
      // while the 0.2 m sliding widget underflows below 1 ULP (collapsing convexHull2D to 1 point
      // -> proceduralPieces === null -> hasUnprovenProceduralMotion === true). Disjoint pairs must
      // NOT invent an overlap, while overlapping pairs still report measured boxReading.
      const movingChildRecipe = {
        ...overlapBlockRecipe,
        version: 1 as const,
        name: 'Sliding Widget',
        parts: [
          {
            id: 'base',
            label: 'Base',
            count: 1,
            shapes: [
              {
                id: 'base_box',
                primitive: 'box' as const,
                slot: 'wood',
                size: [20, 0.2, 20],
                position: [0, 0.1, 0],
              },
            ],
          },
          {
            id: 'widget',
            label: 'Widget',
            count: 1,
            motion: {
              kind: 'slide' as const,
              axis: 'x' as const,
              distance: 0.1,
              duration: 1,
            },
            shapes: [
              {
                id: 'body',
                primitive: 'box' as const,
                slot: 'wood',
                size: [0.2, 0.2, 0.2],
                position: [0, 0.3, 0],
              },
            ],
          },
        ],
      }
      const simpleHost = makeProcedural(
        'procedural-item_simple_host',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Simple Table',
          parts: [
            {
              id: 'top',
              label: 'Top',
              count: 1,
              shapes: [
                {
                  id: 'top_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  size: [20, 0.75, 20],
                  position: [0, 0.375, 0],
                },
              ],
            },
          ],
          surfaces: [{ id: 'top_surface', label: 'Top', position: [0, 0.75, 0], size: [20, 20] }],
        },
        {
          children: ['procedural-item_unproven_far'],
          attachments: { 'procedural-item_unproven_far': 'top_surface' },
        },
      )
      const unprovenDisjointChild = makeProcedural(
        'procedural-item_unproven_far',
        simpleHost.id,
        [2e16, 0, 2e16],
        [0, 0, 0],
        movingChildRecipe,
      )
      expect(
        findItemItemCollisions({
          nodes: [level, simpleHost, unprovenDisjointChild],
          levelId: level.id,
          gap: 0.08,
        }),
      ).toEqual([])

      const colocatedHost: ProceduralItemNode = {
        ...simpleHost,
        position: [2e16, 0, 2e16],
      }
      const colocatedChild: ProceduralItemNode = {
        ...unprovenDisjointChild,
        position: [0, 0.75, 0],
      }
      const colocatedHits = findItemItemCollisions({
        nodes: [level, colocatedHost, colocatedChild],
        levelId: level.id,
        gap: 0.08,
      })
      expect(colocatedHits).toHaveLength(1)
      expect(colocatedHits[0]?.violation).toBe('overlap')
      expect('overlapM' in (colocatedHits[0]?.reading ?? {})).toBe(true)

      // Malformed runtime `mounting: { attachTo: 'floor' }` (invalid per RecipeSchema, which only
      // allows 'wall-side' | 'ceiling') is rejected consistently by footprint inspection and plan
      // collection rather than emitting a plan footprint without slab lift / vertical heights.
      const malformedFloorMount: ProceduralItemNode = {
        ...simpleHost,
        id: 'procedural-item_malformed_floor_mount',
        children: [],
        attachments: undefined,
        recipe: {
          ...simpleHost.recipe,
          surfaces: [
            {
              id: 'back_ref',
              label: 'Back',
              position: [0, 0.3, -0.25],
              rotation: [-Math.PI / 2, 0, 0],
              size: [0.5, 0.5],
            },
          ],
          mounting: { attachTo: 'floor' as never, reference: 'back_ref' },
        },
      }
      expect(inspectProceduralItemPlanFootprint(malformedFloorMount).ok).toBe(false)
      expect(
        collectOccupiedFootprints([level, malformedFloorMount], { levelId: level.id }),
      ).toEqual([])

      // v1 flat `part.motion` spin/hinge designs report exact analytic swept bounds across
      // evaluateRecipe().reach, inspectProceduralItemPlanFootprint, collectOccupiedFootprints,
      // and findItemItemCollisions (no 16-gon chord under-approximation).
      const spinningStand = makeProcedural(
        'procedural-item_spin_parity',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Spinning Stand',
          parts: [
            {
              id: 'base',
              label: 'Base',
              count: 1,
              shapes: [
                {
                  id: 'base_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.25, 0],
                  size: [0.3, 0.5, 0.3],
                },
              ],
            },
            {
              id: 'arm',
              label: 'Arm',
              count: 1,
              motion: {
                kind: 'spin' as const,
                axis: 'y' as const,
                pivot: [0, 0.5, 0],
                radiansPerSecond: 1,
              },
              shapes: [
                {
                  id: 'arm_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0.5, 0.5, 0],
                  size: [1.0, 0.1, 0.04],
                },
              ],
            },
          ],
        },
      )
      // Tip reaches radius hypot(1.0, 0.02) = ~1.0002 m at off-octant angles; a 16-gon chord at
      // pi/16 under-approximates cos(pi/16) * 1.0 ≈ 0.9808 m.
      const expectedRadius = Math.hypot(1.0, 0.02)
      const inspectedSpin = inspectProceduralItemPlanFootprint(spinningStand)
      expect(inspectedSpin.ok).toBe(true)
      if (inspectedSpin.ok) {
        expect(inspectedSpin.aabb.maxX).toBeCloseTo(expectedRadius, 5)
      }
      const [occSpin] = collectOccupiedFootprints([level, spinningStand], { levelId: level.id })
      expect(occSpin?.aabb.maxX).toBeCloseTo(expectedRadius, 5)

      // Wall-bound procedural items (e.g. a procedural wardrobe) in the middle of a room are
      // flagged by layoutIssuesFromScene (`item_mid_room`) just like catalog wall-bound items.
      const roomCorners: [number, number][] = [
        [0, 0],
        [5, 0],
        [5, 4],
        [0, 4],
      ]
      const roomWalls = roomCorners.map((start, idx) =>
        WallNode.parse({
          id: `wall_proc_mid_${idx}`,
          parentId: level.id,
          start,
          end: roomCorners[(idx + 1) % roomCorners.length]!,
          thickness: 0.1,
        }),
      )
      const roomZone = ZoneNode.parse({
        id: 'zone_proc_mid',
        parentId: level.id,
        name: 'Bedroom',
        polygon: roomCorners,
        spaceRole: 'room',
      })
      const midWardrobe = makeProcedural(
        'procedural-item_mid_wardrobe',
        level.id,
        [2.5, 0, 2.0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Oak Wardrobe',
          parts: [
            {
              id: 'carcass',
              label: 'Carcass',
              count: 1,
              shapes: [
                {
                  id: 'wardrobe_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 1.0, 0],
                  size: [1.0, 2.0, 0.6],
                },
              ],
            },
          ],
        },
      )
      const midIssues = layoutIssuesFromScene([level, ...roomWalls, roomZone, midWardrobe]).filter(
        (issue) => issue.type === 'item_mid_room',
      )
      expect(midIssues).toHaveLength(1)
      expect(midIssues[0]?.nodeIds).toEqual([midWardrobe.id])
      expect(midIssues[0]?.message).toContain('a wardrobe belongs against a wall')

      // Adding a drawer that slides 0.70 m toward the wall keeps the resting item_mid_room
      // placement advice while preserving the swept collision footprint.
      const drawerWardrobe = makeProcedural(
        'procedural-item_drawer_wardrobe',
        level.id,
        [2.5, 0, 1.15],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Drawer Wardrobe',
          parts: [
            {
              id: 'carcass',
              label: 'Carcass',
              count: 1,
              shapes: [
                {
                  id: 'wardrobe_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 1.0, 0],
                  size: [1.0, 2.0, 0.6],
                },
              ],
            },
            {
              id: 'drawer',
              label: 'Drawer',
              count: 1,
              motion: { kind: 'slide' as const, axis: 'z' as const, distance: -0.7 },
              shapes: [
                {
                  id: 'drawer_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.5, 0],
                  size: [0.9, 0.25, 0.5],
                },
              ],
            },
          ],
        },
      )
      const [drawerOcc] = collectOccupiedFootprints([level, drawerWardrobe], { levelId: level.id })
      expect(drawerOcc?.aabb.minZ).toBeCloseTo(0.2, 5)
      const drawerMidIssues = layoutIssuesFromScene([
        level,
        ...roomWalls,
        roomZone,
        drawerWardrobe,
      ]).filter((issue) => issue.type === 'item_mid_room')
      expect(drawerMidIssues).toHaveLength(1)
      expect(drawerMidIssues[0]?.nodeIds).toEqual([drawerWardrobe.id])

      // Flat ceiling spin widens evaluateRecipe().reach with exact analytic sweptHingeBounds
      // rather than the 16-step chordal inset.
      const ceilingFanEvaluated = evaluateRecipe(
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Ceiling Fan',
          mounting: { attachTo: 'ceiling' as const, reference: 'canopy_top' },
          surfaces: [
            {
              id: 'canopy_top',
              position: [0, 0.32, 0],
              normal: [0, 1, 0],
              size: [0.3, 0.3],
            },
          ],
          parts: [
            {
              id: 'canopy',
              label: 'Canopy',
              count: 1,
              shapes: [
                {
                  id: 'canopy_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.3, 0],
                  size: [0.3, 0.04, 0.3],
                },
              ],
            },
            {
              id: 'rotor',
              label: 'Rotor',
              count: 1,
              motion: {
                kind: 'spin' as const,
                pivot: [0, 0.02, 0],
                axis: 'y' as const,
                radiansPerSecond: 2,
              },
              shapes: [
                {
                  id: 'blade',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.02, 0],
                  size: [3.6, 0.02, 0.24],
                  rotation: [0, Math.PI / 16, 0],
                },
              ],
            },
          ],
        } as never,
        {},
      )
      expect(ceilingFanEvaluated.reach?.max[0]).toBeGreaterThan(1.803)

      // Prototype-key wall parentId ('toString') on a caller-supplied plain `{}` record never
      // walks Object.prototype / Function.prototype inside itemHeightsInLevel -> electFloorPlacedLift.
      const protoWall = WallNode.parse({
        id: 'wall_proto_parent',
        parentId: 'toString' as never,
        start: [0, 0],
        end: [2, 0],
      })
      const floorChair = ItemNode.parse(
        item('item_proto_check', [1, 0, 1], [0.5, 0.8, 0.5], 'Chair', 0, level.id),
      )
      const plainRecord: Record<string, AnyNode> = {
        [level.id]: level,
        [protoWall.id]: protoWall,
        [floorChair.id]: floorChair,
      }
      expect(
        itemHeightsInLevel(floorChair, plainRecord, new Map(Object.entries(plainRecord)), true),
      ).toEqual({ levelId: level.id, min: 0, max: 0.8 })

      // A self-tilted item on a planar host keeps its authored yaw in itemLevelPose (used by
      // usage-field's tiltedPrism), while itemPlanAabbInLevel projects 3D bounds on both planar
      // and tilted hosts.
      const rotatedTable = ItemNode.parse(
        item('item_yaw_host', [1, 0, 2], [1.2, 0.75, 0.8], 'Table', Math.PI / 6, level.id),
      )
      const rolledChild = ItemNode.parse(
        item('item_rolled_child', [0.2, 0.75, 0], [0.6, 0.3, 0.2], 'Prop', 0, rotatedTable.id),
      )
      rolledChild.rotation = [0.3, Math.PI / 3, Math.PI / 2]
      rotatedTable.children = [rolledChild.id]
      const byIdPlanarHost = new Map<string, AnyNode>([
        [level.id, level],
        [rotatedTable.id, rotatedTable],
        [rolledChild.id, rolledChild],
      ])
      const rolledPose = itemLevelPose(rolledChild, byIdPlanarHost)
      expect(rolledPose?.yawDeg).toBeCloseTo(Math.PI / 2, 6)
      expect(itemPlanAabbInLevel(rolledChild, byIdPlanarHost)).not.toBeNull()

      const tiltedHost = {
        ...rotatedTable,
        rotation: [0.25, Math.PI / 6, 0] as [number, number, number],
      }
      const byIdTiltedHost = new Map<string, AnyNode>([
        [level.id, level],
        [tiltedHost.id, tiltedHost],
        [rolledChild.id, rolledChild],
      ])
      expect(itemLevelPose(rolledChild, byIdTiltedHost)).toBeNull()
      expect(itemPlanAabbInLevel(rolledChild, byIdTiltedHost)).not.toBeNull()
    })

    test('findBlockedDoors checks procedural items with ceiling height waivers, and sunken attachments or malformed tuples fail closed', () => {
      const level = LevelNode.parse({ id: 'level_door_proc', name: 'G', level: 0, height: 3 })
      const ceiling = CeilingNode.parse({
        id: 'ceiling_door_proc',
        parentId: level.id,
        polygon: [
          [0, 0],
          [5, 0],
          [5, 4],
          [0, 4],
        ],
        height: 2.8,
      })
      const wall = WallNode.parse({
        id: 'wall_door_proc',
        parentId: level.id,
        start: [0, 0],
        end: [5, 0],
        height: 2.8,
        thickness: 0.15,
      })
      const door = DoorNode.parse({
        id: 'door_proc_check',
        parentId: wall.id,
        wallId: wall.id,
        position: [2.5, 1.05, 0],
        width: 0.9,
        height: 2.1,
      })
      wall.children = [door.id]

      // 1. Floor procedural cabinet standing in the doorway keep-out emits door_blocked.
      const doorCabinet = makeProcedural('procedural-item_door_cabinet', level.id, [2.5, 0, 0.5])
      const blockedByFloor = findBlockedDoors({
        nodes: [level, wall, door, doorCabinet],
        levelId: level.id,
      })
      expect(blockedByFloor).toHaveLength(1)
      expect(blockedByFloor[0]?.itemId).toBe(doorCabinet.id)

      // 2. Ceiling-mounted procedural pendant above the door leaf (2.39..2.79 m > 2.05 m) is waived,
      //    while a tall pendant dipping to 1.79 m blocks the door.
      const pendantRecipe = (dropHeight: number) => ({
        ...overlapBlockRecipe,
        version: 1 as const,
        name: 'Entryway Pendant',
        mounting: { attachTo: 'ceiling' as const, reference: 'canopy_ref' },
        surfaces: [
          {
            id: 'canopy_ref',
            label: 'Canopy',
            position: [0, dropHeight, 0],
            size: [0.3, 0.3],
          },
        ],
        parts: [
          {
            id: 'shade',
            label: 'Shade',
            count: 1,
            shapes: [
              {
                id: 'shade_box',
                primitive: 'box' as const,
                slot: 'wood',
                position: [0, dropHeight / 2, 0],
                size: [0.5, dropHeight, 0.5],
              },
            ],
          },
        ],
      })
      const highPendant = makeProcedural(
        'procedural-item_high_pendant',
        ceiling.id,
        [2.5, 0, 0.5],
        [0, 0, 0],
        pendantRecipe(0.4),
      )
      const lowPendant = makeProcedural(
        'procedural-item_low_pendant',
        ceiling.id,
        [2.5, 0, 0.5],
        [0, 0, 0],
        pendantRecipe(1.0),
      )
      expect(
        findBlockedDoors({
          nodes: [level, ceiling, wall, door, highPendant],
          levelId: level.id,
        }),
      ).toEqual([])
      expect(
        findBlockedDoors({
          nodes: [level, ceiling, wall, door, lowPendant],
          levelId: level.id,
        }),
      ).toHaveLength(1)

      // 3. Attached child sinking > STACK_TOLERANCE below its named attachment surface cannot
      //    exploit the fallback STACK_TOLERANCE stacking waiver against a lower carcass piece.
      const bookcaseWithDoor = makeProcedural(
        'procedural-item_sunken_host',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Split Carcass Hutch',
          surfaces: [
            {
              id: 'upper_shelf',
              label: 'Upper Shelf',
              position: [0, 1.5, 0],
              size: [1.0, 0.4],
            },
          ],
          parts: [
            {
              id: 'lower_carcass',
              label: 'Lower Carcass',
              count: 1,
              shapes: [
                {
                  id: 'base_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.74, 0],
                  size: [1.0, 1.48, 0.4],
                },
              ],
            },
            {
              id: 'upper_board',
              label: 'Upper Board',
              count: 1,
              shapes: [
                {
                  id: 'board_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 1.49, 0],
                  size: [1.0, 0.02, 0.4],
                },
              ],
            },
            {
              id: 'drawer_front',
              label: 'Drawer Front',
              count: 1,
              motion: { kind: 'slide' as const, axis: 'z' as const, distance: 0.25 },
              shapes: [
                {
                  id: 'front_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.3, 0.2],
                  size: [0.9, 0.2, 0.02],
                },
              ],
            },
          ],
        },
      )
      const sunkenChild = ItemNode.parse(
        item(
          'item_sunken_attached',
          [0, -0.03, 0],
          [0.2, 0.2, 0.2],
          'Vase',
          0,
          bookcaseWithDoor.id,
        ),
      )
      const hostWithAttachment = {
        ...bookcaseWithDoor,
        children: [sunkenChild.id],
        attachments: { [sunkenChild.id]: 'upper_shelf' },
      }
      expect(
        findItemItemCollisions({
          nodes: [level, hostWithAttachment, sunkenChild],
          levelId: level.id,
          gap: 0,
        }),
      ).toHaveLength(1)

      // 4. Direct proceduralNodePlanCorners projects non-planar rotations conservatively in 3D,
      //    isFloorUnderlay rejects truncated tuples, evaluateRecipe rejects NaN literals, and cyclic raw joints terminate.
      const tiltedProc = makeProcedural(
        'procedural-item_direct_tilt',
        level.id,
        [0, 0, 0],
        [0.2, 0, 0],
      )
      expect(proceduralNodePlanCorners(tiltedProc)).toHaveLength(8)

      const malformedRug = {
        ...makeProcedural('procedural-item_bad_rug', level.id, [0, 0, 0], [0, 0, 0], {
          ...overlapBlockRecipe,
          classification: { category: 'rug', functionTags: ['rug'], tags: ['rug'] },
        }),
        position: [] as unknown as [number, number, number],
        rotation: [] as unknown as [number, number, number],
      }
      expect(isFloorUnderlay(malformedRug)).toBe(false)

      expect(() =>
        evaluateRecipe(
          {
            ...overlapBlockRecipe,
            surfaces: [
              {
                id: 'nan_surf',
                label: 'NaN',
                position: [0, 0.9, 0],
                rotation: [Number.NaN, 0, 0],
                normal: [0, 1, 0],
                size: [1, 1],
              },
            ],
          } as never,
          {},
        ),
      ).toThrow('Invalid expression result')

      expect(
        partMoves(
          {
            ...overlapBlockRecipe,
            parts: [
              { id: 'a', label: 'A', parent: 'b', shapes: [] },
              { id: 'b', label: 'B', parent: 'a', shapes: [] },
            ],
          } as never,
          'a',
        ),
      ).toBe(true)
      expect(
        jointReach(
          [
            {
              id: 'm1',
              partId: 'a',
              parent: 'm2',
              kind: 'slide',
              axis: 'x',
              pivot: [0, 0, 0],
              amount: 1,
              delay: 0,
              duration: 0.5,
              easing: 'linear',
            },
            {
              id: 'm2',
              partId: 'b',
              parent: 'm1',
              kind: 'slide',
              axis: 'x',
              pivot: [0, 0, 0],
              amount: 1,
              delay: 0,
              duration: 0.5,
              easing: 'linear',
            },
          ],
          [],
          () => ({ min: [0, 0, 0], max: [1, 1, 1] }),
        ),
      ).toEqual([])
    })

    test('non-right-angle yaw does not inflate swept fan or turntable footprints by sqrt(2)', () => {
      const level = LevelNode.parse({ id: 'level_yaw_spin', name: 'G', level: 0 })
      const ceiling = CeilingNode.parse({
        id: 'ceiling_yaw_spin',
        parentId: level.id,
        polygon: [
          [-5, -5],
          [5, -5],
          [5, 5],
          [-5, 5],
        ],
      })
      const yawedSpinStand = makeProcedural(
        'procedural-item_yaw45_spin',
        level.id,
        [0, 0, 0],
        [0, Math.PI / 4, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Yawed Spinning Stand',
          parts: [
            {
              id: 'base',
              label: 'Base',
              count: 1,
              shapes: [
                {
                  id: 'base_cyl',
                  primitive: 'cylinder' as const,
                  slot: 'wood',
                  position: [0, 0.25, 0],
                  size: [0.6, 0.5, 0.6],
                },
              ],
            },
            {
              id: 'arm',
              label: 'Arm',
              count: 1,
              motion: {
                kind: 'spin' as const,
                axis: 'y' as const,
                pivot: [0, 0.5, 0],
                radiansPerSecond: 2,
              },
              shapes: [
                {
                  id: 'arm_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0.5, 0.5, 0],
                  size: [1.0, 0.1, 0.04],
                },
              ],
            },
          ],
        },
      )
      const expectedRadius = Math.hypot(1.0, 0.02)
      const inspected = inspectProceduralItemPlanFootprint(yawedSpinStand)
      expect(inspected.ok).toBe(true)
      if (inspected.ok) {
        expect(inspected.aabb.maxX).toBeCloseTo(expectedRadius, 5)
        expect(inspected.aabb.minX).toBeCloseTo(-expectedRadius, 5)
        expect(inspected.aabb.maxZ).toBeCloseTo(expectedRadius, 5)
        expect(inspected.effectiveDimensions[0]).toBeCloseTo(2 * expectedRadius, 5)
      }
      const [occ] = collectOccupiedFootprints([level, yawedSpinStand], { levelId: level.id })
      expect(occ?.aabb.maxX).toBeCloseTo(expectedRadius, 5)

      // Neighbor at x = 1.25 (clear of real 1.0002m sweep, inside old 1.4145m sqrt(2) square)
      const outsideNeighbor = ItemNode.parse(
        item('item_outside_yaw_spin', [1.25, 0, 0], [0.2, 0.8, 0.2], 'Stool', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, yawedSpinStand, outsideNeighbor],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])

      // Neighbor at diagonal [0.65, 0, 0.65] (hypot ≈ 0.919m < 1.0002m) still collides
      const diagonalInsideNeighbor = ItemNode.parse(
        item('item_inside_yaw_spin', [0.65, 0, 0.65], [0.2, 0.8, 0.2], 'Stool', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, yawedSpinStand, diagonalInsideNeighbor],
          levelId: level.id,
          gap: 0,
        }),
      ).toHaveLength(1)

      // Round cylinder turntable rotated by 45° stays at its 0.5m radius (not 0.5 * sqrt(2))
      const turntable = makeProcedural(
        'procedural-item_yaw45_turntable',
        level.id,
        [0, 0, 0],
        [0, Math.PI / 4, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Turntable',
          parts: [
            {
              id: 'pedestal',
              label: 'Pedestal',
              count: 1,
              shapes: [
                {
                  id: 'ped_cyl',
                  primitive: 'cylinder' as const,
                  slot: 'wood',
                  position: [0, 0.1, 0],
                  size: [1.0, 0.2, 1.0],
                },
              ],
            },
            {
              id: 'platter',
              label: 'Platter',
              count: 1,
              motion: {
                kind: 'spin' as const,
                axis: 'y' as const,
                pivot: [0, 0.22, 0],
                radiansPerSecond: 1,
              },
              shapes: [
                {
                  id: 'platter_cyl',
                  primitive: 'cylinder' as const,
                  slot: 'wood',
                  position: [0, 0.22, 0],
                  size: [1.0, 0.04, 1.0],
                },
              ],
            },
          ],
        },
      )
      const turntableInspected = inspectProceduralItemPlanFootprint(turntable)
      expect(turntableInspected.ok).toBe(true)
      if (turntableInspected.ok) {
        expect(turntableInspected.aabb.maxX).toBeCloseTo(0.5, 5)
      }
      const nearTurntable = ItemNode.parse(
        item('item_near_turntable', [0.65, 0, 0], [0.2, 0.5, 0.2], 'Box', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, turntable, nearTurntable],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])

      // 45°-rotated ceiling fan does not collide with a tall cabinet outside its 0.604m sweep
      const yawedCeilingFan = makeProcedural(
        'procedural-item_yaw45_ceiling_fan',
        ceiling.id,
        [0, 0, 0],
        [0, Math.PI / 4, 0],
        {
          ...overlapBlockRecipe,
          version: 2 as const,
          name: 'Yawed Ceiling Fan',
          mounting: { attachTo: 'ceiling' as const, reference: 'canopy' },
          surfaces: [{ id: 'canopy', label: 'Canopy', position: [0, 0.4, 0], size: [0.2, 0.2] }],
          parts: [
            {
              id: 'rod',
              label: 'Downrod',
              count: 1,
              shapes: [
                {
                  id: 'shaft',
                  primitive: 'cylinder' as const,
                  slot: 'wood',
                  size: [0.08, 0.4, 0.08],
                  position: [0, 0.2, 0],
                },
              ],
            },
            {
              id: 'blades',
              label: 'Blades',
              count: 1,
              motion: {
                kind: 'spin' as const,
                pivot: [0, 0.05, 0],
                axis: 'y' as const,
                radiansPerSecond: 4,
              },
              shapes: [
                {
                  id: 'blade_x',
                  primitive: 'box' as const,
                  slot: 'wood',
                  size: [1.2, 0.04, 0.14],
                  position: [0, 0.05, 0],
                },
              ],
            },
          ],
        },
      )
      const clearTallCabinet = ItemNode.parse(
        item('item_clear_yaw_fan', [0.75, 0, 0], [0.2, 2.65, 0.2], 'Cabinet', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, yawedCeilingFan, clearTallCabinet],
          gap: 0,
        }),
      ).toEqual([])
      const hitTallCabinet = ItemNode.parse(
        item('item_hit_yaw_fan', [0.5, 0, 0], [0.2, 2.65, 0.2], 'Cabinet', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, ceiling, yawedCeilingFan, hitTallCabinet],
          gap: 0,
        }),
      ).toHaveLength(1)

      // A 45°-angled dresser with a linear sliding drawer keeps its tight 45°-oriented 4-corner
      // plan polygon in proceduralNodePlanCorners (area = 0.80m * 0.60m = 0.48 m², rather than
      // collapsing to the ~1.05 m² world AABB square).
      const dresserRecipe = {
        ...overlapBlockRecipe,
        version: 1 as const,
        name: 'Angled Dresser',
        parts: [
          {
            id: 'carcass',
            label: 'Carcass',
            count: 1,
            shapes: [
              {
                id: 'body_box',
                primitive: 'box' as const,
                slot: 'wood',
                position: [0, 0.4, 0],
                size: [0.8, 0.8, 0.5],
              },
            ],
          },
          {
            id: 'drawer',
            label: 'Drawer',
            count: 1,
            motion: {
              kind: 'slide' as const,
              axis: 'z' as const,
              distance: 0.35,
            },
            shapes: [
              {
                id: 'drawer_box',
                primitive: 'box' as const,
                slot: 'wood',
                position: [0, 0.5, 0.05],
                size: [0.7, 0.2, 0.4],
              },
            ],
          },
        ],
      }
      const dresserA = makeProcedural(
        'procedural-item_dresser_a',
        level.id,
        [0, 0, 0],
        [0, Math.PI / 4, 0],
        dresserRecipe,
      )
      const dresserCorners = proceduralNodePlanCorners(dresserA)
      expect(dresserCorners).not.toBeNull()
      expect(dresserCorners!.length).toBeGreaterThanOrEqual(4)
      let twiceDresserArea = 0
      for (let i = 0; i < dresserCorners!.length; i++) {
        const [x1, z1] = dresserCorners![i]!
        const [x2, z2] = dresserCorners![(i + 1) % dresserCorners!.length]!
        twiceDresserArea += x1 * z2 - x2 * z1
      }
      // Clipped oriented hull (carcass 0.8×0.5 + narrower 0.7×0.35 open drawer ≈ 0.676 m²) stays
      // far below the unclipped ~1.36 m² world AABB square.
      const dresserArea = Math.abs(twiceDresserArea) / 2
      expect(dresserArea).toBeGreaterThan(0.64)
      expect(dresserArea).toBeLessThan(0.69)

      // Spinning ellipsoid globe at 45° yaw keeps its 0.4m equatorial radius (not 0.4 * sqrt(2))
      const spinningGlobe = makeProcedural(
        'procedural-item_yaw45_globe',
        level.id,
        [0, 0, 0],
        [0, Math.PI / 4, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Spinning Globe',
          parts: [
            {
              id: 'globe',
              label: 'Globe',
              count: 1,
              motion: {
                kind: 'spin' as const,
                axis: 'y' as const,
                pivot: [0, 0.5, 0],
                radiansPerSecond: 1,
              },
              shapes: [
                {
                  id: 'sphere',
                  primitive: 'ellipsoid' as const,
                  slot: 'wood',
                  position: [0, 0.5, 0],
                  size: [0.8, 0.8, 0.8],
                },
              ],
            },
          ],
        },
      )
      const globeInspected = inspectProceduralItemPlanFootprint(spinningGlobe)
      expect(globeInspected.ok).toBe(true)
      if (globeInspected.ok) {
        expect(globeInspected.aabb.maxX).toBeCloseTo(0.4, 6)
      }
    })

    test('direct door-clearance findBlockedDoors waives high ceiling pendants, hinged ellipsoids use exact support, and mid-room/wall-stub edge cases hold', () => {
      const level = LevelNode.parse({
        id: 'level_direct_pendant',
        name: 'G',
        level: 0,
        height: 2.8,
      })
      const ceiling = CeilingNode.parse({
        id: 'ceiling_direct_pendant',
        parentId: level.id,
        polygon: [
          [-4, -4],
          [4, -4],
          [4, 4],
          [-4, 4],
        ],
      })
      const wall = WallNode.parse({
        id: 'wall_direct_pendant',
        parentId: level.id,
        start: [-2, 0],
        end: [2, 0],
        thickness: 0.1,
      })
      const door = DoorNode.parse({
        id: 'door_direct_pendant',
        parentId: wall.id,
        wallId: wall.id,
        position: [2, 0, 0],
        width: 0.9,
        height: 2.1,
      })
      const makePendant = (id: string, dropHeight: number) =>
        makeProcedural(id, ceiling.id, [0, 0, 0.3], [0, 0, 0], {
          ...overlapBlockRecipe,
          version: 2 as const,
          name: 'Pendant',
          mounting: { attachTo: 'ceiling' as const, reference: 'canopy' },
          surfaces: [
            { id: 'canopy', label: 'Canopy', position: [0, dropHeight, 0], size: [0.2, 0.2] },
          ],
          parts: [
            {
              id: 'shade',
              label: 'Shade',
              count: 1,
              shapes: [
                {
                  id: 'shade_cyl',
                  primitive: 'cylinder' as const,
                  slot: 'wood',
                  size: [0.4, dropHeight, 0.4],
                  position: [0, dropHeight / 2, 0],
                },
              ],
            },
          ],
        })
      const highPendant = makePendant('procedural-item_direct_high', 0.3) // bottom ≈ 2.495m > 2.05m
      const lowPendant = makePendant('procedural-item_direct_low', 1.2) // bottom ≈ 1.595m < 2.05m
      expect(findBlockedDoorsDirect({ nodes: [level, ceiling, wall, door, highPendant] })).toEqual(
        [],
      )
      expect(
        findBlockedDoorsDirect({ nodes: [level, ceiling, wall, door, lowPendant] }).map(
          (b) => b.itemId,
        ),
      ).toEqual([lowPendant.id])

      // Tilted, hinged non-spherical ellipsoid matches exact analytical support (not under-approximated
      // by coarse lat/lon polyhedron facets between sample rings).
      const hingedEllipsoid = makeProcedural(
        'procedural-item_hinged_ellipsoid',
        level.id,
        [0, 0, 0],
        [0, 0.37, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Articulated Ellipsoid Lamp',
          parts: [
            {
              id: 'head',
              label: 'Head',
              count: 1,
              motion: {
                kind: 'hinge' as const,
                axis: 'y' as const,
                pivot: [0, 0.6, 0],
                angle: Math.PI / 2,
              },
              shapes: [
                {
                  id: 'bulb',
                  primitive: 'ellipsoid' as const,
                  slot: 'wood',
                  position: [0.35, 0.6, 0],
                  rotation: [0.45, 0.35, -0.25],
                  size: [0.5, 0.3, 0.2],
                },
              ],
            },
          ],
        },
      )
      const elInspected = inspectProceduralItemPlanFootprint(hingedEllipsoid)
      expect(elInspected.ok).toBe(true)
      if (elInspected.ok) {
        // Place a tiny probe 0.5 mm inside maxX to prove grazing contact is detected (never missed)
        const grazingProbe = ItemNode.parse(
          item(
            'item_grazing_ellipsoid',
            [elInspected.aabb.maxX + 0.0495, 0.55, 0],
            [0.1, 0.2, 0.5],
            'Probe',
            0,
            level.id,
          ),
        )
        expect(
          findItemItemCollisions({
            nodes: [level, hingedEllipsoid, grazingProbe],
            levelId: level.id,
            gap: 0,
          }),
        ).toHaveLength(1)
      }

      // Ground-truth first-interval ellipsoid peak (theta = 0.04 rad on a [0, 3.0] hinge, where
      // support(0) ≈ 0.9992m > support(3/32) ≈ 0.9986m so discrete local-max sampling would skip
      // the first interval) still detects contact at x ∈ [0.9996, 1.0000].
      const firstIntervalEllipsoid = makeProcedural(
        'procedural-item_first_interval_ellipsoid',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Boom Ellipsoid',
          parts: [
            {
              id: 'boom',
              label: 'Boom',
              count: 1,
              motion: {
                kind: 'hinge' as const,
                axis: 'y' as const,
                pivot: [0, 0.5, 0],
                angle: 3.0,
              },
              shapes: [
                {
                  id: 'wand',
                  primitive: 'ellipsoid' as const,
                  slot: 'wood',
                  position: [0, 0.5, 0],
                  rotation: [0, -0.04, 0],
                  size: [2.0, 0.2, 0.02],
                },
              ],
            },
          ],
        },
      )
      const firstIntervalProbe = ItemNode.parse(
        item(
          'item_first_interval_probe',
          [1.0496, 0.45, 0],
          [0.1, 0.2, 0.2],
          'First Interval Probe',
          0,
          level.id,
        ),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, firstIntervalEllipsoid, firstIntervalProbe],
          levelId: level.id,
          gap: 0,
        }),
      ).toHaveLength(1)

      // Short wall nib strictly inside item box reports 0m wall gap, lateralSteps handles invalid
      // bounds safely, and findItemsMidRoom works when levelId is omitted.
      expect(
        gapToWalls({ minX: -1, maxX: 1, minZ: -1, maxZ: 1 }, [
          { a: [-0.1, 0], b: [0.1, 0], halfThickness: 0.05 },
        ]),
      ).toBe(0)
      expect(lateralSteps(0.5, -0.5)).toEqual([])
      expect(lateralSteps(Number.NEGATIVE_INFINITY, 1)).toEqual([])

      const roomCorners: [number, number][] = [
        [0, 0],
        [5, 0],
        [5, 4],
        [0, 4],
      ]
      const roomWalls = roomCorners.map((start, idx) =>
        WallNode.parse({
          id: `wall_unscoped_${idx}`,
          parentId: level.id,
          start,
          end: roomCorners[(idx + 1) % roomCorners.length]!,
          thickness: 0.1,
        }),
      )
      const roomZone = ZoneNode.parse({
        id: 'zone_unscoped',
        parentId: level.id,
        name: 'Bedroom',
        polygon: roomCorners,
        spaceRole: 'room',
      })
      const midBed = ItemNode.parse(
        item('item_unscoped_bed', [2.5, 0, 2], [1.2, 0.6, 1.2], 'Queen Bed', 0, level.id),
      )
      expect(
        findItemsMidRoom({ nodes: [level, ...roomWalls, roomZone, midBed] }).map((m) => m.id),
      ).toEqual([midBed.id])
    })

    test('nested rotational joints at 45° yaw avoid sqrt(2) child inflation, and failed motion sweeps keep resting collision footprints', () => {
      const level = LevelNode.parse({
        id: 'level_nested_and_fallback',
        name: 'G',
        level: 0,
        height: 2.8,
      })
      const wall = WallNode.parse({
        id: 'wall_fallback_door',
        parentId: level.id,
        start: [-2, 0],
        end: [2, 0],
        thickness: 0.1,
      })
      const door = DoorNode.parse({
        id: 'door_fallback',
        parentId: wall.id,
        wallId: wall.id,
        position: [2, 0, 0],
        width: 0.9,
        height: 2.1,
      })

      // 1. v2 nested joint tree (hinged arm + spinning platter of radius 0.3m at x = 0.5m) rotated by 45° yaw:
      // real maxX = 0.5 * cos(45°) + 0.3 ≈ 0.6536m; old child boxCorners inflated to 0.5 * cos(45°) + 0.3 * sqrt(2) ≈ 0.7778m.
      const nestedSpinArm = makeProcedural(
        'procedural-item_nested_yaw45',
        level.id,
        [0, 0, 0],
        [0, Math.PI / 4, 0],
        {
          ...overlapBlockRecipe,
          version: 2 as const,
          name: 'Nested Turntable Arm',
          parts: [
            {
              id: 'base',
              label: 'Base',
              count: 1,
              shapes: [
                {
                  id: 'base_cyl',
                  primitive: 'cylinder' as const,
                  slot: 'wood',
                  position: [0, 0.25, 0],
                  size: [0.2, 0.5, 0.2],
                },
              ],
            },
            {
              id: 'arm',
              label: 'Arm',
              count: 1,
              shapes: [
                {
                  id: 'arm_bar',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0.25, 0.52, 0],
                  size: [0.5, 0.04, 0.04],
                },
              ],
            },
            {
              id: 'platter',
              label: 'Platter',
              parent: 'arm',
              count: 1,
              shapes: [
                {
                  id: 'platter_disk',
                  primitive: 'cylinder' as const,
                  slot: 'wood',
                  position: [0.5, 0.55, 0],
                  size: [0.6, 0.04, 0.6],
                },
              ],
            },
          ],
          joints: [
            {
              child: 'arm',
              kind: 'revolute' as const,
              origin: [0, 0.52, 0],
              axis: [0, 0, 1],
              open: 0.25,
            },
            {
              child: 'platter',
              kind: 'continuous' as const,
              origin: [0.5, 0.55, 0],
              axis: [0, 1, 0],
              speed: 2,
            },
          ],
        },
      )
      // Stool spanning x ∈ [0.70, 0.90] is outside real 0.6536m sweep (inside old 0.7778m sqrt(2) square)
      const clearNeighbor = ItemNode.parse(
        item('item_clear_nested_yaw', [0.8, 0, -0.35], [0.2, 0.8, 0.2], 'Stool', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, nestedSpinArm, clearNeighbor],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])

      // 2. When sweptEvaluationBoundsAtYaw cannot certify a moving procedural item (e.g. a shape carries
      // a dangling or cyclic motionGroup so sweptEvaluationBoundsAtYaw returns null),
      // proceduralNodePlanCorners and collectOccupiedFootprints still keep its resting body footprint
      // instead of dropping the item.
      const baseCabinet = makeProcedural(
        'procedural-item_broken_sweep',
        level.id,
        [0, 0, 0.3],
        [0, Math.PI / 6, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Broken Motion Cabinet',
          parts: [
            {
              id: 'carcass',
              label: 'Carcass',
              count: 1,
              shapes: [
                {
                  id: 'carcass_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.4, 0],
                  size: [0.8, 0.8, 0.6],
                },
              ],
            },
            {
              id: 'drawer',
              label: 'Drawer',
              count: 1,
              motion: {
                kind: 'slide' as const,
                axis: 'z' as const,
                distance: 0.3,
              },
              shapes: [
                {
                  id: 'drawer_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.5, 0.05],
                  size: [0.7, 0.2, 0.4],
                },
              ],
            },
          ],
        },
      )
      const validEval = evaluateRecipe(baseCabinet.recipe)
      const brokenEval = {
        ...validEval,
        motions: [],
        reach: undefined,
      }
      const cyclicEval = {
        ...validEval,
        reach: undefined,
        motions: validEval.motions.map((m) => ({ ...m, parent: m.id })),
      }
      expect(sweptEvaluationBoundsAtYaw(brokenEval, 0)).toBeNull()
      expect(sweptEvaluationBoundsAtYaw(cyclicEval, Math.PI / 6)).toBeNull()
      expect(proceduralNodePlanCorners(baseCabinet, brokenEval)).not.toBeNull()
      expect(proceduralNodePlanCorners(baseCabinet, cyclicEval)).not.toBeNull()
      expect(inspectProceduralItemPlanFootprint(baseCabinet, { evaluated: brokenEval }).ok).toBe(
        true,
      )
      expect(inspectProceduralItemPlanFootprint(baseCabinet, { evaluated: cyclicEval }).ok).toBe(
        true,
      )

      const brokenEvalCache = new Map([[baseCabinet.id, brokenEval]])
      const footprintsWithBrokenSweep = collectOccupiedFootprints([level, baseCabinet], {
        levelId: level.id,
        evalCache: brokenEvalCache,
      })
      expect(footprintsWithBrokenSweep.map((f) => f.id)).toEqual([baseCabinet.id])

      const overlappingChair = ItemNode.parse(
        item('item_overlapping_broken_sweep', [0, 0, 0.3], [0.5, 0.8, 0.5], 'Chair', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, baseCabinet, overlappingChair],
          levelId: level.id,
          gap: 0,
        }),
      ).toHaveLength(1)
      expect(
        findBlockedDoors({ nodes: [level, wall, door, baseCabinet] }).map((b) => b.itemId),
      ).toEqual([baseCabinet.id])
      expect(
        findBlockedDoorsDirect({ nodes: [level, wall, door, baseCabinet] }).map((b) => b.itemId),
      ).toEqual([baseCabinet.id])

      // 3. A procedural rug whose motion rises above LOW_PROFILE_ITEM_SURFACE_MAX_HEIGHT is NOT
      // classified as a nonblocking floor underlay, so its swept footprint stays in occupied
      // footprints, item-item collisions, and blocked-door checks.
      const staticRug = makeProcedural(
        'procedural-item_static_rug',
        level.id,
        [0, 0, 0.3],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Flat Rug',
          classification: { category: 'rug', functionTags: [], tags: [] },
          parts: [
            {
              id: 'mat',
              label: 'Mat',
              count: 1,
              shapes: [
                {
                  id: 'mat_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.01, 0],
                  size: [1.2, 0.02, 0.8],
                },
              ],
            },
          ],
        },
      )
      expect(isFloorUnderlay(staticRug)).toBe(true)

      const liftingRug = makeProcedural(
        'procedural-item_lifting_rug',
        level.id,
        [0, 0, 0.3],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Trapdoor Floor Mat',
          classification: { category: 'rug', functionTags: [], tags: [] },
          parts: [
            {
              id: 'flap',
              label: 'Flap',
              count: 1,
              motion: {
                kind: 'slide' as const,
                axis: 'y' as const,
                distance: 0.45,
              },
              shapes: [
                {
                  id: 'flap_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.01, 0],
                  size: [1.2, 0.02, 0.8],
                },
              ],
            },
          ],
        },
      )
      expect(isFloorUnderlay(liftingRug)).toBe(false)
      expect(
        collectOccupiedFootprints([level, liftingRug], { levelId: level.id }).map((f) => f.id),
      ).toEqual([liftingRug.id])
      expect(
        findItemItemCollisions({
          nodes: [level, liftingRug, overlappingChair],
          levelId: level.id,
          gap: 0,
        }),
      ).toHaveLength(1)
      expect(
        findBlockedDoors({ nodes: [level, wall, door, liftingRug] }).map((b) => b.itemId),
      ).toEqual([liftingRug.id])

      // 4. Items or floor procedural-items linked only through a wall or ceiling `children` array
      // (with stored parentId: null) are rejected as disallowed wall/ceiling hosts rather than
      // having wall-local or unmounted ceiling coordinates placed in plan.
      const hostWall = WallNode.parse({
        id: 'wall_children_only',
        parentId: level.id,
        start: [-2, 0],
        end: [2, 0],
        thickness: 0.1,
        children: ['item_wall_child_only', 'procedural-item_wall_child_only'],
      })
      const hostCeiling = CeilingNode.parse({
        id: 'ceiling_children_only',
        parentId: level.id,
        polygon: [
          [-3, -3],
          [3, -3],
          [3, 3],
          [-3, 3],
        ],
        children: ['item_ceiling_floor_child_only', 'procedural-item_ceiling_floor_child_only'],
      })
      const wallChildItem = {
        ...ItemNode.parse(
          item('item_wall_child_only', [0, 0, 0.3], [0.8, 0.8, 0.8], 'Sconce', 0, level.id),
        ),
        parentId: null,
      }
      const wallChildProc: ProceduralItemNode = {
        ...makeProcedural('procedural-item_wall_child_only', level.id, [0, 0, 0.3], [0, 0, 0]),
        parentId: null,
      }
      const ceilingFloorChildItem = {
        ...ItemNode.parse(
          item(
            'item_ceiling_floor_child_only',
            [0, 0, 0.3],
            [0.8, 0.8, 0.8],
            'Floor Chair',
            0,
            level.id,
          ),
        ),
        parentId: null,
      }
      const ceilingFloorChildProc: ProceduralItemNode = {
        ...makeProcedural(
          'procedural-item_ceiling_floor_child_only',
          level.id,
          [0, 0, 0.3],
          [0, 0, 0],
        ),
        parentId: null,
      }
      const inferredHostNodes: AnyNode[] = [
        level,
        hostWall,
        door,
        hostCeiling,
        overlappingChair,
        wallChildItem,
        wallChildProc,
        ceilingFloorChildItem,
        ceilingFloorChildProc,
      ]
      expect(
        collectOccupiedFootprints(inferredHostNodes, { levelId: level.id }).map((f) => f.id),
      ).toEqual([overlappingChair.id])
      expect(
        collectOccupiedFootprints(inferredHostNodes, { levelId: level.id, floorOnly: true }).map(
          (f) => f.id,
        ),
      ).toEqual([overlappingChair.id])
      expect(findItemItemCollisions({ nodes: inferredHostNodes, gap: 0 })).toEqual([])
      expect(
        findBlockedDoors({
          nodes: [
            level,
            hostWall,
            wall,
            door,
            hostCeiling,
            wallChildItem,
            wallChildProc,
            ceilingFloorChildItem,
            ceilingFloorChildProc,
          ],
        }),
      ).toEqual([])
      expect(
        findBlockedDoorsDirect({
          nodes: [
            level,
            hostWall,
            wall,
            door,
            hostCeiling,
            wallChildItem,
            wallChildProc,
            ceilingFloorChildItem,
            ceilingFloorChildProc,
          ],
        }),
      ).toEqual([])

      // 5. Rejected motion sweeps fall back strictly to resting body bounds (ignoring uncertified
      // evaluated.reach). Parentless rugs (not linked to any level) remain occupied in both
      // collectOccupiedFootprints and door checks, while floor rugs linked to a level via parentId
      // or level.children are waived identically in both.
      const axisAlignedCabinet = {
        ...baseCabinet,
        position: [0, 0, 0] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      }
      const brokenWithStaleReach = {
        ...validEval,
        motions: [],
        reach: {
          min: [-5, 0, -5] as [number, number, number],
          max: [5, 2, 5] as [number, number, number],
        },
      }
      expect(sweptEvaluationBoundsAtYaw(brokenWithStaleReach, 0)).toBeNull()
      const restCorners = proceduralNodePlanCorners(axisAlignedCabinet, brokenWithStaleReach)!
      expect(Math.max(...restCorners.map(([x]) => x))).toBeCloseTo(validEval.max[0], 6)
      const restInspected = inspectProceduralItemPlanFootprint(axisAlignedCabinet, {
        evaluated: brokenWithStaleReach,
      })
      expect(restInspected.ok).toBe(true)
      if (restInspected.ok) {
        expect(restInspected.effectiveDimensions[0]).toBeCloseTo(validEval.dimensions[0], 6)
      }

      const standaloneProcRug: ProceduralItemNode = { ...staticRug, parentId: null }
      const standaloneWall = { ...wall, parentId: null }
      expect(collectOccupiedFootprints([standaloneProcRug]).map((f) => f.id)).toEqual([
        standaloneProcRug.id,
      ])
      expect(
        findBlockedDoorsDirect({ nodes: [standaloneWall, door, standaloneProcRug] }).map(
          (b) => b.itemId,
        ),
      ).toEqual([standaloneProcRug.id])
      expect(
        findBlockedDoors({ nodes: [standaloneWall, door, standaloneProcRug] }).map((b) => b.itemId),
      ).toEqual([standaloneProcRug.id])

      const staleParentRug: ProceduralItemNode = {
        ...staticRug,
        id: 'procedural-item_stale_parent_rug',
        parentId: 'level_deleted_stale',
      }
      const levelWithStaleRugChild = {
        ...level,
        children: [staleParentRug.id],
      }
      expect(
        collectOccupiedFootprints([levelWithStaleRugChild, staleParentRug], {
          levelId: level.id,
        }),
      ).toEqual([])
      expect(
        collectOccupiedFootprints([levelWithStaleRugChild, staleParentRug], {
          levelId: level.id,
          nodesRecord: {
            [levelWithStaleRugChild.id]: levelWithStaleRugChild,
            [staleParentRug.id]: staleParentRug,
          },
        }),
      ).toEqual([])
      expect(
        findBlockedDoors({
          nodes: [levelWithStaleRugChild, wall, door, staleParentRug],
        }),
      ).toEqual([])
      expect(
        findBlockedDoorsDirect({
          nodes: [levelWithStaleRugChild, wall, door, staleParentRug],
        }),
      ).toEqual([])

      // 6. Yawed procedural hosts with named attachment surfaces clip moving host parts and
      // ellipsoid parts across yaw strips + world swept bounds instead of rotating a yaw=0 box
      // into a sqrt(2) diamond.
      const clearCornerCup = ItemNode.parse(
        item('item_yawed_host_corner_cup', [0.26, 0, 0.26], [0.04, 0.12, 0.04], 'Cup'),
      )
      const clearOctagonCup = ItemNode.parse(
        item('item_yawed_host_octagon_cup', [0.305, 0, 0.126], [0.01, 0.12, 0.01], 'Tiny Cup'),
      )
      const overlappingInnerCup = ItemNode.parse(
        item('item_yawed_host_inner_cup', [0.15, 0, 0.15], [0.06, 0.12, 0.06], 'Inner Cup'),
      )
      const yawedSpinningHost = {
        ...makeProcedural(
          'procedural-item_yawed_spin_host',
          level.id,
          [1.5, 0, 1.5],
          [0, Math.PI / 4, 0],
          {
            ...overlapBlockRecipe,
            version: 2 as const,
            name: 'Lazy Susan Table',
            surfaces: [
              {
                id: 'top_surface',
                label: 'Tabletop',
                position: [0, 0.8, 0],
                size: [1.0, 1.0],
              },
            ],
            parts: [
              {
                id: 'top',
                label: 'Top',
                count: 1,
                shapes: [
                  {
                    id: 'top_slab',
                    primitive: 'box' as const,
                    slot: 'wood',
                    position: [0, 0.78, 0],
                    size: [1.0, 0.04, 1.0],
                  },
                ],
              },
              {
                id: 'spinner',
                label: 'Spinner',
                count: 1,
                shapes: [
                  {
                    id: 'spinner_blade',
                    primitive: 'box' as const,
                    slot: 'wood',
                    position: [0, 0.86, 0],
                    size: [0.6, 0.08, 0.08],
                  },
                ],
              },
            ],
            joints: [
              {
                child: 'spinner',
                kind: 'continuous' as const,
                origin: [0, 0.86, 0],
                axis: [0, 1, 0],
                speed: 1.5,
              },
            ],
          },
        ),
        attachments: {
          [clearCornerCup.id]: 'top_surface',
          [clearOctagonCup.id]: 'top_surface',
          [overlappingInnerCup.id]: 'top_surface',
        },
      }
      expect(
        findItemItemCollisions({
          nodes: [
            level,
            yawedSpinningHost,
            { ...clearCornerCup, parentId: yawedSpinningHost.id },
            { ...clearOctagonCup, parentId: yawedSpinningHost.id },
          ],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])
      expect(
        findItemItemCollisions({
          nodes: [
            level,
            yawedSpinningHost,
            { ...overlappingInnerCup, parentId: yawedSpinningHost.id },
          ],
          levelId: level.id,
          gap: 0,
        }),
      ).toMatchObject([{ violation: 'overlap' }])

      const yawedDomeHost = {
        ...makeProcedural(
          'procedural-item_yawed_dome_host',
          level.id,
          [-1.5, 0, 1.5],
          [0, Math.PI / 4, 0],
          {
            ...overlapBlockRecipe,
            version: 1 as const,
            name: 'Cloche Stand',
            surfaces: [
              {
                id: 'top_surface',
                label: 'Plinth Top',
                position: [0, 0.8, 0],
                size: [1.0, 1.0],
              },
            ],
            parts: [
              {
                id: 'plinth',
                label: 'Plinth',
                count: 1,
                shapes: [
                  {
                    id: 'plinth_box',
                    primitive: 'box' as const,
                    slot: 'wood',
                    position: [0, 0.4, 0],
                    size: [1.0, 0.8, 1.0],
                  },
                  {
                    id: 'center_dome',
                    primitive: 'ellipsoid' as const,
                    slot: 'wood',
                    position: [0, 0.85, 0],
                    size: [0.6, 0.2, 0.6],
                  },
                ],
              },
            ],
          },
        ),
        attachments: {
          [clearCornerCup.id]: 'top_surface',
          [overlappingInnerCup.id]: 'top_surface',
        },
      }
      expect(
        findItemItemCollisions({
          nodes: [level, yawedDomeHost, { ...clearCornerCup, parentId: yawedDomeHost.id }],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])
      expect(
        findItemItemCollisions({
          nodes: [level, yawedDomeHost, { ...overlappingInnerCup, parentId: yawedDomeHost.id }],
          levelId: level.id,
          gap: 0,
        }),
      ).toMatchObject([{ violation: 'overlap' }])

      // 7. Tilted procedural items flag door blocks and item overlaps in verifyScene / layoutIssuesFromScene,
      // and nodeLevelFrame floorLift agrees with floorFinishTopAt on room floor scripts over lifted slabs.
      const tippedWardrobe = makeProcedural(
        'procedural-item_tipped_door_blocker',
        level.id,
        [0, 0, 1.1],
        [-Math.PI / 2, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Tipped Wardrobe',
          parts: [
            {
              id: 'tower',
              label: 'Tower',
              count: 1,
              shapes: [
                {
                  id: 'tower_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 1.0, 0],
                  size: [0.6, 2.0, 0.4],
                },
              ],
            },
          ],
        },
      )
      // Tipping 90° forward (-X) swings the 2.0 m height into z ∈ [-0.9, 1.1], crossing the door at z = 0!
      expect(
        findBlockedDoors({ nodes: [level, wall, door, tippedWardrobe] }).map((b) => b.itemId),
      ).toEqual([tippedWardrobe.id])
      expect(
        verifyScene(
          {
            [level.id]: level,
            [wall.id]: wall,
            [door.id]: door,
            [tippedWardrobe.id]: tippedWardrobe,
          },
          {},
          { activeLevelId: level.id },
        ).result.hasIssues,
      ).toBe(true)

      const scriptedRoomZone = ZoneNode.parse({
        id: 'zone_scripted_floor',
        parentId: level.id,
        name: 'Living',
        polygon: [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ],
        floor: {
          script: {
            kind: 'script',
            script: '2'.repeat(64),
            artifact: '3'.repeat(64),
            params: {},
            inputs: 'room_floor_inputs',
            manifest: {
              version: 1,
              bounds: { min: [-2, 0, -2], max: [2, 0.025, 2] },
              triangles: 12,
              materials: [],
            },
          },
        },
      })
      const baseFootprintSlab = SlabNode.parse({
        id: 'slab_base_footprint',
        parentId: level.id,
        plateRole: 'base',
        floorHeight: 0.35,
        elevation: 0.35,
        thickness: 0.15,
        polygon: [
          [-4, -4],
          [4, -4],
          [4, 4],
          [-4, 4],
        ],
      })
      const roomManualSlab = SlabNode.parse({
        id: 'slab_room_manual',
        parentId: level.id,
        zoneIds: [scriptedRoomZone.id],
        elevation: 0.1,
        thickness: 0.1,
        polygon: [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ],
      })
      const consoleOnScriptedFloor = makeProcedural(
        'procedural-item_on_scripted_floor',
        level.id,
        [0, 0, 0],
        [0, 0, 0],
      )
      const levelForScriptFloor = LevelNode.parse({
        ...level,
        id: 'level_script_floor_lift',
        children: [
          scriptedRoomZone.id,
          baseFootprintSlab.id,
          roomManualSlab.id,
          consoleOnScriptedFloor.id,
        ],
      })
      const floorNodes: Record<string, AnyNode> = {
        [levelForScriptFloor.id]: levelForScriptFloor,
        [scriptedRoomZone.id]: { ...scriptedRoomZone, parentId: levelForScriptFloor.id },
        [baseFootprintSlab.id]: { ...baseFootprintSlab, parentId: levelForScriptFloor.id },
        [roomManualSlab.id]: { ...roomManualSlab, parentId: levelForScriptFloor.id },
        [consoleOnScriptedFloor.id]: {
          ...consoleOnScriptedFloor,
          parentId: levelForScriptFloor.id,
        },
      }
      const finishTop = floorFinishTopAt(
        floorNodes,
        levelForScriptFloor.id,
        roomManualSlab.id,
        0,
        0,
      )!
      // Lifted manual slab top (0.1 + 0.3 footprintLift = 0.4) + FLOOR_SCRIPT_LIFT + 0.025 board height
      expect(finishTop).toBeCloseTo(0.4 + FLOOR_SCRIPT_LIFT + 0.025, 6)
      const placedFrame = nodeLevelFrame(consoleOnScriptedFloor.id, floorNodes)
      expect(placedFrame.position[1]).toBeCloseTo(finishTop, 6)

      // 8. Elevated tilted procedural cube (0.40 m rotated 90° about X at Y = 2.50..2.90 m) keeps
      // its 3D Y interval so it neither overlaps a 0.75 m table nor blocks a 2.10 m door, and
      // direct vs wrapper findBlockedDoors agree on sunken (-0.50 m) and raised (+2.50 m) slabs.
      const highTiltedCube = makeProcedural(
        'procedural-item_high_tilted_cube',
        level.id,
        [0, 2.7, 0.2],
        [Math.PI / 2, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'High Tilted Cube',
          parts: [
            {
              id: 'cube',
              label: 'Cube',
              count: 1,
              shapes: [
                {
                  id: 'cube_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.2, 0],
                  size: [0.4, 0.4, 0.4],
                },
              ],
            },
          ],
        },
      )
      const lowTable = ItemNode.parse(
        item('item_low_table_under_tilted', [0, 0, 0.2], [0.8, 0.75, 0.8], 'Table', 0, level.id),
      )
      expect(
        findItemItemCollisions({
          nodes: [level, lowTable, highTiltedCube],
          levelId: level.id,
        }),
      ).toEqual([])
      expect(findBlockedDoors({ nodes: [level, wall, door, highTiltedCube] })).toEqual([])
      expect(findBlockedDoorsDirect({ nodes: [level, wall, door, highTiltedCube] })).toEqual([])

      const sunkenSlab = SlabNode.parse({
        id: 'slab_sunken_door',
        parentId: level.id,
        elevation: -0.5,
        thickness: 0.15,
        polygon: [
          [-3, -3],
          [3, -3],
          [3, 3],
          [-3, 3],
        ],
      })
      const raisedSlab = SlabNode.parse({
        id: 'slab_raised_door',
        parentId: level.id,
        elevation: 2.5,
        thickness: 0.15,
        polygon: [
          [-3, -3],
          [3, -3],
          [3, 3],
          [-3, 3],
        ],
      })
      // Cube at local Y = 2.20..2.40 m drops to 1.70..1.90 m on the -0.50 m slab (blocks 2.10 m door)
      const cubeOverDoor = makeProcedural(
        'procedural-item_slab_door_cube',
        level.id,
        [0, 2.2, 0.2],
        [0, 0, 0],
        {
          ...overlapBlockRecipe,
          version: 1 as const,
          name: 'Doorway Cube',
          parts: [
            {
              id: 'c',
              label: 'C',
              count: 1,
              shapes: [
                {
                  id: 'c_box',
                  primitive: 'box' as const,
                  slot: 'wood',
                  position: [0, 0.1, 0],
                  size: [0.2, 0.2, 0.2],
                },
              ],
            },
          ],
        },
      )
      const cubeLowLocal = { ...cubeOverDoor, position: [0, 0, 0.2] as [number, number, number] }
      expect(
        findBlockedDoorsDirect({ nodes: [level, sunkenSlab, wall, door, cubeOverDoor] }).map(
          (b) => b.itemId,
        ),
      ).toEqual([cubeOverDoor.id])
      expect(
        findBlockedDoors({ nodes: [level, sunkenSlab, wall, door, cubeOverDoor] }).map(
          (b) => b.itemId,
        ),
      ).toEqual([cubeOverDoor.id])
      expect(
        findBlockedDoorsDirect({ nodes: [level, raisedSlab, wall, door, cubeLowLocal] }),
      ).toEqual([])
      expect(findBlockedDoors({ nodes: [level, raisedSlab, wall, door, cubeLowLocal] })).toEqual([])

      // 9. resolveProceduralLevelFrame3D and proceduralItemLevelPose honor unregistered and
      // pose-overridden candidate nodes without reading or polluting a shared frameCache.
      const baseById = new Map<string, AnyNode>([
        [level.id, level],
        [highTiltedCube.id, highTiltedCube],
        [cubeOverDoor.id, cubeOverDoor],
      ])
      const sharedFrameCache = new Map()
      const origTiltedFrame = resolveProceduralLevelFrame3D(highTiltedCube, baseById, {
        frameCache: sharedFrameCache,
      })
      expect(origTiltedFrame?.position[0]).toBeCloseTo(0, 6)
      const movedTiltedCandidate: ProceduralItemNode = {
        ...highTiltedCube,
        position: [4.25, 2.7, -1.5],
      }
      const movedTiltedFrame = resolveProceduralLevelFrame3D(movedTiltedCandidate, baseById, {
        frameCache: sharedFrameCache,
      })
      expect(movedTiltedFrame?.position[0]).toBeCloseTo(4.25, 6)
      expect(movedTiltedFrame?.position[2]).toBeCloseTo(-1.5, 6)
      // Shared frameCache still holds the original stored node's frame.
      expect(
        resolveProceduralLevelFrame3D(highTiltedCube, baseById, { frameCache: sharedFrameCache })
          ?.position[0],
      ).toBeCloseTo(0, 6)
      const unregisteredTilted: ProceduralItemNode = {
        ...highTiltedCube,
        id: 'procedural-item_unregistered_tilted_candidate',
        position: [3.5, 2.7, 1.25],
      }
      const unregisteredAabb = proceduralPlanAabbInLevel(unregisteredTilted, baseById, {
        frameCache: sharedFrameCache,
      })
      expect(unregisteredAabb).not.toBeNull()
      expect(unregisteredAabb!.minX).toBeCloseTo(3.3, 6)
      expect(unregisteredAabb!.maxX).toBeCloseTo(3.7, 6)
      const movedPlanarCandidate: ProceduralItemNode = {
        ...cubeOverDoor,
        position: [2.75, 0, -0.5],
      }
      const movedPlanarPose = proceduralItemLevelPose(movedPlanarCandidate, baseById, {
        frameCache: sharedFrameCache,
      })
      expect(movedPlanarPose?.position[0]).toBeCloseTo(2.75, 6)
      expect(movedPlanarPose?.position[2]).toBeCloseTo(-0.5, 6)

      // 10. supportAwareProceduralHeightRange validates linkedNode from nodes[id], resolves
      // unregistered candidates via parentId, and electSupportFloorLift handles parentless nodes.
      const wallMountedStored: ProceduralItemNode = {
        ...cubeOverDoor,
        wallId: wall.id,
      }
      expect(
        supportAwareProceduralHeightRange(cubeOverDoor, baseById, {
          nodes: { [level.id]: level, [cubeOverDoor.id]: wallMountedStored },
        }),
      ).toBeNull()
      const unregisteredHeight = supportAwareProceduralHeightRange(unregisteredTilted, baseById)
      expect(unregisteredHeight).not.toBeNull()
      expect(unregisteredHeight!.levelId).toBe(level.id)
      expect(unregisteredHeight!.min).toBeCloseTo(2.5, 6)
      expect(unregisteredHeight!.max).toBeCloseTo(2.9, 6)
      expect(
        electSupportFloorLift(
          { ...cubeOverDoor, parentId: null },
          { position: [0, 0, 0], dimensions: [0.2, 0.2, 0.2], rotation: [0, 0, 0] },
          { [level.id]: level },
        ),
      ).toBe(0)

      // 11. Audit Phase 3: unstored hosted source-backed ItemNode candidates resolve heights/bounds,
      // resolveSupportRootElevation preserves valid evalCache entries on ceiling-height failure,
      // 4-element positions report non_finite_position, and byId.set invalidates WeakMap caches.
      const unstoredSourceLamp = authoredItem('item_unstored_source_lamp', lowTable.id, {
        name: 'Lamp',
        category: 'lighting',
        size: [0.2, 0.3, 0.2],
      })
      unstoredSourceLamp.position = [0, 0.75, 0]
      const hostedById = new Map<string, AnyNode>([
        [level.id, level],
        [lowTable.id, lowTable],
      ])
      const unstoredLampHeight = supportAwareItemHeightRange(unstoredSourceLamp, hostedById)
      expect(unstoredLampHeight).toEqual({ levelId: level.id, min: 0.75, max: 1.05 })
      const unstoredLampBounds = scriptItemBoundsInLevel(unstoredSourceLamp, {
        [level.id]: level,
        [lowTable.id]: lowTable,
      })
      expect(unstoredLampBounds?.levelId).toBe(level.id)
      expect(unstoredLampBounds?.bounds.min[1]).toBeCloseTo(0.75, 6)
      expect(unstoredLampBounds?.bounds.max[1]).toBeCloseTo(1.05, 6)

      // Mutating byId in place (both size change and same-size entry replacement) invalidates caches.
      hostedById.set(unstoredSourceLamp.id, unstoredSourceLamp)
      expect(resolveNodeLevelId(unstoredSourceLamp.id, hostedById)).toBe(level.id)
      hostedById.set(lowTable.id, {
        ...lowTable,
        position: [lowTable.position[0], 0.4, lowTable.position[2]],
      })
      expect(supportAwareItemHeightRange(unstoredSourceLamp, hostedById)).toEqual({
        levelId: level.id,
        min: 1.15,
        max: 1.45,
      })

      // 4-element position tuple reports non_finite_position on both item and procedural inspectors.
      expect(inspectItemPlanFootprint({ ...lowTable, position: [0, 0, 0, 1] as never })).toEqual({
        ok: false,
        reason: 'non_finite_position',
      })
      expect(
        inspectProceduralItemPlanFootprint({
          ...cubeOverDoor,
          position: [0, 0, 0, 1] as never,
        }),
      ).toEqual({ ok: false, reason: 'non_finite_position' })

      // Cyclic metadata on a non-item building node does not break finiteContext stacking waivers.
      const cyclicMeta: Record<string, unknown> = {}
      cyclicMeta.self = cyclicMeta
      const cyclicBuilding = {
        ...BuildingNode.parse({ id: 'building_cyclic', children: [level.id] }),
        metadata: cyclicMeta,
      } as AnyNode
      const stackedCup = makeProcedural(
        'procedural-item_stacked_on_table',
        level.id,
        [lowTable.position[0], 0.75, lowTable.position[2]],
        [0, 0, 0],
      )
      expect(
        findItemItemCollisions({
          nodes: [cyclicBuilding, { ...level, parentId: cyclicBuilding.id }, lowTable, stackedCup],
          levelId: level.id,
          gap: 0,
        }),
      ).toEqual([])

      // resolveSupportRootElevation does not overwrite valid evalCache entries with null if ceiling throws.
      const ceilingRecipe = {
        ...overlapBlockRecipe,
        version: 2 as const,
        mounting: { attachTo: 'ceiling' as const, reference: 'top_ref' },
        surfaces: [
          {
            id: 'top_ref',
            label: 'Top',
            position: [0, 0.9, 0] as [number, number, number],
            size: [0.4, 0.4] as [number, number],
          },
        ],
      }
      const ceilingRoot = makeProcedural(
        'procedural-item_ceiling_root_cache',
        'ceiling_broken',
        [0, 0, 0],
        [0, 0, 0],
        ceilingRecipe,
      )
      const preEvaluated = evaluateRecipe(ceilingRoot.recipe)
      const sharedEvalCache = new Map([[ceilingRoot.id, preEvaluated]])
      let ceilingHeightReads = 0
      const brokenCeiling = Object.defineProperty(
        {
          id: 'ceiling_broken',
          object: 'node',
          type: 'ceiling',
          parentId: level.id,
          visible: true,
          polygon: [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
          ],
          holes: [],
          children: [ceilingRoot.id],
        },
        'height',
        {
          enumerable: true,
          get() {
            if (++ceilingHeightReads > 1) throw new Error('broken ceiling getter')
            return 2.8
          },
        },
      ) as unknown as AnyNode
      expect(
        resolveSupportRootElevation(
          ceilingRoot,
          { [level.id]: level, ceiling_broken: brokenCeiling, [ceilingRoot.id]: ceilingRoot },
          sharedEvalCache,
        ),
      ).toBeUndefined()
      expect(sharedEvalCache.get(ceilingRoot.id)).toBe(preEvaluated)

      // 12. Missing non-level hosts (wall, ceiling, item, procedural-item) and wallId refs
      // fail closed instead of synthesizing a fake level for host-local coordinates.
      const emptyById = new Map<string, AnyNode>()
      for (const missingHostId of [
        'wall_missing',
        'ceiling_missing',
        'item_missing',
        'procedural-item_missing',
      ]) {
        expect(itemLevelPose({ ...lowTable, parentId: missingHostId }, emptyById)).toBeNull()
        expect(
          proceduralItemLevelPose({ ...cubeOverDoor, parentId: missingHostId }, emptyById),
        ).toBeNull()
        expect(
          resolveProceduralLevelFrame3D({ ...highTiltedCube, parentId: missingHostId }, emptyById),
        ).toBeNull()
      }
      expect(
        itemLevelPose({ ...lowTable, parentId: level.id, wallId: 'wall_missing' }, baseById),
      ).toBeNull()
      expect(itemLevelPose({ ...lowTable, parentId: 'level_missing' }, emptyById)).not.toBeNull()
    })

    test('face-hosted roof/block heights, upright f-top chairs, tilted-host catalog items, missing ceilings, and numeric raw categories behave consistently', () => {
      // 1. Elevated roof-segment face (6.00 m) and block face (7.20 m) items clear furniture and
      // 2.10 m doors below, while low-mounted face obstructions at 0.50 m remain detected.
      const level = LevelNode.parse({ id: 'level_face_rev', name: 'G', level: 0, height: 3 })
      const wallRoof = WallNode.parse({
        id: 'wall_face_roof',
        parentId: level.id,
        start: [-2, 0],
        end: [2, 0],
        height: 2.5,
        thickness: 0.2,
      })
      const doorRoof = DoorNode.parse({
        id: 'door_face_roof',
        parentId: wallRoof.id,
        wallId: wallRoof.id,
        position: [1.0, 1.05, 0],
        width: 0.9,
        height: 2.1,
      })
      const tableRoof = ItemNode.parse(
        item('item_face_roof_tbl', [1.2, 0, 0.2], [0.8, 0.75, 0.8], 'Table', 0, level.id),
      )
      const roofHigh = RoofNode.parse({
        id: 'roof_high',
        parentId: level.id,
        position: [0, 6.0, -2],
        rotation: 0,
      })
      const segHigh = RoofSegmentNode.parse({
        id: 'rseg_high',
        parentId: roofHigh.id,
        position: [0, 0, 0],
        width: 6,
        depth: 4,
        wallHeight: 2.5,
        wallThickness: 0.2,
      })
      const roofSconceDoor = ItemNode.parse({
        id: 'item_roof_sconce_door',
        parentId: segHigh.id,
        roofSegmentId: segHigh.id,
        roofFace: 'front',
        side: 'front',
        position: [2.0, 0, 0],
        rotation: [0, 0, 0],
        asset: {
          id: 'sconce',
          name: 'Sconce',
          category: 'lighting',
          thumbnail: '',
          src: 'asset://sconce',
          dimensions: [0.8, 0.4, 0.4],
          attachTo: 'wall-side',
        },
      })
      const roofSconceTable = ItemNode.parse({
        ...roofSconceDoor,
        id: 'item_roof_sconce_tbl',
        position: [4.2, 0, 0],
      })
      const highRoofNodes: AnyNode[] = [
        level,
        wallRoof,
        doorRoof,
        tableRoof,
        roofHigh,
        segHigh,
        roofSconceDoor,
        roofSconceTable,
      ]
      expect(findItemItemCollisions({ nodes: highRoofNodes })).toHaveLength(0)
      expect(findBlockedDoors({ nodes: highRoofNodes })).toHaveLength(0)
      expect(findBlockedDoorsDirect({ nodes: highRoofNodes })).toHaveLength(0)
      expect(
        verifyScene(
          Object.fromEntries(highRoofNodes.map((n) => [n.id, n])),
          {},
          { activeLevelId: level.id },
        ).result.issues.filter((i) => i.type === 'item_overlap' || i.type === 'door_blocked'),
      ).toHaveLength(0)

      const lowRoofNodes: AnyNode[] = [
        level,
        wallRoof,
        doorRoof,
        tableRoof,
        { ...roofHigh, position: [0, 0, -2] },
        segHigh,
        { ...roofSconceDoor, position: [2.0, 0.5, 0] },
        { ...roofSconceTable, position: [4.2, 0.5, 0] },
      ]
      expect(findItemItemCollisions({ nodes: lowRoofNodes })).toHaveLength(1)
      expect(findBlockedDoors({ nodes: lowRoofNodes })).toHaveLength(1)

      const wallBlock = WallNode.parse({
        id: 'wall_face_block',
        parentId: level.id,
        start: [-2, 1],
        end: [2, 1],
        height: 2.5,
        thickness: 0.2,
      })
      const doorBlock = DoorNode.parse({
        id: 'door_face_block',
        parentId: wallBlock.id,
        wallId: wallBlock.id,
        position: [1.0, 1.05, 0],
        width: 0.9,
        height: 2.1,
      })
      const tableBlock = ItemNode.parse(
        item('item_face_block_tbl', [1.2, 0, 1.0], [0.8, 0.75, 0.8], 'Table', 0, level.id),
      )
      const blockHigh = BlockNode.parse({
        id: 'block_high',
        parentId: level.id,
        position: [0, 6.0, 0],
        topology: createBoxBlockTopology(4, 2.4, 2),
      })
      const blockSconceDoor = ItemNode.parse({
        id: 'item_block_sconce_door',
        parentId: blockHigh.id,
        blockFaceId: 'f-back',
        position: [-1.0, 0, 0],
        rotation: [0, 0, 0],
        asset: {
          id: 'sconce',
          name: 'Sconce',
          category: 'lighting',
          thumbnail: '',
          src: 'asset://sconce',
          dimensions: [0.8, 0.4, 0.4],
          attachTo: 'wall-side',
        },
      })
      const blockSconceTable = ItemNode.parse({
        ...blockSconceDoor,
        id: 'item_block_sconce_tbl',
        position: [1.2, 0, 0],
      })
      const highBlockNodes: AnyNode[] = [
        level,
        wallBlock,
        doorBlock,
        tableBlock,
        blockHigh,
        blockSconceDoor,
        blockSconceTable,
      ]
      expect(findItemItemCollisions({ nodes: highBlockNodes })).toHaveLength(0)
      expect(findBlockedDoors({ nodes: highBlockNodes })).toHaveLength(0)
      expect(findBlockedDoorsDirect({ nodes: highBlockNodes })).toHaveLength(0)
      expect(
        verifyScene(
          Object.fromEntries(highBlockNodes.map((n) => [n.id, n])),
          {},
          { activeLevelId: level.id },
        ).result.issues.filter((i) => i.type === 'item_overlap' || i.type === 'door_blocked'),
      ).toHaveLength(0)

      const lowBlockNodes: AnyNode[] = [
        level,
        wallBlock,
        doorBlock,
        tableBlock,
        { ...blockHigh, position: [0, -0.7, 0] },
        blockSconceDoor,
        blockSconceTable,
      ]
      expect(findItemItemCollisions({ nodes: lowBlockNodes })).toHaveLength(1)
      expect(findBlockedDoors({ nodes: lowBlockNodes })).toHaveLength(1)

      // 1b. Slightly tilted catalog items (X rotation = 0.10 rad) on high roof (6.00 m) and block
      // (7.20 m) faces derive 3D corner Y extremes and keep 0 overlaps / 0 blocked doors, while
      // low tilted variants are still caught.
      const tiltedHighRoofNodes: AnyNode[] = [
        level,
        wallRoof,
        doorRoof,
        tableRoof,
        roofHigh,
        segHigh,
        { ...roofSconceDoor, rotation: [0.1, 0, 0] },
        { ...roofSconceTable, rotation: [0.1, 0, 0] },
      ]
      expect(findItemItemCollisions({ nodes: tiltedHighRoofNodes })).toHaveLength(0)
      expect(findBlockedDoors({ nodes: tiltedHighRoofNodes })).toHaveLength(0)
      expect(findBlockedDoorsDirect({ nodes: tiltedHighRoofNodes })).toHaveLength(0)
      expect(
        verifyScene(
          Object.fromEntries(tiltedHighRoofNodes.map((n) => [n.id, n])),
          {},
          { activeLevelId: level.id },
        ).result.issues.filter((i) => i.type === 'item_overlap' || i.type === 'door_blocked'),
      ).toHaveLength(0)

      const tiltedLowRoofNodes: AnyNode[] = [
        level,
        wallRoof,
        doorRoof,
        tableRoof,
        { ...roofHigh, position: [0, 0, -2] },
        segHigh,
        { ...roofSconceDoor, position: [2.0, 0.5, 0], rotation: [0.1, 0, 0] },
        { ...roofSconceTable, position: [4.2, 0.5, 0], rotation: [0.1, 0, 0] },
      ]
      expect(findItemItemCollisions({ nodes: tiltedLowRoofNodes })).toHaveLength(1)
      expect(findBlockedDoors({ nodes: tiltedLowRoofNodes })).toHaveLength(1)

      const tiltedHighBlockNodes: AnyNode[] = [
        level,
        wallBlock,
        doorBlock,
        tableBlock,
        blockHigh,
        { ...blockSconceDoor, rotation: [0.1, 0, 0] },
        { ...blockSconceTable, rotation: [0.1, 0, 0] },
      ]
      expect(findItemItemCollisions({ nodes: tiltedHighBlockNodes })).toHaveLength(0)
      expect(findBlockedDoors({ nodes: tiltedHighBlockNodes })).toHaveLength(0)
      expect(findBlockedDoorsDirect({ nodes: tiltedHighBlockNodes })).toHaveLength(0)
      expect(
        verifyScene(
          Object.fromEntries(tiltedHighBlockNodes.map((n) => [n.id, n])),
          {},
          { activeLevelId: level.id },
        ).result.issues.filter((i) => i.type === 'item_overlap' || i.type === 'door_blocked'),
      ).toHaveLength(0)

      const tiltedLowBlockNodes: AnyNode[] = [
        level,
        wallBlock,
        doorBlock,
        tableBlock,
        { ...blockHigh, position: [0, -0.7, 0] },
        { ...blockSconceDoor, rotation: [0.1, 0, 0] },
        { ...blockSconceTable, rotation: [0.1, 0, 0] },
      ]
      expect(findItemItemCollisions({ nodes: tiltedLowBlockNodes })).toHaveLength(1)
      expect(findBlockedDoors({ nodes: tiltedLowBlockNodes })).toHaveLength(1)

      // P3: Raw BlockNode records with null topology entries (`faces: [null]` or `vertices: [null]`)
      // and an `f-top` child fail closed without throwing in footprints or collisions.
      const validTopo = createBoxBlockTopology(2, 0.5, 2)
      for (const badTopology of [
        { vertices: [null], edges: [], faces: validTopo.faces },
        { vertices: validTopo.vertices, edges: [], faces: [null] },
        { vertices: [null], edges: [], faces: [null] },
      ]) {
        const rawBadBlock = {
          ...blockHigh,
          id: 'block_raw_null_topo',
          topology: badTopology,
        } as unknown as AnyNode
        const rawTopChild = ItemNode.parse({
          ...blockSconceTable,
          id: 'item_on_raw_bad_block',
          parentId: 'block_raw_null_topo',
          blockFaceId: 'f-top',
        })
        const rawNodes: AnyNode[] = [level, tableBlock, rawBadBlock, rawTopChild]
        expect(collectOccupiedFootprints(rawNodes)).toHaveLength(1)
        expect(findItemItemCollisions({ nodes: rawNodes })).toEqual([])
      }

      // 2. Upright furniture on horizontal block face f-top (0.20 m platform) retains both
      // footprints and overlap in verifyScene while resolving its elevated height cleanly.
      const platform = BlockNode.parse({
        id: 'block_platform',
        parentId: level.id,
        position: [0, 0, 0],
        topology: createBoxBlockTopology(2, 0.2, 2),
      })
      const chairA = ItemNode.parse({
        id: 'item_plat_chair_a',
        parentId: platform.id,
        blockFaceId: 'f-top',
        position: [-0.1, 0, 0],
        rotation: [Math.PI / 2, 0, 0],
        asset: {
          id: 'chair',
          name: 'Chair',
          category: 'chairs',
          thumbnail: '',
          src: 'asset://chair',
          dimensions: [0.5, 0.8, 0.5],
        },
      })
      const chairB = ItemNode.parse({
        ...chairA,
        id: 'item_plat_chair_b',
        position: [0.1, 0, 0],
      })
      const ceilingAbove = CeilingNode.parse({
        id: 'ceiling_plat',
        parentId: level.id,
        polygon: [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ],
      })
      const pendantAbove = authoredItem('item_plat_pendant', ceilingAbove.id, {
        name: 'Pendant',
        category: 'lighting',
        size: [0.4, 0.3, 0.4],
      })
      pendantAbove.asset.attachTo = 'ceiling'
      pendantAbove.source!.manifest.bounds.min[1] = -0.3
      pendantAbove.source!.manifest.bounds.max[1] = 0
      const platformNodes: AnyNode[] = [level, platform, chairA, chairB, ceilingAbove, pendantAbove]
      expect(collectOccupiedFootprints([level, platform, chairA, chairB])).toHaveLength(2)
      const platformHits = findItemItemCollisions({ nodes: platformNodes })
      expect(platformHits).toHaveLength(1)
      expect([platformHits[0]!.aId, platformHits[0]!.bId].sort()).toEqual([chairA.id, chairB.id])
      expect(
        verifyScene(
          Object.fromEntries(platformNodes.map((n) => [n.id, n])),
          {},
          { activeLevelId: level.id },
        ).result.issues.filter((i) => i.type === 'item_overlap'),
      ).toHaveLength(1)

      // 3. Catalog item on a tilted host projects its 3D bounds and catches a 0.04 m penetration.
      const tiltedTray = ItemNode.parse(
        item('item_tilted_tray', [0, 0.5, 0], [1.0, 0.04, 1.0], 'Tray', 0, level.id),
      )
      tiltedTray.rotation = [0.1, 0, 0]
      const cupOnTray = ItemNode.parse(
        item('item_tilted_cup', [0, 0.04, 0.45], [0.1, 0.45, 0.1], 'Cup', 0, tiltedTray.id),
      )
      const nearObstacle = ItemNode.parse(
        item('item_near_obs', [0, 0, 1.0], [0.6, 1.2, 0.99], 'Cabinet', 0, level.id),
      )
      const tiltedHits = findItemItemCollisions({
        nodes: [level, tiltedTray, cupOnTray, nearObstacle],
      })
      expect(
        tiltedHits.some(
          (h) =>
            (h.aId === cupOnTray.id && h.bId === nearObstacle.id) ||
            (h.aId === nearObstacle.id && h.bId === cupOnTray.id),
        ),
      ).toBe(true)

      // 4. Ceiling-attached item whose ceiling is missing does not falsely block doors across
      // storeys, keeps unscoped item pairs (2), returns 0 on scoped calls, and rejects slab_/zone_.
      const levelUpper = LevelNode.parse({ id: 'level_face_rev_1', name: '1', level: 1, height: 3 })
      const wallUpper = WallNode.parse({
        id: 'wall_upper',
        parentId: levelUpper.id,
        start: [-2, 0],
        end: [2, 0],
        height: 2.5,
      })
      const doorUpper = DoorNode.parse({
        id: 'door_upper',
        parentId: wallUpper.id,
        wallId: wallUpper.id,
        position: [1.0, 1.05, 0],
        width: 0.9,
        height: 2.1,
      })
      const tableUpper = ItemNode.parse(
        item('item_upper_tbl', [1.2, 0, 0.2], [0.8, 0.75, 0.8], 'Table', 0, levelUpper.id),
      )
      const missingCeilingPendant = ItemNode.parse({
        id: 'item_missing_ceil_pendant',
        parentId: 'ceiling_missing',
        position: [0.1, 0, 0.2],
        rotation: [0, 0, 0],
        asset: {
          id: 'pendant',
          name: 'Pendant',
          category: 'lighting',
          thumbnail: '',
          src: 'asset://pendant',
          dimensions: [2.4, 0.4, 0.8],
          attachTo: 'ceiling',
        },
      })
      const twoStoreyNodes: AnyNode[] = [
        level,
        levelUpper,
        wallRoof,
        doorRoof,
        tableRoof,
        wallUpper,
        doorUpper,
        tableUpper,
        missingCeilingPendant,
      ]
      expect(findBlockedDoors({ nodes: twoStoreyNodes })).toHaveLength(0)
      expect(findBlockedDoorsDirect({ nodes: twoStoreyNodes })).toHaveLength(0)
      expect(
        findItemItemCollisions({ nodes: twoStoreyNodes }).filter(
          (c) => c.aId === missingCeilingPendant.id || c.bId === missingCeilingPendant.id,
        ),
      ).toHaveLength(2)
      expect(findItemItemCollisions({ nodes: twoStoreyNodes, levelId: level.id })).toHaveLength(0)
      expect(findBlockedDoors({ nodes: twoStoreyNodes, levelId: level.id })).toHaveLength(0)
      for (const nonCeilingMissing of ['slab_missing', 'zone_missing']) {
        expect(
          itemLevelPose(
            { ...missingCeilingPendant, parentId: nonCeilingMissing },
            new Map<string, AnyNode>(),
          ),
        ).toBeNull()
      }

      // 5. Raw procedural-item record with numeric classification.category = 42 does not throw.
      const rawNumericCategory = {
        object: 'node',
        id: 'procedural-item_raw_cat_42',
        type: 'procedural-item',
        parentId: level.id,
        visible: true,
        metadata: {},
        children: [],
        attachments: {},
        position: [5, 0, 5],
        rotation: [0, 0, 0],
        parameters: {},
        slots: {},
        recipe: {
          version: 1,
          name: 'Raw cube',
          description: 'Raw numeric category test.',
          classification: { category: 42 },
          parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
          constraints: [],
          slots: [{ id: 'body', label: 'Body', finish: 'metal', color: '#ffffff' }],
          parts: [
            {
              id: 'p',
              label: 'P',
              count: 1,
              shapes: [
                {
                  id: 's',
                  primitive: 'box',
                  slot: 'body',
                  size: [0.5, 0.5, 0.5],
                  position: [0, 0.25, 0],
                },
              ],
            },
          ],
        },
      } as unknown as AnyNode
      expect(() => collectOccupiedFootprints([level, rawNumericCategory])).not.toThrow()
      expect(findItemItemCollisions({ nodes: [level, rawNumericCategory] })).toEqual([])
      expect(findBlockedDoors({ nodes: [level, wallRoof, doorRoof, rawNumericCategory] })).toEqual(
        [],
      )
    })

    test('hardens malformed block hosts, source-backed rug underlays, NaN gaps, huge lateral spans, subnormal AABB clipping, and unstored evalCache overrides', () => {
      const level = LevelNode.parse({ id: 'level_audit_fix', name: 'G', level: 0, elevation: 0 })
      const slab = SlabNode.parse({
        id: 'slab_audit_fix',
        parentId: level.id,
        elevation: 0.4,
        polygon: [
          [-5, -5],
          [5, -5],
          [5, 5],
          [-5, 5],
        ],
      })

      // B1: Malformed BlockNode topology / position / rotation never throws or returns finite lift on NaN footprints.
      const brokenTopoBlock = {
        ...BlockNode.parse({
          id: 'block_broken_topo',
          parentId: level.id,
          position: [0, 0, 0],
          topology: createBoxBlockTopology(1, 1, 1),
        }),
        topology: undefined,
      } as unknown as BlockNode
      const itemOnBrokenBlock = ItemNode.parse({
        id: 'item_on_broken_block',
        parentId: brokenTopoBlock.id,
        blockFaceId: 'f-top',
        position: [0, 0, 0],
        asset: {
          id: 'vase',
          name: 'Vase',
          category: 'decor',
          thumbnail: '',
          src: 'asset://vase',
          dimensions: [0.3, 0.4, 0.3],
        },
      })
      const brokenById = new Map<string, AnyNode>([
        [level.id, level],
        [slab.id, slab],
        [brokenTopoBlock.id, brokenTopoBlock],
        [itemOnBrokenBlock.id, itemOnBrokenBlock],
      ])
      expect(() => itemLevelPose(itemOnBrokenBlock, brokenById)).not.toThrow()
      expect(itemLevelPose(itemOnBrokenBlock, brokenById)).toBeNull()
      expect(itemPlanAabbInLevel(itemOnBrokenBlock, brokenById)).toBeNull()

      const badRotBlock = {
        ...BlockNode.parse({
          id: 'block_bad_rot',
          parentId: level.id,
          supportSlabId: slab.id,
          position: [0, 0, 0],
          topology: createBoxBlockTopology(1, 1, 1),
        }),
        rotation: undefined,
      } as unknown as BlockNode
      const itemOnBadRotBlock = ItemNode.parse({
        ...itemOnBrokenBlock,
        id: 'item_on_bad_rot_block',
        parentId: badRotBlock.id,
      })
      expect(
        resolveSupportRootElevation(itemOnBadRotBlock, {
          [level.id]: level,
          [slab.id]: slab,
          [badRotBlock.id]: badRotBlock,
          [itemOnBadRotBlock.id]: itemOnBadRotBlock,
        }),
      ).toBeUndefined()

      // B2 & C1: isFloorUnderlay checks face refs + source manifest asset transforms, and furniture-kind folds hyphens.
      const baseRug = ItemNode.parse({
        id: 'item_rug_guard',
        parentId: level.id,
        position: [0, 0, 0],
        asset: {
          id: 'rug_1',
          name: 'Wool Rug',
          category: 'rug',
          thumbnail: '',
          src: 'asset://rug',
          dimensions: [2, 0.015, 2],
        },
      })
      expect(isFloorUnderlay({ ...baseRug, blockFaceId: 'f-top' })).toBe(false)
      expect(isFloorUnderlay({ ...baseRug, roofSegmentId: 'rseg_1' })).toBe(false)
      const tallScaledSourceRug = {
        ...baseRug,
        asset: { ...baseRug.asset, scale: [1, 100, 1] as [number, number, number] },
        source: {
          code: '',
          manifest: { bounds: { min: [-1, 0, -1], max: [1, 0.015, 1] } },
        },
      } as unknown as ItemNode
      expect(isFloorUnderlay(tallScaledSourceRug)).toBe(false)
      const malformedBoundsRug = {
        ...baseRug,
        source: { code: '', manifest: { bounds: {} } },
      } as unknown as ItemNode
      expect(() => isFloorUnderlay(malformedBoundsRug)).not.toThrow()
      expect(isFloorUnderlay(malformedBoundsRug)).toBe(false)

      expect(furnitureKind({ id: 'arm-chair-01', name: 'Arm-Chair' })).toBe('free')
      expect(furnitureKind({ id: 'night-stand-01', name: 'Night-Stand' })).toBe('wall')
      expect(wallBoundWord({ id: 'night-stand-01', name: 'Night-Stand' })).toBe('night stand')
      expect(anchorOf({ id: 'arm-chair-01', name: 'Arm-Chair' })).toBe('sofa|couch')

      // B4 & C2: lateralSteps terminates on extreme IEEE-754 finite ranges; NaN gaps sanitize to defaults.
      const extremeSteps = lateralSteps(-1e17, 1e17)
      expect(extremeSteps[0]).toBe(0)
      expect(extremeSteps.length).toBeLessThanOrEqual(5_005)
      const nearA = ItemNode.parse({
        ...itemOnBrokenBlock,
        id: 'item_near_a',
        parentId: level.id,
        blockFaceId: undefined,
        position: [0, 0, 0],
      })
      const nearB = ItemNode.parse({
        ...nearA,
        id: 'item_near_b',
        position: [0.34, 0, 0], // 0.04 m gap (< DEFAULT_ITEM_GAP 0.08 m)
      })
      expect(
        findItemItemCollisions({ nodes: [level, nearA, nearB], gap: Number.NaN }),
      ).toHaveLength(1)
      expect(
        classifyPlacement({
          aabb: { minX: 0.19, maxX: 0.49, minZ: -0.15, maxZ: 0.15 },
          doorKeepouts: [],
          occupied: [{ minX: -0.15, maxX: 0.15, minZ: -0.15, maxZ: 0.15 }],
          itemGap: Number.NaN,
          doorGap: Number.NaN,
          padding: Number.NaN,
        }),
      ).toBe('overlaps_item')

      // O3: clipPolygonToAabb clamps subnormal grazing intersections without NaN.
      const subnormalClipped = clipPolygonToAabb(
        [
          [-5e-324, 0],
          [0, 1],
          [0.5, 2],
          [0.5, 0],
        ],
        1e-12,
        1,
        0,
        1,
      )
      expect(subnormalClipped.length).toBeGreaterThanOrEqual(3)
      expect(subnormalClipped.every((pt) => pt.every(Number.isFinite))).toBe(true)

      // O4: floorFinishTopAt returns null rather than NaN when manifest.bounds.max[1] is NaN.
      const nanFloorSlab = {
        ...slab,
        id: 'slab_nan_script',
        plateRole: undefined,
        surfaceScript: {
          code: '',
          inputs: 'k',
          manifest: { bounds: { min: [0, 0, 0], max: [1, Number.NaN, 1] } },
        },
      } as unknown as SlabNode
      expect(
        floorFinishTopAt(
          { [level.id]: level, [nanFloorSlab.id]: nanFloorSlab },
          level.id,
          nanFloorSlab.id,
          0,
          0,
        ),
      ).toBeNull()
      const emptyBoundsFloorSlab = {
        ...nanFloorSlab,
        id: 'slab_empty_bounds_script',
        surfaceScript: { code: '', inputs: 'k', manifest: { bounds: {} } },
      } as unknown as SlabNode
      expect(() =>
        floorFinishTopAt(
          { [level.id]: level, [emptyBoundsFloorSlab.id]: emptyBoundsFloorSlab },
          level.id,
          emptyBoundsFloorSlab.id,
          0,
          0,
        ),
      ).not.toThrow()
      expect(
        floorFinishTopAt(
          { [level.id]: level, [emptyBoundsFloorSlab.id]: emptyBoundsFloorSlab },
          level.id,
          emptyBoundsFloorSlab.id,
          0,
          0,
        ),
      ).toBeNull()

      // O1 & O6: unstored candidate in supportAwareProceduralHeightRange does not pollute evalCache,
      // and attached child with unproven attachment does not flag clearance gap against its own host.
      const shelfHost = makeProcedural('procedural-item_host_gap', level.id, [0, 0, 0])
      const evalCache = new Map<string, ReturnType<typeof evaluateRecipe> | null>()
      const unstoredDraft = makeProcedural('procedural-item_unstored_draft', level.id, [1, 0, 1])
      expect(
        supportAwareProceduralHeightRange(unstoredDraft, new Map([[level.id, level]]), {
          nodes: { [level.id]: level },
          evalCache,
        }),
      ).not.toBeNull()
      expect(evalCache.has(unstoredDraft.id)).toBe(false)

      const childWithMissingSurface = ItemNode.parse({
        ...nearA,
        id: 'item_attached_unproven',
        parentId: shelfHost.id,
        position: [0.68, 0, 0], // 0.03 m outside [ -0.5, 0.5 ] host box (< 0.08 m gap, non-overlapping)
      })
      const hostWithMissingSurface: ProceduralItemNode = {
        ...shelfHost,
        children: [childWithMissingSurface.id],
        attachments: { [childWithMissingSurface.id]: 'nonexistent_surface' },
      }
      expect(
        findItemItemCollisions({
          nodes: [level, hostWithMissingSurface, childWithMissingSurface],
        }),
      ).toEqual([])
      const flushChildWithMissingSurface = ItemNode.parse({
        ...childWithMissingSurface,
        position: [0.65, 0, 0], // 0.00 m flush contact with [-0.5, 0.5] host box
      })
      expect(
        findItemItemCollisions({
          nodes: [level, hostWithMissingSurface, flushChildWithMissingSurface],
        }),
      ).toEqual([])

      // Candidate overrides passed to supportAwareItemHeightRange / supportAwareProceduralHeightRange are preserved
      // instead of being overwritten by the stale stored node in byId.
      const storedItem = ItemNode.parse({
        ...nearA,
        id: 'item_override_candidate',
        parentId: level.id,
        position: [0, 0, 0],
      })
      const storedProc = makeProcedural('procedural-item_override_candidate', level.id, [0, 0, 0])
      const candidateById = new Map<string, AnyNode>([
        [level.id, level],
        [storedItem.id, storedItem],
        [storedProc.id, storedProc],
      ])
      const liftedItemCandidate: ItemNode = { ...storedItem, position: [0, 1.5, 0] }
      const liftedProcCandidate: ProceduralItemNode = { ...storedProc, position: [0, 1.8, 0] }
      expect(supportAwareItemHeightRange(liftedItemCandidate, candidateById)?.min).toBeCloseTo(
        supportAwareItemHeightRange(storedItem, candidateById)!.min + 1.5,
        6,
      )
      expect(
        supportAwareProceduralHeightRange(liftedProcCandidate, candidateById)?.min,
      ).toBeCloseTo(supportAwareProceduralHeightRange(storedProc, candidateById)!.min + 1.8, 6)

      // itemHosts resolves children-only parent relationships when child.parentId is omitted.
      const legacyLamp = { ...nearA, id: 'item_legacy_lamp', parentId: null } as unknown as ItemNode
      const legacyDesk = ItemNode.parse({
        ...nearA,
        id: 'item_legacy_desk',
        parentId: level.id,
        children: [legacyLamp.id],
      })
      const legacyById = new Map<string, AnyNode>([
        [level.id, level],
        [legacyDesk.id, legacyDesk],
        [legacyLamp.id, legacyLamp],
      ])
      expect([...itemHosts(legacyLamp, legacyById)]).toEqual([legacyDesk.id])
      const detachedLampCandidate: ItemNode = { ...storedItem, parentId: null }
      const deskHost = ItemNode.parse({
        ...nearA,
        id: 'item_desk_host',
        parentId: level.id,
        children: [storedItem.id],
      })
      const hostedStoredItem: ItemNode = { ...storedItem, parentId: deskHost.id }
      const detachById = new Map<string, AnyNode>([
        [level.id, level],
        [deskHost.id, deskHost],
        [hostedStoredItem.id, hostedStoredItem],
      ])
      expect([...itemHosts(detachedLampCandidate, detachById)]).toEqual([])
      expect(supportAwareItemHeightRange(detachedLampCandidate, detachById)).toBeNull()

      // Indirect grandchild on a tray attached to a procedural host does not inherit the tray's named surface waiver.
      const bookcaseRecipe = parseRecipe({
        version: 1,
        name: 'Bookcase With Mid Bay',
        description: 'Shelf bay at y=0.50 with side panel at x=0.45..0.50 rising to y=1.50.',
        classification: { category: 'storage', functionTags: ['shelf'], tags: ['bookcase'] },
        surfaces: [
          {
            id: 'bay_1',
            label: 'Bay 1',
            position: [0, 0.5, 0],
            size: [0.8, 0.4],
          },
        ],
        parameters: [{ id: 'u', label: 'U', default: 1, min: 1, max: 1, step: 1, unit: 'count' }],
        constraints: [],
        slots: [{ id: 'wood', label: 'Wood', finish: 'wood', color: '#8b5a2b' }],
        parts: [
          {
            id: 'carcass',
            label: 'Carcass',
            count: 1,
            shapes: [
              {
                id: 'base_skirt',
                primitive: 'box',
                slot: 'wood',
                size: [1, 0.04, 0.4],
                position: [0, 0.02, 0],
              },
              {
                id: 'board',
                primitive: 'box',
                slot: 'wood',
                size: [1, 0.04, 0.4],
                position: [0, 0.48, 0],
              },
              {
                id: 'top_cap',
                primitive: 'box',
                slot: 'wood',
                size: [1, 0.04, 0.4],
                position: [0, 1.48, 0],
              },
            ],
          },
        ],
      })
      const bookcaseHost = ProceduralItemNode.parse({
        id: 'procedural-item_bookcase_grandchild',
        parentId: level.id,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        recipe: bookcaseRecipe,
        parameters: {},
        children: ['item_tray_mid'],
        attachments: { item_tray_mid: 'bay_1' },
      })
      const trayMid = ItemNode.parse({
        ...nearA,
        id: 'item_tray_mid',
        parentId: bookcaseHost.id,
        position: [0, 0, 0],
        children: ['item_mug_grandchild'],
        asset: { ...nearA.asset, dimensions: [0.3, 0.05, 0.3] },
      })
      const overhangingLowGrandchild = ItemNode.parse({
        ...nearA,
        id: 'item_mug_grandchild',
        parentId: trayMid.id,
        position: [0.63, -0.25, 0], // hangs below bay_1 and sits 0.03 m (< 0.08 m gap) beside bookcase [-0.5, 0.5]
        asset: { ...nearA.asset, dimensions: [0.2, 0.2, 0.2] },
      })
      const grandCollisions = findItemItemCollisions({
        nodes: [level, bookcaseHost, trayMid, overhangingLowGrandchild],
      })
      expect(
        grandCollisions.some(
          (c) =>
            (c.aId === bookcaseHost.id && c.bId === overhangingLowGrandchild.id) ||
            (c.aId === overhangingLowGrandchild.id && c.bId === bookcaseHost.id),
        ),
      ).toBe(true)

      // Malformed null asset or malformed manifest.bounds in itemNodePlanAabb / itemNodePlanCorners fail closed without throwing.
      expect(
        itemNodePlanAabb({
          ...nearA,
          asset: null,
        } as unknown as AnyNode),
      ).toBeNull()
      expect(
        itemNodePlanCorners({
          ...nearA,
          source: { code: '', inputs: 'x', manifest: { bounds: { min: null, max: null } } },
        } as unknown as ItemNode),
      ).toEqual([])
      const shortOffsetCorners = itemNodePlanCorners({
        ...nearA,
        scale: [1] as unknown as [number, number, number],
        asset: {
          ...nearA.asset,
          scale: [2] as unknown as [number, number, number],
          offset: [0.1] as unknown as [number, number, number],
        },
        source: {
          code: '',
          inputs: 'x',
          manifest: { bounds: { min: [-0.2, 0, -0.2], max: [0.2, 0.5, 0.2] } },
        },
      } as unknown as ItemNode)
      expect(shortOffsetCorners.length).toBe(8)
      expect(shortOffsetCorners.every((c) => c.every(Number.isFinite))).toBe(true)

      // Detached candidate copy (`parentId: null`) passed to itemLevelPose / itemPlanAabbInLevel
      // does not revert to stale `storedSelf.parentId`, and wallFacesOn clamps non-finite/negative thickness.
      const detachedTrayCandidate: ItemNode = {
        ...overhangingLowGrandchild,
        parentId: null,
        position: [4.2, 0, 3.1],
        rotation: [0, 0, 0],
      }
      const hostById = new Map<string, AnyNode>([
        [level.id, level],
        [bookcaseHost.id, bookcaseHost],
        [trayMid.id, trayMid],
        [overhangingLowGrandchild.id, overhangingLowGrandchild],
      ])
      const detachedPose = itemLevelPose(detachedTrayCandidate, hostById)
      expect(detachedPose?.position[0]).toBeCloseTo(4.2, 6)
      expect(detachedPose?.position[2]).toBeCloseTo(3.1, 6)
      const partialById = new Map<string, AnyNode>([[level.id, level]])
      const fullNodesRecord: Record<string, AnyNode> = {
        [level.id]: level,
        [bookcaseHost.id]: bookcaseHost,
        [trayMid.id]: trayMid,
        [overhangingLowGrandchild.id]: overhangingLowGrandchild,
      }
      const detachedPartialMapPose = itemLevelPose(detachedTrayCandidate, partialById, {
        nodes: fullNodesRecord,
      })
      expect(detachedPartialMapPose?.position[0]).toBeCloseTo(4.2, 6)
      expect(detachedPartialMapPose?.position[2]).toBeCloseTo(3.1, 6)
      const detachedTiltedAabb = itemPlanAabbInLevel(
        { ...detachedTrayCandidate, rotation: [0.15, 0, 0] },
        hostById,
      )
      expect(detachedTiltedAabb?.minX).toBeGreaterThan(4.0)
      const detachedTiltedPartialMapAabb = itemPlanAabbInLevel(
        { ...detachedTrayCandidate, rotation: [0.15, 0, 0] },
        partialById,
        { nodes: fullNodesRecord },
      )
      expect(detachedTiltedPartialMapAabb?.minX).toBeGreaterThan(4.0)

      const nanThicknessWall = {
        ...WallNode.parse({
          id: 'wall_nan_thick',
          parentId: level.id,
          start: [0, 0],
          end: [4, 0],
        }),
        thickness: Number.NaN,
      } as unknown as AnyNode
      const negThicknessWall = {
        ...WallNode.parse({
          id: 'wall_neg_thick',
          parentId: level.id,
          start: [0, 4],
          end: [4, 4],
        }),
        thickness: -0.5,
      } as unknown as AnyNode
      const nanEndpointWall = {
        ...WallNode.parse({
          id: 'wall_nan_end',
          parentId: level.id,
          start: [0, 0],
          end: [4, 0],
        }),
        end: [Number.NaN, 0],
      } as unknown as AnyNode
      const faces = wallFacesOn(
        [level, nanThicknessWall, negThicknessWall, nanEndpointWall],
        level.id,
      )
      expect(faces).toHaveLength(2)
      expect(faces.every((f) => Number.isFinite(f.halfThickness) && f.halfThickness >= 0)).toBe(
        true,
      )
      expect(faces[1]?.halfThickness).toBe(0)

      // Children-only wall link hydration in wallFacesOn
      const childOnlyWall = {
        ...WallNode.parse({
          id: 'wall_children_only',
          parentId: null,
          start: [0, 2],
          end: [4, 2],
        }),
        parentId: null,
      } as unknown as AnyNode
      const levelWithChildWall = LevelNode.parse({
        ...level,
        children: ['wall_children_only'],
      })
      expect(wallFacesOn([levelWithChildWall, childOnlyWall], level.id)).toHaveLength(1)

      // Source-backed floor item without ceiling attachTo parented to a ceiling fails closed (null height)
      const ceilingHost = CeilingNode.parse({
        id: 'ceiling_disallowed_floor_item',
        parentId: level.id,
        polygon: [
          [0, 0],
          [6, 0],
          [6, 6],
          [0, 6],
        ],
      })
      const unmountedOnCeiling = ItemNode.parse(
        authoredItem('item_floor_on_ceiling', ceilingHost.id, {
          name: 'Floor Box',
          category: 'furniture',
          size: [0.5, 0.5, 0.5],
        }),
      )
      const disallowedMap = new Map<string, AnyNode>([
        [level.id, level],
        [ceilingHost.id, ceilingHost],
        [unmountedOnCeiling.id, unmountedOnCeiling],
      ])
      expect(supportAwareItemHeightRange(unmountedOnCeiling, disallowedMap)).toBeNull()
      expect(
        itemHeightsInLevel(unmountedOnCeiling, Object.fromEntries(disallowedMap), disallowedMap),
      ).toBeUndefined()

      // Multi-hop children[]-linked host subtree resolves supportAwareItemHeightRange
      const childLinkedTable = {
        ...ItemNode.parse(item('item_child_linked_table', [1, 0, 1], [1, 0.75, 1], 'Table')),
        parentId: null,
      }
      const lampOnChildLinkedTable = ItemNode.parse(
        item(
          'item_lamp_on_child_table',
          [0, 0.75, 0],
          [0.3, 0.4, 0.3],
          'Lamp',
          0,
          childLinkedTable.id,
        ),
      )
      const levelWithTable = LevelNode.parse({
        ...level,
        children: [childLinkedTable.id],
      })
      const childHostMap = new Map<string, AnyNode>([
        [levelWithTable.id, levelWithTable],
        [childLinkedTable.id, childLinkedTable],
        [lampOnChildLinkedTable.id, lampOnChildLinkedTable],
      ])
      const lampHeight = supportAwareItemHeightRange(lampOnChildLinkedTable, childHostMap)
      expect(lampHeight?.levelId).toBe(levelWithTable.id)
      expect(lampHeight?.min).toBeCloseTo(0.75, 5)
      expect(lampHeight?.max).toBeCloseTo(1.15, 5)

      // Non-number tuple string concatenation / wrong-length scale rejected in itemNodePlanCorners & inspectItemPlanFootprint
      const stringOffsetItem = {
        ...unmountedOnCeiling,
        parentId: level.id,
        asset: {
          ...unmountedOnCeiling.asset,
          offset: ['5', 0, '5'] as unknown as [number, number, number],
        },
      }
      expect(itemNodePlanCorners(stringOffsetItem).every((c) => c.every(Number.isFinite))).toBe(
        false,
      )
      expect(itemNodePlanAabb(stringOffsetItem)).toBeNull()
      expect(
        inspectItemPlanFootprint({
          ...unmountedOnCeiling,
          parentId: level.id,
          scale: [1, 1] as unknown as [number, number, number],
        }).ok,
      ).toBe(false)

      // Hyphenated/underscored wall-panels categories match isWallDressing
      expect(
        isWallDressing(
          ItemNode.parse({
            ...item('item_wall_panels_hyphen', [0, 0, 0], [1, 2, 0.05], 'Panels'),
            asset: {
              ...ItemNode.parse(item('item_wall_panels_hyphen', [0, 0, 0], [1, 2, 0.05], 'Panels'))
                .asset,
              category: 'wall-panels',
            },
          }),
        ),
      ).toBe(true)
    })
  })
})
