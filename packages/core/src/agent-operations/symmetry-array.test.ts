import { describe, expect, test } from 'bun:test'
import { isAgentRefusal } from '../agent-tools/refusal'
import {
  type AnyNode,
  BeamNode,
  BuildingNode,
  CeilingNode,
  ColumnNode,
  DoorNode,
  FloorOpeningNode,
  getScaledDimensions,
  ItemNode,
  LevelNode,
  RockNode,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  SlabNode,
  StairNode,
  TerrainBreakNode,
  TreeNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '../schema'
import { applySceneChanges } from './apply-changes'
import { duplicateLevel } from './duplicate-level'
import { AGENT_OPERATIONS } from './index'
import { arrayNodes, mirrorNodes } from './move-duplicate'
import { addRamp } from './ramp'
import type { SceneNodes } from './types'

const ctx = { activeLevelId: 'level_0' }

function signedArea(ring: readonly (readonly [number, number])[]): number {
  let sum = 0
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!
    const b = ring[(i + 1) % ring.length]!
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return sum / 2
}

function forwardXZ(yaw: number): [number, number] {
  return [Math.sin(yaw), Math.cos(yaw)]
}

function refusalCode(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    if (isAgentRefusal(err)) return err.code
    throw err
  }
  throw new Error('Expected refusal')
}

const SCRIPT_HASH = 'a'.repeat(64)
const ARTIFACT_HASH = 'b'.repeat(64)

function richScene(): SceneNodes {
  const site = SiteNode.parse({
    id: 'site_1',
    children: ['building_1', 'tree_1', 'rock_1'],
  })
  const building = BuildingNode.parse({
    id: 'building_1',
    parentId: site.id,
    children: ['level_0', 'level_1'],
  })
  const level0 = LevelNode.parse({
    id: 'level_0',
    parentId: building.id,
    level: 0,
    height: 3,
    children: [
      'wall_1',
      'zone_1',
      'slab_1',
      'ceiling_1',
      'floor-opening_1',
      'item_1',
      'column_1',
      'beam_1',
      'stair_1',
      'plant_1',
    ],
  })
  const level1 = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 1,
    height: 3,
    children: [],
  })
  const wall = WallNode.parse({
    id: 'wall_1',
    parentId: level0.id,
    start: [1, 2],
    end: [7, 2],
    children: ['door_1', 'window_1'],
  })
  const door = DoorNode.parse({
    id: 'door_1',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.05, 0],
    side: 'front',
    hingesSide: 'left',
  })
  const win = WindowNode.parse({
    id: 'window_1',
    parentId: wall.id,
    wallId: wall.id,
    position: [4.5, 1.4, 0],
    side: 'front',
    hingesSide: 'left',
  })
  const zone = ZoneNode.parse({
    id: 'zone_1',
    parentId: level0.id,
    name: 'Wing A',
    polygon: [
      [1, 2],
      [7, 2],
      [7, 6],
      [1, 6],
    ],
    boundaryWallIds: ['wall_1'],
  })
  const slab = SlabNode.parse({
    id: 'slab_1',
    parentId: level0.id,
    polygon: [
      [1, 2],
      [7, 2],
      [7, 6],
      [1, 6],
    ],
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_1',
    parentId: level0.id,
    polygon: [
      [1, 2],
      [7, 2],
      [7, 6],
      [1, 6],
    ],
  })
  const opening = FloorOpeningNode.parse({
    id: 'floor-opening_1',
    parentId: level0.id,
    hostZoneId: zone.id,
    polygon: [
      [2, 3],
      [4, 3],
      [4, 5],
      [2, 5],
    ],
  })
  const item = ItemNode.parse({
    id: 'item_1',
    parentId: level0.id,
    position: [3, 0, 4],
    rotation: [0, Math.PI / 6, 0], // +30 deg
    source: {
      kind: 'script',
      script: SCRIPT_HASH,
      artifact: ARTIFACT_HASH,
      params: {},
      manifest: {
        bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
        triangles: 120,
        slots: [],
      },
    },
    asset: {
      id: 'bench',
      name: 'Bench',
      category: 'seating',
      thumbnail: '/thumb.webp',
      src: '/bench.glb',
      dimensions: [1, 1, 1],
    },
  })
  const col = ColumnNode.parse({
    id: 'column_1',
    parentId: level0.id,
    position: [2, 0, 5],
    rotation: Math.PI / 4,
  })
  const beam = BeamNode.parse({
    id: 'beam_1',
    parentId: level0.id,
    start: [2, 5],
    end: [6, 5],
  })
  const stair = StairNode.parse({
    id: 'stair_1',
    parentId: level0.id,
    position: [5, 0, 3],
    rotation: Math.PI / 3,
  })
  const tree = TreeNode.parse({
    id: 'tree_1',
    parentId: site.id,
    position: [12, 0, 8],
  })
  const rock = RockNode.parse({
    id: 'rock_1',
    parentId: site.id,
    polygon: [
      [10, 4],
      [12, 4],
      [12, 6],
      [10, 6],
    ],
  })

  const all: AnyNode[] = [
    site,
    building,
    level0,
    level1,
    wall,
    door,
    win,
    zone,
    slab,
    ceiling,
    opening,
    item,
    col,
    beam,
    stair,
    tree,
    rock,
  ]
  return Object.fromEntries(all.map((n) => [n.id, n])) as unknown as SceneNodes
}

