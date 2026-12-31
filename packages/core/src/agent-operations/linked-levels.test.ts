import { describe, expect, test } from 'bun:test'
import { isAgentRefusal } from '../agent-tools/refusal'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  DoorNode,
  ItemNode,
  LevelNode,
  PipeSegmentNode,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  SlabNode,
  StairNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { getLevelElevations } from '../services/storey'
import { computeSceneBounds3D, sceneMaxOrbitDistance } from '../utils/scene-bounds'
import { applySceneChanges } from './apply-changes'
import { deleteNode } from './delete-node'
import { detachLevelInstance, duplicateLevel } from './duplicate-level'
import { geometryPerfCheckIssues } from './geometry-perf-checks'
import { getLevelSummary, getWalls, getZones } from './level-reads'
import { listLevels } from './list-levels'
import { sceneViewBounds } from './scene-view'
import type { SceneNodes } from './types'
import { verifyScene } from './verify-scene'

const ctx = { activeLevelId: null }

function signedArea2D(ring: readonly (readonly [number, number])[]): number {
  let sum = 0
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!
    const b = ring[(i + 1) % ring.length]!
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return sum / 2
}

function towerBaseScene(storeyHeight = 4): SceneNodes {
  const site = SiteNode.parse({ id: 'site_tower', children: ['building_tower'] })
  const building = BuildingNode.parse({
    id: 'building_tower',
    parentId: site.id,
    children: ['level_p0', 'level_roof'],
  })
  const proto = LevelNode.parse({
    id: 'level_p0',
    parentId: building.id,
    level: 0,
    height: storeyHeight,
    name: 'Typical Floor',
    children: ['wall_s', 'wall_e', 'wall_n', 'wall_w', 'zone_core', 'slab_floor', 'ceiling_main'],
  })
  const roof = LevelNode.parse({
    id: 'level_roof',
    parentId: building.id,
    level: 1,
    height: 1,
    name: 'Roof',
    metadata: { role: 'roof' },
    children: [],
  })
  const wallS = WallNode.parse({
    id: 'wall_s',
    parentId: proto.id,
    start: [0, 0],
    end: [20, 0],
    height: storeyHeight,
    children: ['door_entry'],
  })
  const wallE = WallNode.parse({
    id: 'wall_e',
    parentId: proto.id,
    start: [20, 0],
    end: [20, 12],
    height: storeyHeight,
  })
  const wallN = WallNode.parse({
    id: 'wall_n',
    parentId: proto.id,
    start: [20, 12],
    end: [0, 12],
    height: storeyHeight,
  })
  const wallW = WallNode.parse({
    id: 'wall_w',
    parentId: proto.id,
    start: [0, 12],
    end: [0, 0],
    height: storeyHeight,
  })
  const door = DoorNode.parse({
    id: 'door_entry',
    parentId: wallS.id,
    wallId: wallS.id,
    position: [4, 1.05, 0],
    side: 'front',
    hingesSide: 'left',
  })
  const zone = ZoneNode.parse({
    id: 'zone_core',
    parentId: proto.id,
    name: 'Office',
    polygon: [
      [0, 0],
      [20, 0],
      [20, 12],
      [0, 12],
    ],
  })
  const slab = SlabNode.parse({
    id: 'slab_floor',
    parentId: proto.id,
    polygon: [
      [0, 0],
      [20, 0],
      [20, 12],
      [0, 12],
    ],
  })
  const ceiling = CeilingNode.parse({
    id: 'ceiling_main',
    parentId: proto.id,
    height: storeyHeight - 0.1,
    polygon: [
      [0, 0],
      [20, 0],
      [20, 12],
      [0, 12],
    ],
  })
  const all: AnyNode[] = [
    site,
    building,
    proto,
    roof,
    wallS,
    wallE,
    wallN,
    wallW,
    door,
    zone,
    slab,
    ceiling,
  ]
  return Object.fromEntries(all.map((n) => [n.id, n])) as unknown as SceneNodes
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

describe('linked levels, mega-structure bounds, and copy-on-write detach', () => {
  test('duplicate_level(mode: linked, count: 79) stacks 80 storeys to 320 m, and shifts roof', () => {
    const base = towerBaseScene(4)
    const { result, changes } = duplicateLevel(
      base,
      {
        levelId: 'level_p0',
        mode: 'linked',
        count: 79,
        rotationStepDeg: 2,
        mirrorAxis: 'x',
        mirrorAlternating: true,
        namePrefix: 'Tower Floor',
      },
      ctx,
    )
    expect(result.mode).toBe('linked')
    expect(result.count).toBe(79)
    expect(result.prototypeLevelId).toBe('level_p0')
    expect(result.createdLevelIds).toHaveLength(79)
    expect(result.newLevelId).toBe((result.createdLevelIds as string[])[0])
    expect(result.shiftedLevelIds).toEqual(['level_roof'])
    expect(result.topElevationM).toBe(320)

    const after = applySceneChanges(base as never, changes) as SceneNodes
    const roof = after.level_roof as LevelNode
    expect(roof.level).toBe(80)

    const firstLinked = after[(result.createdLevelIds as string[])[0]!] as LevelNode
    const secondLinked = after[(result.createdLevelIds as string[])[1]!] as LevelNode
    expect(firstLinked.children).toEqual([])
    expect(firstLinked.name).toBe('Tower Floor 1')
    expect(firstLinked.instanceOf).toEqual({
      prototypeLevelId: 'level_p0',
      rotationDeg: 2,
      mirrorAxis: 'x',
    })
    expect(secondLinked.instanceOf).toEqual({
      prototypeLevelId: 'level_p0',
      rotationDeg: 4,
      mirrorAxis: 'none',
    })

    // Elevations stack cumulatively to 320 m (plus 1 m roof = 321 m)
    const elevations = getLevelElevations(after as Record<AnyNodeId, AnyNode>)
    expect(elevations.get(roof.id)?.baseY).toBe(320)

    // Linked level with omitted height still inherits prototype height
    const lastId = (result.createdLevelIds as string[])[78]!
    const withoutHeight: SceneNodes = {
      ...after,
      [lastId]: { ...(after[lastId] as LevelNode), height: undefined },
    }
    expect(
      getLevelElevations(withoutHeight as Record<AnyNodeId, AnyNode>).get(lastId)?.height,
    ).toBe(4)

    // Scene 3D bounds & orbit distance scale to 320+ m tower
    const bounds3d = computeSceneBounds3D(after)
    expect(bounds3d).not.toBeNull()
    expect(bounds3d!.max[1]).toBeGreaterThanOrEqual(320)
    expect(bounds3d!.diameter).toBeGreaterThan(320)
    expect(sceneMaxOrbitDistance(after)).toBeGreaterThan(1000)
    expect(sceneMaxOrbitDistance(after)).toBeLessThanOrEqual(4000)

    // sceneViewBounds frames building, site, and an individual linked floor cleanly
    const buildingBox = sceneViewBounds(after, 'building_tower')
    expect(buildingBox.max[1]).toBeGreaterThanOrEqual(320)
    const siteBox = sceneViewBounds(after, 'site_tower')
    expect(siteBox.max[1]).toBeGreaterThanOrEqual(320)
    const floor50Id = (result.createdLevelIds as string[])[49]!
    const floor50Box = sceneViewBounds(after, floor50Id)
    expect(floor50Box.min[1]).toBe(200)
    expect(floor50Box.max[1]).toBe(204)

    // list_levels and get_level_summary report instanceOf and linkedInstanceCount
    const listed = listLevels(after, {}, ctx).result as {
      levels: Array<{ id: string; instanceOf?: unknown; linkedInstanceCount?: number }>
    }
    const protoEntry = listed.levels.find((l) => l.id === 'level_p0')!
    const linkedEntry = listed.levels.find((l) => l.id === firstLinked.id)!
    expect(protoEntry.linkedInstanceCount).toBe(79)
    expect(linkedEntry.instanceOf).toEqual(firstLinked.instanceOf)

    const summary = getLevelSummary(after, { levelId: firstLinked.id }, ctx).result as {
      instanceOf?: unknown
      prototypeLevelId?: string
      linkedNote?: string
      counts: { walls: number; zones: number }
    }
    expect(summary.prototypeLevelId).toBe('level_p0')
    expect(summary.counts.walls).toBe(4)
    expect(summary.counts.zones).toBe(1)
    expect(summary.linkedNote).toContain('detach_level_instance')

    // verify_scene does not report linked floors as empty_levels
    const verified = verifyScene(after, {}, ctx).result as { emptyLevelIds: string[] }
    expect(verified.emptyLevelIds).not.toContain(firstLinked.id)
    expect(verified.emptyLevelIds).not.toContain(floor50Id)
  })

  test('several floors are copies unless linked is asked for: the view draws no linked storey yet', () => {
    const base = towerBaseScene(4)
    const { result, changes } = duplicateLevel(base, { levelId: 'level_p0', count: 3 }, ctx)
    expect(result.mode).toBe('copy')
    const after = applySceneChanges(base as never, changes) as SceneNodes
    for (const id of result.createdLevelIds as string[]) {
      const level = after[id] as LevelNode
      expect(level.instanceOf).toBeUndefined()
      expect(level.children.length).toBeGreaterThan(0)
    }
    expect(() => duplicateLevel(base, { levelId: 'level_p0', count: 13 }, ctx)).toThrow(
      /Copy fewer at a time/,
    )
  })

  test('chaining linked duplicate on a linked level resolves root prototype and composes transforms without nesting', () => {
    const base = towerBaseScene(3.5)
    const step1 = duplicateLevel(
      base,
      { levelId: 'level_p0', mode: 'linked', count: 1, rotationStepDeg: 90, mirrorAxis: 'x' },
      ctx,
    )
    const after1 = applySceneChanges(base as never, step1.changes) as SceneNodes
    const linked1Id = step1.result.newLevelId as string

    const step2 = duplicateLevel(
      after1,
      { levelId: linked1Id, mode: 'linked', count: 1, rotationStepDeg: 45, mirrorAxis: 'x' },
      ctx,
    )
    const after2 = applySceneChanges(after1 as never, step2.changes) as SceneNodes
    const linked2 = after2[step2.result.newLevelId as string] as LevelNode
    // Outer R(45)*M(x) composed with inner R(90)*M(x) = R(45 - 90)*I = R(315), mirrorAxis: 'none'
    expect(linked2.instanceOf).toEqual({
      prototypeLevelId: 'level_p0',
      rotationDeg: 315,
      mirrorAxis: 'none',
    })
  })

  test('refuses roof levels, cross-building prototypes, and excessive copy counts (>12)', () => {
    const base = towerBaseScene(3.5)
    expect(
      refusalCode(() =>
        duplicateLevel(base, { levelId: 'level_roof', mode: 'linked', count: 1 }, ctx),
      ),
    ).toBe('roof_level_not_linkable')

    expect(
      refusalCode(() =>
        duplicateLevel(base, { levelId: 'level_p0', mode: 'copy', count: 13 }, ctx),
      ),
    ).toBe('copy_count_limit')

    // Cross-building linked level refusal
    const otherBuilding = BuildingNode.parse({ id: 'building_b', children: ['level_bad'] })
    const badLinked = LevelNode.parse({
      id: 'level_bad',
      parentId: otherBuilding.id,
      level: 0,
      instanceOf: { prototypeLevelId: 'level_p0', rotationDeg: 0, mirrorAxis: 'none' },
    })
    const withCross: SceneNodes = {
      ...base,
      [otherBuilding.id]: otherBuilding,
      [badLinked.id]: badLinked,
    }
    expect(
      refusalCode(() =>
        duplicateLevel(withCross, { levelId: badLinked.id, mode: 'linked', count: 1 }, ctx),
      ),
    ).toBe('prototype_cross_building')
  })

  test('detach_level_instance materializes one transformed linked level while siblings stay linked', () => {
    const base = towerBaseScene(4)
    const dup = duplicateLevel(
      base,
      { levelId: 'level_p0', mode: 'linked', count: 2, rotationStepDeg: 90, mirrorAxis: 'x' },
      ctx,
    )
    const afterDup = applySceneChanges(base as never, dup.changes) as SceneNodes
    const [firstId, secondId] = dup.result.createdLevelIds as [string, string]

    // Floor 1 has mirrorAxis: 'x', rotationDeg: 90
    const detached = detachLevelInstance(afterDup, { levelId: firstId }, ctx)
    expect(detached.result.ok).toBe(true)
    expect(detached.result.detachedFromPrototypeId).toBe('level_p0')

    const afterDetach = applySceneChanges(afterDup as never, detached.changes) as SceneNodes
    const level1 = afterDetach[firstId] as LevelNode
    const level2 = afterDetach[secondId] as LevelNode

    expect(level1.instanceOf).toBeUndefined()
    expect(level1.children.length).toBeGreaterThan(0)
    // Sibling stays linked untouched
    expect(level2.instanceOf).toEqual({
      prototypeLevelId: 'level_p0',
      rotationDeg: 180,
      mirrorAxis: 'x',
    })
    expect(level2.children).toEqual([])

    // Verify mirrored + rotated geometry:
    // Original wall_s: [0,0] -> [20,0]. Mirror X -> [0,0] -> [-20,0]. Rotate +90° -> [0,0] -> [0,20]
    const detachedWalls = Object.values(afterDetach).filter(
      (n) => n.type === 'wall' && n.parentId === firstId,
    )
    expect(detachedWalls).toHaveLength(4)
    const door = Object.values(afterDetach).find(
      (n) => n.type === 'door' && detachedWalls.some((w) => w.id === n.parentId),
    ) as DoorNode | undefined
    expect(door).toBeDefined()
    expect(door!.hingesSide).toBe('right')
    expect(door!.side).toBe('back')
    const hostWall = afterDetach[door!.parentId!] as WallNode
    expect(hostWall.start[0]).toBeCloseTo(0, 6)
    expect(hostWall.start[1]).toBeCloseTo(0, 6)
    expect(hostWall.end[0]).toBeCloseTo(0, 6)
    expect(hostWall.end[1]).toBeCloseTo(20, 6)

    // Detached zone polygon stays CCW (positive signed area) after mirror + rotate
    const detachedZone = Object.values(afterDetach).find(
      (n) => n.type === 'zone' && n.parentId === firstId,
    ) as ZoneNode | undefined
    expect(detachedZone).toBeDefined()
    expect(signedArea2D(detachedZone!.polygon)).toBeGreaterThan(0)

    // Detaching an already independent level refuses cleanly
    expect(refusalCode(() => detachLevelInstance(afterDetach, { levelId: firstId }, ctx))).toBe(
      'level_not_linked',
    )
  })

  test('computeSceneBounds3D includes rotated linked-level XZ bounds', () => {
    const base = towerBaseScene(4)
    // Prototype footprint is X: [0, 20], Z: [0, 12]. Rotating 90° around origin maps (20, 0) -> (0, -20).
    const dup = duplicateLevel(
      base,
      { levelId: 'level_p0', mode: 'linked', count: 1, rotationStepDeg: 90 },
      ctx,
    )
    const after = applySceneChanges(base as never, dup.changes) as SceneNodes
    const bounds = computeSceneBounds3D(after)
    expect(bounds).not.toBeNull()
    expect(bounds!.min[2]).toBeCloseTo(-20, 4)
    expect(bounds!.max[1]).toBeGreaterThanOrEqual(8)
  })

  test('geometry-perf-checks emits level_duplicate_unlinked for >=3 identical unlinked floors and spares linked floors', () => {
    const base = towerBaseScene(3.5)
    // Copy 2 more times (total 3 identical unlinked floors)
    const copied = duplicateLevel(base, { levelId: 'level_p0', mode: 'copy', count: 2 }, ctx)
    const threeUnlinked = applySceneChanges(base as never, copied.changes) as SceneNodes
    const issuesUnlinked = geometryPerfCheckIssues(threeUnlinked)
    const dupIssue = issuesUnlinked.find((i) => i.type === 'level_duplicate_unlinked')
    expect(dupIssue).toBeDefined()
    expect(dupIssue!.severity).toBe('info')
    expect(dupIssue!.nodeIds).toHaveLength(3)
    // Not advised while the view leaves a linked storey empty.
    expect(dupIssue!.message).not.toContain("linked'")

    // Linked floors must NOT trigger level_duplicate_unlinked and must not penalize budget
    const linkedDup = duplicateLevel(base, { levelId: 'level_p0', mode: 'linked', count: 20 }, ctx)
    const linkedTower = applySceneChanges(base as never, linkedDup.changes) as SceneNodes
    const issuesLinked = geometryPerfCheckIssues(linkedTower)
    expect(issuesLinked.some((i) => i.type === 'level_duplicate_unlinked')).toBe(false)
    expect(issuesLinked.some((i) => i.type === 'scene_geometry_budget_heavy')).toBe(false)
  })

  test('refuses deleting prototype or intermediate linked floor when dependents survive, while allowing deleting whole building', () => {
    const base = towerBaseScene(3.5)
    const step1 = duplicateLevel(base, { levelId: 'level_p0', mode: 'linked', count: 1 }, ctx)
    const after1 = applySceneChanges(base as never, step1.changes) as SceneNodes
    const link1Id = step1.result.newLevelId as string
    const step2 = duplicateLevel(after1, { levelId: link1Id, mode: 'linked', count: 1 }, ctx)
    const after2 = applySceneChanges(after1 as never, step2.changes) as SceneNodes
    const link2Id = step2.result.newLevelId as string

    // Mutate link2 in fixture to point through intermediate link1 (tests intermediate link deletion guard too)
    const chainedScene: SceneNodes = {
      ...after2,
      [link2Id]: {
        ...(after2[link2Id] as LevelNode),
        instanceOf: { prototypeLevelId: link1Id, rotationDeg: 0, mirrorAxis: 'none' },
      },
    }

    expect(refusalCode(() => deleteNode(chainedScene, { id: 'level_p0' }, ctx))).toBe(
      'level_has_linked_instances',
    )
    expect(refusalCode(() => deleteNode(chainedScene, { id: link1Id }, ctx))).toBe(
      'level_has_linked_instances',
    )

    // Deleting the entire building removes both prototype and linked descendants together cleanly
    const delBuilding = deleteNode(chainedScene, { id: 'building_tower' }, ctx)
    expect(delBuilding.result.deletedIds).toContain('level_p0')
    expect(delBuilding.result.deletedIds).toContain(link2Id)
  })

  test('duplicate_level(mode: copy) on a linked floor materializes independent transformed copy without instanceOf', () => {
    const base = towerBaseScene(4)
    const linked = duplicateLevel(
      base,
      { levelId: 'level_p0', mode: 'linked', count: 1, rotationStepDeg: 90, mirrorAxis: 'x' },
      ctx,
    )
    const afterLink = applySceneChanges(base as never, linked.changes) as SceneNodes
    const linkedId = linked.result.newLevelId as string

    const copied = duplicateLevel(afterLink, { levelId: linkedId, mode: 'copy', count: 1 }, ctx)
    expect(copied.result.mode).toBe('copy')
    expect((copied.result.copied as Record<string, number>).wall).toBe(4)

    const afterCopy = applySceneChanges(afterLink as never, copied.changes) as SceneNodes
    const copyLevel = afterCopy[copied.result.newLevelId as string] as LevelNode
    expect(copyLevel.instanceOf).toBeUndefined()
    expect(copyLevel.children.length).toBeGreaterThan(0)
    const copiedWalls = Object.values(afterCopy).filter(
      (n) => n.type === 'wall' && n.parentId === copyLevel.id,
    )
    expect(copiedWalls).toHaveLength(4)

    // Multi-copy below & above on linked floor preserves unique indices, re-aims stairs sequentially,
    // and clones pre-existing local children attached to the linked source level.
    const stairProto = StairNode.parse({
      id: 'stair_copy_src',
      parentId: 'level_p0',
      position: [4, 0, 4],
      fromLevelId: 'level_p0',
      toLevelId: linkedId,
    })
    const localWall = WallNode.parse({
      id: 'wall_local_on_link',
      parentId: linkedId,
      start: [1, 1],
      end: [3, 1],
    })
    const enriched: SceneNodes = {
      ...afterLink,
      level_p0: {
        ...(afterLink.level_p0 as LevelNode),
        children: [...(afterLink.level_p0 as LevelNode).children, 'stair_copy_src'],
      },
      [linkedId]: { ...(afterLink[linkedId] as LevelNode), children: ['wall_local_on_link'] },
      stair_copy_src: stairProto,
      wall_local_on_link: localWall,
    }

    const belowDup = duplicateLevel(
      enriched,
      { levelId: linkedId, mode: 'copy', count: 2, position: 'below' },
      ctx,
    )
    const afterBelow = applySceneChanges(enriched as never, belowDup.changes) as SceneNodes
    const belowLevels = Object.values(afterBelow)
      .filter((n): n is LevelNode => n.type === 'level')
      .map((l) => l.level)
      .sort((a, b) => a - b)
    expect(belowLevels).toEqual([0, 1, 2, 3, 4])

    const aboveDup = duplicateLevel(
      enriched,
      { levelId: linkedId, mode: 'copy', count: 2, position: 'above' },
      ctx,
    )
    const afterAbove = applySceneChanges(enriched as never, aboveDup.changes) as SceneNodes
    const [above1Id, above2Id] = aboveDup.result.createdLevelIds as [string, string]
    const aboveStair1 = Object.values(afterAbove).find(
      (n) => n.type === 'stair' && n.parentId === above1Id,
    ) as StairNode
    const aboveStair2 = Object.values(afterAbove).find(
      (n) => n.type === 'stair' && n.parentId === above2Id,
    ) as StairNode
    expect(aboveStair1.fromLevelId).toBe(above1Id)
    expect(aboveStair1.toLevelId).toBe(above2Id)
    expect(aboveStair2.fromLevelId).toBe(above2Id)
    expect(aboveStair2.toLevelId).toBe('level_roof')

    const wallsCopy1 = Object.values(afterAbove).filter(
      (n) => n.type === 'wall' && n.parentId === above1Id,
    )
    const wallsCopy2 = Object.values(afterAbove).filter(
      (n) => n.type === 'wall' && n.parentId === above2Id,
    )
    expect(wallsCopy1).toHaveLength(5)
    expect(wallsCopy2).toHaveLength(5)

    // Copying above the highest floor (no roof above): copy1 stair still connects to copy2, copy2 ends at null
    const withoutRoof = { ...enriched } as Record<string, AnyNode>
    delete withoutRoof.level_roof
    withoutRoof.building_tower = {
      ...(enriched.building_tower as BuildingNode),
      children: (enriched.building_tower as BuildingNode).children.filter(
        (id) => id !== 'level_roof',
      ),
    }
    const topDup = duplicateLevel(
      withoutRoof as unknown as SceneNodes,
      { levelId: linkedId, mode: 'copy', count: 2, position: 'above' },
      ctx,
    )
    const afterTop = applySceneChanges(withoutRoof as never, topDup.changes) as SceneNodes
    const [top1Id, top2Id] = topDup.result.createdLevelIds as [string, string]
    const topStair1 = Object.values(afterTop).find(
      (n) => n.type === 'stair' && n.parentId === top1Id,
    ) as StairNode
    const topStair2 = Object.values(afterTop).find(
      (n) => n.type === 'stair' && n.parentId === top2Id,
    ) as StairNode
    expect(topStair1.fromLevelId).toBe(top1Id)
    expect(topStair1.toLevelId).toBe(top2Id)
    expect(topStair2.fromLevelId).toBe(top2Id)
    expect(topStair2.toLevelId).toBeNull()
  })

  test('detach_level_instance remaps stairs, preserves local children, preserves mirrored item/roof handedness, and verify_scene reports spaces', () => {
    const base = towerBaseScene(4)
    const stair = StairNode.parse({
      id: 'stair_proto',
      parentId: 'level_p0',
      position: [4, 0, 4],
      fromLevelId: 'level_p0',
      toLevelId: 'level_roof',
    })
    const item = ItemNode.parse({
      id: 'item_asym',
      parentId: 'level_p0',
      position: [6, 0, 3],
      rotation: [0, Math.PI / 6, 0],
      scale: [1, 1, 1],
      asset: {
        id: 'sofa',
        name: 'Asymmetric Sofa',
        category: 'seating',
        thumbnail: '/thumb.webp',
        src: '/sofa.glb',
        dimensions: [2, 0.8, 1],
      },
    })
    const rseg = RoofSegmentNode.parse({
      id: 'rseg_proto',
      parentId: 'roof_proto',
      position: [2, 0, 1],
      rotation: Math.PI / 8,
      trim: { left: 1.5, right: 0 },
    })
    const roof = RoofNode.parse({
      id: 'roof_proto',
      parentId: 'level_p0',
      position: [5, 0, 5],
      rotation: 0,
      children: ['rseg_proto'],
    })
    const proto = base.level_p0 as LevelNode
    const enriched: SceneNodes = {
      ...base,
      level_p0: {
        ...proto,
        children: [...proto.children, 'stair_proto', 'item_asym', 'roof_proto'],
      },
      stair_proto: stair,
      item_asym: item,
      roof_proto: roof,
      rseg_proto: rseg,
    }

    const dup = duplicateLevel(
      enriched,
      { levelId: 'level_p0', mode: 'linked', count: 2, mirrorAxis: 'x', mirrorAlternating: false },
      ctx,
    )
    const afterDup = applySceneChanges(enriched as never, dup.changes) as SceneNodes
    const [firstId, secondId] = dup.result.createdLevelIds as [string, string]

    // verify_scene reports non-zero spaces on linked storeys matching prototype
    const verified = verifyScene(afterDup, {}, ctx).result as {
      levels: Array<{ levelId: string; spaces: number }>
    }
    const protoVerify = verified.levels.find((l) => l.levelId === 'level_p0')!
    const link1Verify = verified.levels.find((l) => l.levelId === firstId)!
    expect(protoVerify.spaces).toBe(1)
    expect(link1Verify.spaces).toBe(1)

    // Pre-seed a local child on firstId to verify detach preserves pre-existing local children
    const localBench = ItemNode.parse({
      id: 'item_local_keep',
      parentId: firstId,
      position: [1, 0, 1],
      asset: item.asset,
    })
    const withLocal: SceneNodes = {
      ...afterDup,
      item_local_keep: localBench,
      [firstId]: { ...(afterDup[firstId] as LevelNode), children: ['item_local_keep'] },
    }

    const detached = detachLevelInstance(withLocal, { levelId: firstId }, ctx)
    const afterDetach = applySceneChanges(withLocal as never, detached.changes) as SceneNodes
    const detachedLevel = afterDetach[firstId] as LevelNode
    expect(detachedLevel.children).toContain('item_local_keep')

    const detachedStair = Object.values(afterDetach).find(
      (n) => n.type === 'stair' && n.parentId === firstId,
    ) as StairNode | undefined
    expect(detachedStair).toBeDefined()
    expect(detachedStair!.fromLevelId).toBe(firstId)
    expect(detachedStair!.toLevelId).toBe(secondId)

    const detachedItem = Object.values(afterDetach).find(
      (n) => n.type === 'item' && n.parentId === firstId && n.id !== 'item_local_keep',
    ) as ItemNode | undefined
    expect(detachedItem).toBeDefined()
    expect(detachedItem!.scale[0]).toBe(-1)

    const detachedSeg = Object.values(afterDetach).find(
      (n) => n.type === 'roof-segment' && afterDetach[n.parentId!]?.parentId === firstId,
    ) as RoofSegmentNode | undefined
    expect(detachedSeg).toBeDefined()
    expect(detachedSeg!.position[0]).toBeCloseTo(-2, 6)
    expect(detachedSeg!.trim.right).toBeCloseTo(1.5, 6)
    expect(detachedSeg!.trim.left).toBe(0)
  })

  test('detach_level_instance mirrors one-sided wall trims and ceiling medallion placement coordinates', () => {
    const base = towerBaseScene(3.5)
    const wallWithTrim = WallNode.parse({
      ...(base.wall_s as WallNode),
      skirting: {
        enabled: true,
        sides: 'a',
        height: 0.12,
        proud: 0.015,
        profile: 'base-colonial',
        spans: [{ face: 'a', u0: 1, u1: 5 }],
      },
      crown: {
        enabled: true,
        sides: 'both',
        height: 0.1,
        proud: 0.04,
        profile: 'crown-ogee',
        spans: [{ face: 'a' }],
      },
    })
    const zoneWithMedallion = ZoneNode.parse({
      ...(base.zone_core as ZoneNode),
      ceiling: {
        medallion: {
          enabled: true,
          style: 'haussmann-acanthe',
          diameter: 0.9,
          relief: 0.04,
          at: [3, 2],
          offset: [0.5, -0.25],
        },
      },
    })
    const manualCeiling = CeilingNode.parse({
      id: 'ceiling_med',
      parentId: 'level_p0',
      polygon: [
        [12, 0],
        [16, 0],
        [16, 4],
        [12, 4],
      ],
      medallion: {
        enabled: true,
        style: 'empire-palmette',
        diameter: 0.8,
        relief: 0.03,
        at: [14, 2],
        offset: [0.4, 0.3],
      },
    })
    const protoLevel = base.level_p0 as LevelNode
    const enriched: SceneNodes = {
      ...base,
      wall_s: wallWithTrim,
      zone_core: zoneWithMedallion,
      ceiling_med: manualCeiling,
      level_p0: {
        ...protoLevel,
        children: [...protoLevel.children, manualCeiling.id],
      },
    }

    const dup = duplicateLevel(
      enriched,
      { levelId: 'level_p0', mode: 'linked', count: 1, mirrorAxis: 'x', rotationStepDeg: 0 },
      ctx,
    )
    const afterDup = applySceneChanges(enriched as never, dup.changes) as SceneNodes
    const linkedId = dup.result.newLevelId as string
    const detached = detachLevelInstance(afterDup, { levelId: linkedId }, ctx)
    const afterDetach = applySceneChanges(afterDup as never, detached.changes) as SceneNodes

    const detachedWalls = Object.values(afterDetach).filter(
      (n): n is WallNode => n.type === 'wall' && n.parentId === linkedId && Boolean(n.skirting),
    )
    expect(detachedWalls).toHaveLength(1)
    expect(detachedWalls[0]!.skirting?.sides).toBe('b')
    expect(detachedWalls[0]!.skirting?.spans).toEqual([{ face: 'b', u0: 1, u1: 5 }])
    expect(detachedWalls[0]!.crown?.sides).toBe('both')
    expect(detachedWalls[0]!.crown?.spans).toEqual([{ face: 'b' }])

    const detachedZone = Object.values(afterDetach).find(
      (n): n is ZoneNode => n.type === 'zone' && n.parentId === linkedId,
    )!
    expect(detachedZone.ceiling?.medallion?.at).toEqual([-3, 2])
    expect(detachedZone.ceiling?.medallion?.offset).toEqual([-0.5, -0.25])

    const detachedManualCeiling = Object.values(afterDetach).find(
      (n): n is CeilingNode =>
        n.type === 'ceiling' && n.parentId === linkedId && Boolean(n.medallion),
    )!
    expect(detachedManualCeiling.medallion?.at).toEqual([-14, 2])
    expect(detachedManualCeiling.medallion?.offset).toEqual([-0.4, 0.3])
  })

  test('detaching a linked level preserves reciprocal port links between cloned pipes and exposes prototype reads', () => {
    const base = towerBaseScene()
    const pipeA = PipeSegmentNode.parse({
      id: 'pipe-segment_a',
      parentId: 'level_p0',
      path: [
        [1, 0.2, 1],
        [3, 0.2, 1],
      ],
      links: [{ port: 'end', target: 'pipe-segment_b', targetPort: 'start', mode: 'linked' }],
    })
    const pipeB = PipeSegmentNode.parse({
      id: 'pipe-segment_b',
      parentId: 'level_p0',
      path: [
        [3, 0.2, 1],
        [3, 0.2, 3],
      ],
      links: [{ port: 'start', target: 'pipe-segment_a', targetPort: 'end', mode: 'linked' }],
    })
    const proto = base.level_p0 as LevelNode
    const nodesWithPipes: SceneNodes = {
      ...base,
      level_p0: { ...proto, children: [...proto.children, pipeA.id, pipeB.id] },
      [pipeA.id]: pipeA,
      [pipeB.id]: pipeB,
    }
    const ctx = { activeLevelId: 'level_p0' }
    const dup = duplicateLevel(
      nodesWithPipes,
      { levelId: 'level_p0', mode: 'linked', count: 1 },
      ctx,
    )
    const afterDup = applySceneChanges(nodesWithPipes, dup.changes!) as SceneNodes
    const linkedId = (dup.result as { createdLevelIds: string[] }).createdLevelIds[0]!

    // get_walls and get_zones resolve linked prototype content consistently with get_level_summary.
    const linkedWalls = getWalls(afterDup, { levelId: linkedId }, ctx).result as {
      levelId: string
      prototypeLevelId?: string
      walls: unknown[]
    }
    expect(linkedWalls.prototypeLevelId).toBe('level_p0')
    expect(linkedWalls.walls).toHaveLength(4)
    const linkedZones = getZones(afterDup, { levelId: linkedId }, ctx).result as {
      levelId: string
      prototypeLevelId?: string
      zones: Array<{ id: string }>
    }
    expect(linkedZones.prototypeLevelId).toBe('level_p0')
    expect(linkedZones.zones.map((z) => z.id)).toContain('zone_core')

    const detached = detachLevelInstance(afterDup, { levelId: linkedId }, ctx)
    const afterDetach = applySceneChanges(afterDup, detached.changes!)
    const clonedPipes = Object.values(afterDetach).filter(
      (n): n is PipeSegmentNode => n.type === 'pipe-segment' && n.parentId === linkedId,
    )
    expect(clonedPipes).toHaveLength(2)
    expect(clonedPipes.map((p) => p.id)).not.toContain('pipe-segment_a')
    expect(clonedPipes.map((p) => p.id)).not.toContain('pipe-segment_b')
    expect(afterDetach['pipe-segment_a']).toBeDefined()
    expect(afterDetach['pipe-segment_b']).toBeDefined()
  })
})