describe('mirror_nodes', () => {
  test('mirrors walls, openings, polygons (preserving CCW winding), items (preserving source.artifact), columns, beams, stairs, trees, and rocks across x and z', () => {
    const base = richScene()

    // Mirror across x = 0
    const resX = mirrorNodes(
      base,
      {
        ids: [
          'wall_1',
          'zone_1',
          'slab_1',
          'ceiling_1',
          'floor-opening_1',
          'item_1',
          'column_1',
          'beam_1',
          'stair_1',
          'tree_1',
          'rock_1',
        ],
        axis: 'x',
        axisCoord: 0,
      },
      ctx,
    )
    expect(resX.result.ok).toBe(true)
    const afterX = applySceneChanges(base as never, resX.changes) as SceneNodes
    const copyId = (src: string) =>
      (resX.result.copies as Array<{ sourceId: string; copyId: string }>).find(
        (c) => c.sourceId === src,
      )!.copyId

    // Wall reflected & hosted door hingesSide + side flipped & wallId remapped
    const wallX = afterX[copyId('wall_1')] as WallNode
    expect(wallX.start).toEqual([-1, 2])
    expect(wallX.end).toEqual([-7, 2])
    const doorX = Object.values(afterX).find(
      (n) => n.type === 'door' && n.parentId === wallX.id,
    ) as DoorNode
    expect(doorX.wallId).toBe(wallX.id)
    expect(doorX.hingesSide).toBe('right')
    expect(doorX.side).toBe('back')

    // Polygons keep CCW winding (positive signed area)
    for (const id of ['zone_1', 'slab_1', 'ceiling_1', 'floor-opening_1', 'rock_1']) {
      const mirrored = afterX[copyId(id)] as unknown as { polygon: [number, number][] }
      expect(signedArea(mirrored.polygon)).toBeGreaterThan(0)
      expect(mirrored.polygon.every(([x]) => x < 0)).toBe(true)
    }

    // Zone boundaryWallIds & opening hostZoneId remapped
    const zoneX = afterX[copyId('zone_1')] as ZoneNode
    expect(zoneX.boundaryWallIds).toEqual([wallX.id])
    const openingX = afterX[copyId('floor-opening_1')] as FloorOpeningNode
    expect(openingX.hostZoneId).toBe(zoneX.id)

    // Item position, X-mirror yaw (-yaw), signed X scale for handedness, and preserved source.artifact
    const itemX = afterX[copyId('item_1')] as ItemNode
    expect(itemX.position).toEqual([-3, 0, 4])
    expect(itemX.rotation[1]).toBeCloseTo(-Math.PI / 6, 8)
    expect(itemX.scale).toEqual([-1, 1, 1])
    expect(getScaledDimensions(itemX)).toEqual([1, 1, 1])
    const [fx, fz] = forwardXZ(Math.PI / 6)
    const [mfx, mfz] = forwardXZ(itemX.rotation[1])
    expect(mfx).toBeCloseTo(-fx, 8)
    expect(mfz).toBeCloseTo(fz, 8)
    expect(itemX.source?.artifact).toBe(ARTIFACT_HASH)

    // Column, beam, stair, tree
    const colX = afterX[copyId('column_1')] as ColumnNode
    expect(colX.position).toEqual([-2, 0, 5])
    expect(colX.rotation).toBeCloseTo(-Math.PI / 4, 8)
    const beamX = afterX[copyId('beam_1')] as BeamNode
    expect(beamX.start).toEqual([-2, 5])
    expect(beamX.end).toEqual([-6, 5])
    const stairX = afterX[copyId('stair_1')] as StairNode
    expect(stairX.position).toEqual([-5, 0, 3])
    expect(stairX.rotation).toBeCloseTo(-Math.PI / 3, 8)
    const treeX = afterX[copyId('tree_1')] as TreeNode
    expect(treeX.position).toEqual([-12, 0, 8])

    // Z-mirror across z = 5: yaw -> Math.PI - yaw (forward Z flips, forward X preserved)
    const resZ = mirrorNodes(base, { ids: ['item_1', 'column_1'], axis: 'z', axisCoord: 5 }, ctx)
    const afterZ = applySceneChanges(base as never, resZ.changes) as SceneNodes
    const copyIdZ = (src: string) =>
      (resZ.result.copies as Array<{ sourceId: string; copyId: string }>).find(
        (c) => c.sourceId === src,
      )!.copyId
    const itemZ = afterZ[copyIdZ('item_1')] as ItemNode
    expect(itemZ.position).toEqual([3, 0, 6]) // 2*5 - 4 = 6
    expect(itemZ.rotation[1]).toBeCloseTo(Math.PI - Math.PI / 6, 8)
    const [zfx, zfz] = forwardXZ(itemZ.rotation[1])
    expect(zfx).toBeCloseTo(fx, 8)
    expect(zfz).toBeCloseTo(-fz, 8)
  })
})

describe('array_nodes', () => {
  test('generates linear arrays stepped by [dx*i, dz*i] and preserves source.artifact', () => {
    const base = richScene()
    const res = arrayNodes(
      base,
      { ids: ['item_1', 'wall_1'], pattern: 'linear', count: 3, step: [5, 2] },
      ctx,
    )
    expect(res.result.ok).toBe(true)
    expect(res.result.pattern).toBe('linear')
    expect(res.result.count).toBe(3)
    const copies = res.result.copies as Array<{
      sourceId: string
      copyId: string
      stepIndex: number
    }>
    expect(copies).toHaveLength(6)
    const after = applySceneChanges(base as never, res.changes) as SceneNodes

    const itemStep3 = after[
      copies.find((c) => c.sourceId === 'item_1' && c.stepIndex === 3)!.copyId
    ] as ItemNode
    expect(itemStep3.position).toEqual([18, 0, 10]) // [3 + 15, 0, 4 + 6]
    expect(itemStep3.source?.artifact).toBe(ARTIFACT_HASH)

    const wallStep2 = after[
      copies.find((c) => c.sourceId === 'wall_1' && c.stepIndex === 2)!.copyId
    ] as WallNode
    expect(wallStep2.start).toEqual([11, 6])
    expect(wallStep2.end).toEqual([17, 6])
  })

  test('generates polar arrays rotated around center with updated Y rotation', () => {
    const base = richScene()
    const res = arrayNodes(
      base,
      {
        ids: ['column_1', 'item_1'],
        pattern: 'polar',
        count: 3,
        center: [0, 0],
        angleStepDeg: 90,
      },
      ctx,
    )
    const copies = res.result.copies as Array<{
      sourceId: string
      copyId: string
      stepIndex: number
    }>
    const after = applySceneChanges(base as never, res.changes) as SceneNodes

    // Column at [2, 0, 5] rotated +90° around (0, 0): [2*0 + 5*1, -2*1 + 5*0] = [5, -2]
    const col1 = after[
      copies.find((c) => c.sourceId === 'column_1' && c.stepIndex === 1)!.copyId
    ] as ColumnNode
    expect(col1.position[0]).toBeCloseTo(5, 6)
    expect(col1.position[2]).toBeCloseTo(-2, 6)
    expect(col1.rotation).toBeCloseTo(Math.PI / 4 + Math.PI / 2, 6)

    // Item at [3, 0, 4] rotated +180° around (0, 0): [-3, -4]
    const item2 = after[
      copies.find((c) => c.sourceId === 'item_1' && c.stepIndex === 2)!.copyId
    ] as ItemNode
    expect(item2.position[0]).toBeCloseTo(-3, 6)
    expect(item2.position[2]).toBeCloseTo(-4, 6)
    expect(item2.source?.artifact).toBe(ARTIFACT_HASH)
  })

  test('refuses missing step/angle and works through run_batch', () => {
    const base = richScene()
    expect(
      refusalCode(() => arrayNodes(base, { ids: ['item_1'], pattern: 'linear', count: 2 }, ctx)),
    ).toBe('array_step_required')
    expect(
      refusalCode(() => arrayNodes(base, { ids: ['item_1'], pattern: 'polar', count: 2 }, ctx)),
    ).toBe('array_angle_required')

    // Wall-hosted asymmetric item mirrored together with its wall keeps signed X scale handedness
    const hostWall = WallNode.parse({
      id: 'wall_hosted_mirror',
      parentId: 'level_0',
      start: [1, 8],
      end: [5, 8],
      children: ['item_wall_art'],
    })
    const wallArt = ItemNode.parse({
      id: 'item_wall_art',
      parentId: 'wall_hosted_mirror',
      wallId: 'wall_hosted_mirror',
      side: 'front',
      position: [1.5, 1.4, 0.1],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      asset: {
        id: 'sconce',
        name: 'Sconce',
        category: 'lighting',
        thumbnail: '/thumb.webp',
        src: '/sconce.glb',
        dimensions: [0.3, 0.4, 0.2],
      },
    })
    const withHostedArt: SceneNodes = {
      ...base,
      level_0: {
        ...(base.level_0 as LevelNode),
        children: [...(base.level_0 as LevelNode).children, 'wall_hosted_mirror'],
      },
      wall_hosted_mirror: hostWall,
      item_wall_art: wallArt,
    }
    const mirroredWallRes = mirrorNodes(
      withHostedArt,
      { ids: ['wall_hosted_mirror'], axis: 'x', axisCoord: 0 },
      ctx,
    )
    const afterMirroredWall = applySceneChanges(
      withHostedArt as never,
      mirroredWallRes.changes,
    ) as SceneNodes
    const copyWallId = (mirroredWallRes.result.copies as Array<{ copyId: string }>)[0]!.copyId
    const copyArt = Object.values(afterMirroredWall).find(
      (n) => n.type === 'item' && n.parentId === copyWallId,
    ) as ItemNode
    expect(copyArt.side).toBe('back')
    expect(copyArt.scale).toEqual([-1, 1, 1])
    expect(getScaledDimensions(copyArt)).toEqual([0.3, 0.4, 0.2])

    const batch = AGENT_OPERATIONS.run_batch(
      base,
      {
        calls: [
          { tool: 'mirror_nodes', input: { ids: ['column_1'], axis: 'x', axisCoord: 0 } },
          {
            tool: 'array_nodes',
            input: { ids: ['item_1'], pattern: 'linear', count: 2, step: [2, 0] },
          },
        ],
      } as never,
      ctx,
    )
    expect((batch.result as { applied: number }).applied).toBe(2)
  })

  test('refuses linked levels in targetLevelId, refuses standalone roof-segment children, and mirrors parent roof with segment trim', () => {
    const base = richScene()
    const linked = duplicateLevel(base, { levelId: 'level_0', mode: 'linked', count: 1 }, ctx)
    const afterLink = applySceneChanges(base as never, linked.changes) as SceneNodes
    const linkedId = linked.result.newLevelId as string

    expect(
      refusalCode(() =>
        mirrorNodes(
          afterLink,
          { ids: ['column_1'], axis: 'x', axisCoord: 0, targetLevelId: linkedId },
          ctx,
        ),
      ),
    ).toBe('level_is_linked')
    expect(
      refusalCode(() =>
        arrayNodes(
          afterLink,
          {
            ids: ['item_1'],
            pattern: 'linear',
            count: 2,
            step: [2, 0],
            targetLevelId: linkedId,
          },
          ctx,
        ),
      ),
    ).toBe('level_is_linked')

    const roof = RoofNode.parse({
      id: 'roof_sym',
      parentId: 'level_0',
      position: [4, 0, 2],
      rotation: 0,
      children: ['rseg_sym'],
    })
    const seg = RoofSegmentNode.parse({
      id: 'rseg_sym',
      parentId: 'roof_sym',
      position: [1.5, 0, 0.5],
      rotation: Math.PI / 10,
      trim: { left: 1.2, right: 0.3 },
      children: ['item_skylight_sym'],
    })
    const skylight = ItemNode.parse({
      id: 'item_skylight_sym',
      parentId: 'rseg_sym',
      position: [0.8, 0, 0],
      rotation: [0, 0.2, 0],
      asset: {
        id: 'skylight',
        name: 'Skylight',
        category: 'openings',
        thumbnail: '/thumb.webp',
        src: '/skylight.glb',
        dimensions: [1, 0.2, 1],
      },
    })
    const withRoof: SceneNodes = {
      ...base,
      level_0: {
        ...(base.level_0 as LevelNode),
        children: [...(base.level_0 as LevelNode).children, 'roof_sym'],
      },
      roof_sym: roof,
      rseg_sym: seg,
      item_skylight_sym: skylight,
    }

    expect(
      refusalCode(() =>
        arrayNodes(
          withRoof,
          { ids: ['item_skylight_sym'], pattern: 'linear', count: 2, step: [1, 0] },
          ctx,
        ),
      ),
    ).toBe('duplicate_root_invalid')

    const mirroredRoof = mirrorNodes(withRoof, { ids: ['roof_sym'], axis: 'x', axisCoord: 0 }, ctx)
    const afterRoof = applySceneChanges(withRoof as never, mirroredRoof.changes) as SceneNodes
    const copyRoofId = (mirroredRoof.result.copies as Array<{ copyId: string }>)[0]!.copyId
    const copyRoof = afterRoof[copyRoofId] as RoofNode
    const copySeg = afterRoof[copyRoof.children[0]!] as RoofSegmentNode
    expect(copyRoof.position[0]).toBeCloseTo(-4, 6)
    expect(copySeg.position[0]).toBeCloseTo(-1.5, 6)
    expect(copySeg.rotation).toBeCloseTo(-Math.PI / 10, 6)
    expect(copySeg.trim.left).toBeCloseTo(0.3, 6)
    expect(copySeg.trim.right).toBeCloseTo(1.2, 6)
  })

  test('a kind that is not copied is neither mirrored nor arrayed: a ramp, its graded ground, a break', () => {
    const site = SiteNode.parse({
      id: 'site_g',
      terrainVersion: 2,
      polygon: {
        type: 'polygon',
        points: [
          [0, 0],
          [30, 0],
          [30, 30],
          [0, 30],
        ],
      },
    })
    const bare: SceneNodes = { [site.id]: site }
    const ramp = addRamp(
      bare,
      {
        start: [10, 10],
        segments: [{ type: 'line', end: [20, 10] }],
        startHeight: 0,
        endHeight: -1,
      } as never,
      { activeLevelId: null },
    )
    const line = TerrainBreakNode.parse({
      id: 'terrain-break_g',
      parentId: site.id,
      kind: 'retaining',
      line: [
        [2, 25],
        [8, 25],
      ],
      left: 1,
      right: 'ground',
    })
    const nodes = {
      ...(applySceneChanges(bare as never, ramp.changes) as SceneNodes),
      [line.id]: line,
    } as SceneNodes
    const grounded = Object.values(nodes).filter((node) => node!.type !== 'site') as AnyNode[]
    expect(new Set(grounded.map((node) => node.type))).toEqual(
      new Set(['ramp', 'terrain-tile', 'terrain-break']),
    )
    for (const { id, type } of grounded) {
      expect(
        refusalCode(() => mirrorNodes(nodes, { ids: [id], axis: 'z', axisCoord: 15 }, ctx)),
        type,
      ).toBe('duplicate_not_supported')
      expect(
        refusalCode(() =>
          arrayNodes(nodes, { ids: [id], pattern: 'linear', count: 2, step: [0, 6] }, ctx),
        ),
        type,
      ).toBe('duplicate_not_supported')
    }
  })
})
