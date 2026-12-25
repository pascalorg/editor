import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { BUILT_IN_FLOOR_PLACED } from '../hooks/spatial-grid/built-in-floor-placed'
import { spatialGridManager } from '../hooks/spatial-grid/spatial-grid-manager'
import { initSpatialGridSync } from '../hooks/spatial-grid/spatial-grid-sync'
import { levelBoundaries } from '../intent/graph'
import { nodeRegistry, registerNode } from '../registry'
import { createDocumentReader, DependencyRecorder } from '../runtime/reader'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  DoorNode,
  LevelNode,
  SeparatorNode,
  SiteNode,
  type SlabNode,
  WallNode,
  WindowNode,
  type ZoneNode,
} from '../schema'
import { elementBaseKind } from '../schema/element-base-kinds'
import { beginSceneHistoryPauseSession } from '../store/history-control'
import { createSceneEnvironment } from '../store/scene-environment'
import useScene, { clearSceneHistory } from '../store/use-scene'
import {
  computeWallSlabSupport,
  getSlabSupportMetrics,
  resetSlabSupportMetrics,
  type WallSlabSupportSegment,
} from '../systems/slab/slab-support'
import { floorRoomFaces, withFloorRoomFacesCacheBypassed } from './floor-room-faces'
import { extractRooms, pointToTuple, polygonSignature } from './room-graph'
import {
  initSpaceDetectionSync,
  type Space,
  type SpaceTopologyReconcileEvent,
} from './space-detection'
import type { LevelStructureMetrics } from './structure-kernel'
import { reconcileSceneStructure } from './structure-reconcile'

type Nodes = Record<string, AnyNode>
type Pt = [number, number]

const local = { origin: 'local', history: 'record' } as const
const round = (v: number) => (Math.abs(v) < 1e-6 ? 0 : Math.round(v * 1e4) / 1e4)
const roundRing = (ring: readonly Pt[]) => ring.map(([x, z]) => [round(x), round(z)])
const sortKeys = <T>(r: Record<string, T>) =>
  Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))

const savedSceneState = useScene.getState()
const cleanup: Array<() => void> = []
globalThis.requestAnimationFrame ??= ((cb: FrameRequestCallback) => {
  cb(0)
  return 0
}) as typeof requestAnimationFrame
globalThis.cancelAnimationFrame ??= () => {}

let restoreRegistry: (() => void) | undefined
beforeAll(() => {
  restoreRegistry = nodeRegistry._snapshot()
  for (const [kind, floorPlaced] of Object.entries(BUILT_IN_FLOOR_PLACED)) {
    if (!nodeRegistry.get(kind)) {
      registerNode({
        kind,
        schemaVersion: elementBaseKind(kind)?.version ?? 1,
        elementBase: !!elementBaseKind(kind),
        schema: {},
        capabilities: { floorPlaced },
      } as never)
    }
  }
})
afterAll(() => restoreRegistry?.())
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  spatialGridManager.clear()
  useScene.setState(savedSceneState, true)
  clearSceneHistory()
})

function put<T extends AnyNode>(nodes: Nodes, parent: { children: string[] }, node: T): T {
  nodes[node.id] = node
  parent.children.push(node.id)
  return node
}

function addWall(
  nodes: Nodes,
  level: LevelNode,
  id: string,
  start: Pt,
  end: Pt,
  extra?: Partial<WallNode>,
) {
  return put(
    nodes,
    level,
    WallNode.parse({ id, parentId: level.id, start, end, thickness: 0.2, ...extra }),
  )
}

function addGridRooms(
  nodes: Nodes,
  level: LevelNode,
  prefix: string,
  cols: number,
  rows: number,
  cellW: number,
  cellD: number,
  originX = 0,
  originZ = 0,
) {
  // Per-bay wall segments at grid intersections, matching split wall topology in real houses.
  for (let r = 0; r <= rows; r++) {
    const z = originZ + r * cellD
    for (let c = 0; c < cols; c++) {
      const x0 = originX + c * cellW
      const x1 = originX + (c + 1) * cellW
      addWall(
        nodes,
        level,
        `wall_${prefix}_h_${r}_${c}`,
        [x0, z],
        [x1, z],
        r === 0 || r === rows ? { thickness: 0.2 } : { thickness: 0.14 },
      )
    }
  }
  for (let c = 0; c <= cols; c++) {
    const x = originX + c * cellW
    for (let r = 0; r < rows; r++) {
      const z0 = originZ + r * cellD
      const z1 = originZ + (r + 1) * cellD
      addWall(
        nodes,
        level,
        `wall_${prefix}_v_${c}_${r}`,
        [x, z0],
        [x, z1],
        c === 0 || c === cols ? { thickness: 0.2 } : { thickness: 0.14 },
      )
    }
  }
}

function buildHouseFixture() {
  const site = SiteNode.parse({ id: 'site_house_spd' })
  const building = BuildingNode.parse({ id: 'building_house_spd', parentId: site.id })
  const l0 = LevelNode.parse({
    id: 'level_ground_spd',
    parentId: building.id,
    level: 0,
    height: 3,
  })
  const l1 = LevelNode.parse({
    id: 'level_upper_spd',
    parentId: building.id,
    level: 1,
    height: 3,
  })
  site.children = [building.id]
  building.children = [l0.id, l1.id]
  const nodes: Nodes = { [site.id]: site, [building.id]: building, [l0.id]: l0, [l1.id]: l1 }

  // Ground: 6x5 grid = 30 connected rooms (71 walls). Upper: 2x2 grid = 4 connected rooms (12 walls).
  addGridRooms(nodes, l0, 'g', 6, 5, 4, 4)
  addGridRooms(nodes, l1, 'u', 2, 2, 4, 4)

  // Add doors and windows on interior/exterior walls.
  const doorWall = nodes.wall_g_v_2_1 as WallNode
  put(
    nodes,
    doorWall,
    DoorNode.parse({
      id: 'door_g_1',
      parentId: doorWall.id,
      position: [2, 1.05, 0],
      width: 0.9,
      height: 2.1,
    }),
  )
  const winWall = nodes.wall_g_h_0_0 as WallNode
  put(
    nodes,
    winWall,
    WindowNode.parse({
      id: 'window_g_1',
      parentId: winWall.id,
      position: [2, 1.5, 0],
      width: 1.2,
      height: 1.2,
    }),
  )

  return {
    nodes,
    roots: [site.id] as AnyNodeId[],
    levels: [l0.id, l1.id],
    l0: l0.id,
    l1: l1.id,
    targetWallId: 'wall_g_v_2_1' as AnyNodeId,
  }
}

function buildMultiLevelWallHouseFixture() {
  const site = SiteNode.parse({ id: 'site_ml_spd' })
  const building = BuildingNode.parse({ id: 'building_ml_spd', parentId: site.id })
  const l0 = LevelNode.parse({ id: 'level_ml_0', parentId: building.id, level: 0, height: 3 })
  const l1 = LevelNode.parse({ id: 'level_ml_1', parentId: building.id, level: 1, height: 3 })
  const l2 = LevelNode.parse({ id: 'level_ml_2', parentId: building.id, level: 2, height: 3 })
  site.children = [building.id]
  building.children = [l0.id, l1.id, l2.id]
  const nodes: Nodes = {
    [site.id]: site,
    [building.id]: building,
    [l0.id]: l0,
    [l1.id]: l1,
    [l2.id]: l2,
  }

  // 4 bays along X (0..16), 2 bays along Z (0..8) on each of 3 levels.
  // Outer walls on each level + interior dividers at x=8 and x=12 on each level.
  // At x=4, z=0..4: `wall_ml_bound` lives on l0 and spans l0..l1 (plane-bound to l1 top).
  // At x=4, z=4..8: `wall_ml_fixed` lives on l0 with explicit height=3.5 (bounds l1 at l0.height=3,
  // stops bounding l1 when l0.height rises to 4).
  for (const [idx, lv] of [l0, l1, l2].entries()) {
    const p = `ml${idx}`
    // Split horizontal walls at x=8 and x=12 so left bays [0..8] are locally scoped from right bays [8..16].
    for (const [r, z, thickness] of [
      [0, 0, 0.2],
      [1, 4, 0.14],
      [2, 8, 0.2],
    ] as const) {
      addWall(nodes, lv, `wall_${p}_h_${r}_left`, [0, z], [8, z], { thickness })
      addWall(nodes, lv, `wall_${p}_h_${r}_mid`, [8, z], [12, z], { thickness })
      addWall(nodes, lv, `wall_${p}_h_${r}_right`, [12, z], [16, z], { thickness })
    }
    addWall(nodes, lv, `wall_${p}_v_0_0`, [0, 0], [0, 4])
    addWall(nodes, lv, `wall_${p}_v_0_1`, [0, 4], [0, 8])
    addWall(nodes, lv, `wall_${p}_v_2_0`, [8, 0], [8, 4], { thickness: 0.14 })
    addWall(nodes, lv, `wall_${p}_v_2_1`, [8, 4], [8, 8], { thickness: 0.14 })
    addWall(nodes, lv, `wall_${p}_v_3_0`, [12, 0], [12, 4], { thickness: 0.14 })
    addWall(nodes, lv, `wall_${p}_v_3_1`, [12, 4], [12, 8], { thickness: 0.14 })
    addWall(nodes, lv, `wall_${p}_v_4_0`, [16, 0], [16, 4])
    addWall(nodes, lv, `wall_${p}_v_4_1`, [16, 4], [16, 8])
    if (idx === 2) {
      // Top level has its own divider at x=4, independent of l0's multi-level walls.
      addWall(nodes, lv, `wall_${p}_v_1_0`, [4, 0], [4, 4], { thickness: 0.14 })
      addWall(nodes, lv, `wall_${p}_v_1_1`, [4, 4], [4, 8], { thickness: 0.14 })
    }
  }

  addWall(nodes, l0, 'wall_ml_bound', [4, 0], [4, 4], {
    thickness: 0.16,
    top: { target: l1.id, feature: 'top', offset: 0 },
  })
  addWall(nodes, l0, 'wall_ml_fixed', [4, 4], [4, 8], {
    thickness: 0.16,
    height: 3.5,
  })

  return {
    nodes,
    roots: [site.id] as AnyNodeId[],
    levels: [l0.id, l1.id, l2.id],
    l0: l0.id,
    l1: l1.id,
    l2: l2.id,
    boundWallId: 'wall_ml_bound' as AnyNodeId,
  }
}

function canonicalLevelStructure(nodes: Readonly<Nodes>, levelId: string) {
  const walls: Record<string, unknown> = {}
  const rest: Record<'zone' | 'slab' | 'ceiling', unknown[]> = { zone: [], slab: [], ceiling: [] }
  for (const n of Object.values(nodes)) {
    if (n.parentId !== levelId) continue
    if (n.type === 'wall') {
      const { start, end, thickness, justification, frontSide, backSide, height } = n
      walls[n.id] = {
        start: start.map(round),
        end: end.map(round),
        thickness,
        justification,
        frontSide,
        backSide,
        height: height == null ? null : round(height),
      }
    } else if (n.type === 'zone') {
      const boundaryWallIds = [...(n.boundaryWallIds ?? [])].sort()
      rest.zone.push({
        polygon: roundRing(n.polygon),
        holes: (n.holes ?? []).map(roundRing),
        boundaryWallIds,
        enclosureStatus: n.enclosureStatus,
        spaceRole: n.spaceRole,
      })
    } else if (
      (n.type === 'slab' || n.type === 'ceiling') &&
      (n.boundary === 'auto' || n.autoFromWalls)
    ) {
      const shape = { polygon: roundRing(n.polygon), holes: (n.holes ?? []).map(roundRing) }
      const plate =
        n.type === 'slab'
          ? { role: n.plateRole, e: round(n.elevation), t: round(n.thickness) }
          : { h: n.height == null ? null : round(n.height) }
      rest[n.type].push({ ...shape, ...plate })
    }
  }
  const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b))
  return {
    walls: sortKeys(walls),
    zone: rest.zone.sort(byJson),
    slab: rest.slab.sort(byJson),
    ceiling: rest.ceiling.sort(byJson),
  }
}

function expectedSpacesForLevels(nodes: Readonly<Nodes>, levelIds: readonly string[]) {
  const out: Record<string, Space> = {}
  for (const levelId of levelIds) {
    const boundaries = levelBoundaries(nodes, levelId).filter(
      (node): node is WallNode => node.type === 'wall',
    )
    for (const room of extractRooms(structuredClone(boundaries), { bypassCache: true })) {
      const id = `space-${levelId}-${polygonSignature(room.polygon).slice(0, 12)}`
      out[id] = {
        id,
        levelId,
        polygon: room.polygon.map(pointToTuple),
        holes: room.holes,
        wallIds: [...new Set(room.boundaryFaces.map((b) => b.wallId))],
        boundaryFaces: room.boundaryFaces,
        isExterior: false,
      }
    }
  }
  return sortKeys(out)
}

function fullReconcileOracle(
  beforeSnapshot: ReturnType<SceneDocument['snapshot']>,
  levelIds: readonly string[],
  mutate: (doc: SceneDocument) => void,
) {
  return withFloorRoomFacesCacheBypassed(() => {
    const beforeNodes = beforeSnapshot.nodes
    const doc = new SceneDocument(structuredClone(beforeSnapshot))
    mutate(doc)
    const afterIntent = doc.snapshot().nodes
    const extractedRoomsByLevel = new Map(
      levelIds.map((levelId) => {
        const boundaries = levelBoundaries(afterIntent, levelId).filter(
          (node): node is WallNode => node.type === 'wall',
        )
        return [levelId, extractRooms(structuredClone(boundaries), { bypassCache: true })] as const
      }),
    )
    let mint = 0
    const reconciled = reconcileSceneStructure({
      nodes: structuredClone(afterIntent),
      previousNodes: structuredClone({ ...beforeNodes }),
      levelIds: [...levelIds],
      extractedRoomsByLevel,
      mintId: (kind) => `${kind}_oracle_${++mint}`,
    })
    return reconciled.nodes
  })
}

function canonicalSupportSegments(segments: readonly WallSlabSupportSegment[]) {
  return segments.map((seg) => ({
    start: round(seg.start),
    end: round(seg.end),
    elevation: round(seg.elevation),
    ...(seg.endElevation === undefined ? {} : { endElevation: round(seg.endElevation) }),
  }))
}

function slabSupportForLevel(nodes: Readonly<Nodes>, levelId: string, cold: boolean) {
  const compute = () => {
    const source = cold ? (structuredClone({ ...nodes }) as Nodes) : nodes
    const boundaries = levelBoundaries(source, levelId)
    const levelWalls = boundaries
      .filter((n): n is WallNode => n.type === 'wall')
      .sort((a, b) => a.id.localeCompare(b.id))
    const levelSlabs = Object.values(source).filter(
      (n): n is SlabNode => n.type === 'slab' && n.parentId === levelId,
    )
    const out: Record<
      string,
      {
        elevation: number
        baseElevation: number
        baseSegments: ReturnType<typeof canonicalSupportSegments>
        faceDatum: {
          a: ReturnType<typeof canonicalSupportSegments>
          b: ReturnType<typeof canonicalSupportSegments>
        }
        faceBottom: {
          a: ReturnType<typeof canonicalSupportSegments>
          b: ReturnType<typeof canonicalSupportSegments>
        }
      }
    > = {}
    for (const wall of levelWalls) {
      const support = computeWallSlabSupport(
        wall,
        levelSlabs,
        levelWalls,
        wall.supportSlabId,
        wall.supportOffset,
        0,
        source,
      )
      out[wall.id] = {
        elevation: round(support.elevation),
        baseElevation: round(support.baseElevation),
        baseSegments: canonicalSupportSegments(support.baseSegments),
        faceDatum: {
          a: canonicalSupportSegments(support.faceDatum.a),
          b: canonicalSupportSegments(support.faceDatum.b),
        },
        faceBottom: {
          a: canonicalSupportSegments(support.faceBottom.a),
          b: canonicalSupportSegments(support.faceBottom.b),
        },
      }
    }
    return out
  }
  return cold ? withFloorRoomFacesCacheBypassed(compute) : compute()
}

function assertConstructionPopulated(
  nodes: Readonly<Nodes>,
  levelIds: readonly string[],
  label: string,
) {
  for (const levelId of levelIds) {
    const structure = canonicalLevelStructure(nodes, levelId)
    expect(structure.zone.length, `${label} ${levelId} zones`).toBeGreaterThan(0)
    expect(structure.slab.length, `${label} ${levelId} slabs`).toBeGreaterThan(0)
    expect(structure.ceiling.length, `${label} ${levelId} ceilings`).toBeGreaterThan(0)
  }
}

function assertSupportPopulated(
  supportByWall: ReturnType<typeof slabSupportForLevel>,
  label: string,
) {
  const entries = Object.values(supportByWall)
  expect(entries.length, `${label} wall count`).toBeGreaterThan(0)
  for (const support of entries) {
    expect(Number.isFinite(support.elevation), `${label} finite elevation`).toBe(true)
    expect(Number.isFinite(support.baseElevation), `${label} finite baseElevation`).toBe(true)
    expect(support.baseSegments.length, `${label} baseSegments`).toBeGreaterThan(0)
    expect(support.faceDatum.a.length, `${label} faceDatum.a`).toBeGreaterThan(0)
    expect(support.faceDatum.b.length, `${label} faceDatum.b`).toBeGreaterThan(0)
    expect(support.faceBottom.a.length, `${label} faceBottom.a`).toBeGreaterThan(0)
    expect(support.faceBottom.b.length, `${label} faceBottom.b`).toBeGreaterThan(0)
  }
  expect(
    entries.some((support) => support.elevation > 0),
    `${label} slab-carried walls`,
  ).toBe(true)
}

function setupLiveScene(nodes: Nodes, roots: AnyNodeId[], triggerWallId: AnyNodeId) {
  useScene.getState().setScene(nodes, roots)
  let spaces: Record<string, Space> = {}
  const editorStore = {
    getState: () => ({ spaces, setSpaces: (s: Record<string, Space>) => (spaces = s) }),
  }
  const topologyEvents: SpaceTopologyReconcileEvent[] = []
  const structureEvents: LevelStructureMetrics[] = []
  cleanup.push(
    initSpatialGridSync(),
    initSpaceDetectionSync(useScene, editorStore, {
      onTopologyReconcile: (event) => topologyEvents.push(event),
      onStructureReconcile: (metrics) => structureEvents.push(metrics),
    }),
  )
  // Load migration marks fixture zones without legacy slabs/ceilings as opted out; remove the
  // opt-outs so auto slabs and ceilings are built and verified for equivalence.
  const optedOutZones = Object.values(useScene.document.retainedView().nodes).filter(
    (node): node is ZoneNode =>
      node.type === 'zone' && (node.hasFloor === false || node.hasCeiling === false),
  )
  if (optedOutZones.length > 0) {
    useScene.getState().updateNodes(
      optedOutZones.map((zone) => ({
        id: zone.id,
        data: { hasFloor: undefined, hasCeiling: undefined },
      })),
    )
  }
  // Seed initial auto-structure and warm caches.
  const triggerWall = useScene.document.retainedView().nodes[triggerWallId] as WallNode
  useScene
    .getState()
    .updateNode(triggerWallId, { thickness: (triggerWall.thickness ?? 0.2) + 0.01 })
  useScene.getState().updateNode(triggerWallId, { thickness: triggerWall.thickness ?? 0.2 })
  clearSceneHistory()
  topologyEvents.length = 0
  structureEvents.length = 0
  return {
    live: () => useScene.document.retainedView().nodes,
    spaces: () => sortKeys(spaces),
    topologyEvents,
    structureEvents,
  }
}

describe('Cut 4 incremental parity and work-done bounds', () => {
  test('house fixture: wall move, undo, and level height edit equal full recompute with bounded work', () => {
    const fx = buildHouseFixture()
    const env = setupLiveScene(fx.nodes, fx.roots, fx.targetWallId)
    const initialNodes = env.live()
    assertConstructionPopulated(initialNodes, fx.levels, 'house initial')
    const initialByLevel = Object.fromEntries(
      fx.levels.map((id) => [id, canonicalLevelStructure(initialNodes, id)]),
    )
    const initialSpaces = env.spaces()

    // Warm slab support cache on initial committed state.
    assertSupportPopulated(slabSupportForLevel(initialNodes, fx.l0, false), 'house initial l0')
    assertSupportPopulated(slabSupportForLevel(initialNodes, fx.l1, false), 'house initial l1')
    const totalGroundWalls = levelBoundaries(initialNodes, fx.l0).filter(
      (n) => n.type === 'wall',
    ).length

    // 1. Wall move on ground floor interior divider (with linked T-junction wall endpoints).
    const beforeMoveSnapshot = useScene.document.snapshot()
    const targetWall = beforeMoveSnapshot.nodes[fx.targetWallId] as WallNode
    const nextX = targetWall.start[0] + 0.5
    const wallMoveUpdates: Array<{ id: AnyNodeId; data: Partial<WallNode> }> = [
      { id: fx.targetWallId, data: { start: [nextX, 4], end: [nextX, 8] } },
      { id: 'wall_g_h_1_1' as AnyNodeId, data: { end: [nextX, 4] } },
      { id: 'wall_g_h_1_2' as AnyNodeId, data: { start: [nextX, 4] } },
      { id: 'wall_g_h_2_1' as AnyNodeId, data: { end: [nextX, 8] } },
      { id: 'wall_g_h_2_2' as AnyNodeId, data: { start: [nextX, 8] } },
    ]
    env.topologyEvents.length = 0
    env.structureEvents.length = 0
    resetSlabSupportMetrics()

    useScene.getState().updateNodes(wallMoveUpdates)
    const afterMove = env.live()
    const incSlabAfterMove = slabSupportForLevel(afterMove, fx.l0, false)
    const slabMetrics = getSlabSupportMetrics()

    const oracleAfterMove = fullReconcileOracle(beforeMoveSnapshot, fx.levels, (doc) => {
      doc.transact(local, (tx) => tx.updateNodes(wallMoveUpdates))
    })
    assertConstructionPopulated(afterMove, fx.levels, 'house after move')
    for (const levelId of fx.levels) {
      expect(canonicalLevelStructure(afterMove, levelId), `move ${levelId}`).toEqual(
        canonicalLevelStructure(oracleAfterMove, levelId),
      )
      const liveSupport = slabSupportForLevel(afterMove, levelId, false)
      assertSupportPopulated(liveSupport, `move slab ${levelId}`)
      expect(liveSupport, `move slab ${levelId}`).toEqual(
        slabSupportForLevel(oracleAfterMove, levelId, true),
      )
    }
    expect(incSlabAfterMove).toEqual(slabSupportForLevel(oracleAfterMove, fx.l0, true))
    expect(env.spaces()).toEqual(expectedSpacesForLevels(afterMove, fx.levels))

    // Work-done assertions for Cut 4 on wall move:
    // Only ground level reconciled; topology local; majority of rooms retained; majority of slabs carried over.
    expect(env.topologyEvents.map((e) => e.levelId)).toEqual([fx.l0])
    expect(env.topologyEvents[0]!.strategy).toBe('indexed')
    expect(env.topologyEvents[0]!.examinedWallIds.length).toBeLessThan(
      Math.floor(totalGroundWalls * 0.7),
    )
    expect(env.topologyEvents[0]!.affectedBeforeRoomCount).toBeLessThan(15)

    expect(env.structureEvents.map((e) => e.levelId)).toEqual([fx.l0])
    expect(env.structureEvents[0]!.totalRooms).toBe(30)
    expect(env.structureEvents[0]!.retainedRooms).toBeGreaterThan(
      env.structureEvents[0]!.recomputedRooms,
    )
    expect(env.structureEvents[0]!.retainedRooms).toBeGreaterThanOrEqual(18)
    expect(env.structureEvents[0]!.recomputedRooms).toBeLessThanOrEqual(12)

    expect(slabMetrics.carriedRawCount).toBeGreaterThan(slabMetrics.recomputedRawCount)
    expect(slabMetrics.carriedRawCount).toBeGreaterThanOrEqual(Math.floor(totalGroundWalls * 0.6))

    // 2. Undo restores exact initial state and matches full recompute.
    useScene.temporal.getState().undo()
    const afterUndo = env.live()
    for (const levelId of fx.levels) {
      expect(canonicalLevelStructure(afterUndo, levelId), `undo ${levelId}`).toEqual(
        initialByLevel[levelId],
      )
      expect(slabSupportForLevel(afterUndo, levelId, false), `undo slab ${levelId}`).toEqual(
        slabSupportForLevel(afterUndo, levelId, true),
      )
    }
    expect(env.spaces()).toEqual(initialSpaces)

    // 3. Level height edit on upper level: ground level must not reconcile, upper retains all rooms.
    const beforeUpperHeight = useScene.document.snapshot()
    env.topologyEvents.length = 0
    env.structureEvents.length = 0
    useScene.getState().updateNode(fx.l1 as AnyNodeId, { height: 3.6 })
    const afterUpperHeight = env.live()
    const oracleUpperHeight = fullReconcileOracle(beforeUpperHeight, fx.levels, (doc) => {
      doc.transact(local, (tx) => tx.updateNode(fx.l1 as AnyNodeId, { height: 3.6 }))
    })
    for (const levelId of fx.levels) {
      expect(canonicalLevelStructure(afterUpperHeight, levelId), `upper height ${levelId}`).toEqual(
        canonicalLevelStructure(oracleUpperHeight, levelId),
      )
    }
    expect(env.spaces()).toEqual(expectedSpacesForLevels(afterUpperHeight, fx.levels))
    expect(env.topologyEvents).toHaveLength(0)
    expect(env.structureEvents.map((e) => e.levelId)).toEqual([fx.l1])
    expect(env.structureEvents[0]!.retainedRooms).toBe(4)
    expect(env.structureEvents[0]!.recomputedRooms).toBe(0)

    // 4. Level height edit on ground level: upper level must not reconcile, ground retains all 30 rooms.
    const beforeGroundHeight = useScene.document.snapshot()
    env.topologyEvents.length = 0
    env.structureEvents.length = 0
    useScene.getState().updateNode(fx.l0 as AnyNodeId, { height: 3.5 })
    const afterGroundHeight = env.live()
    const oracleGroundHeight = fullReconcileOracle(beforeGroundHeight, fx.levels, (doc) => {
      doc.transact(local, (tx) => tx.updateNode(fx.l0 as AnyNodeId, { height: 3.5 }))
    })
    for (const levelId of fx.levels) {
      expect(
        canonicalLevelStructure(afterGroundHeight, levelId),
        `ground height ${levelId}`,
      ).toEqual(canonicalLevelStructure(oracleGroundHeight, levelId))
    }
    expect(env.spaces()).toEqual(expectedSpacesForLevels(afterGroundHeight, fx.levels))
    expect(env.structureEvents.map((e) => e.levelId)).toEqual([fx.l0])
    expect(env.structureEvents[0]!.retainedRooms).toBe(30)
    expect(env.structureEvents[0]!.recomputedRooms).toBe(0)
  })

  test('app gesture retains unaffected concave rooms with manual ceilings after a component fallback', () => {
    const fx = buildHouseFixture()
    const ground = fx.nodes[fx.l0] as LevelNode
    // Three bays form an L around an independent room inside its bounding rectangle.
    for (const id of ['wall_g_v_1_0', 'wall_g_h_1_0']) {
      delete fx.nodes[id]
      ground.children = ground.children.filter((child) => child !== id)
    }
    put(
      fx.nodes,
      ground,
      CeilingNode.parse({
        id: 'ceiling_manual_cover',
        parentId: fx.l0,
        height: 3,
        polygon: [
          [0, 0],
          [24, 0],
          [24, 20],
          [0, 20],
        ],
      }),
    )
    const env = setupLiveScene(fx.nodes, fx.roots, fx.targetWallId)
    useScene
      .getState()
      .updateNodes(
        Object.values(env.live()).flatMap((node) =>
          node.type === 'zone' && node.parentId === fx.l0
            ? [{ id: node.id, data: { hasCeiling: false } }]
            : [],
        ),
      )
    clearSceneHistory()
    const initial = useScene.document.snapshot()
    const initialStructure = canonicalLevelStructure(env.live(), fx.l0)
    const totalWalls = levelBoundaries(env.live(), fx.l0).filter((n) => n.type === 'wall').length
    const updates = [
      { id: 'wall_g_h_0_5', data: { start: [20, -0.3], end: [24, -0.3] } },
      { id: 'wall_g_h_0_4', data: { end: [20, -0.3] } },
      { id: 'wall_g_v_5_0', data: { start: [20, -0.3] } },
      { id: 'wall_g_v_6_0', data: { start: [24, -0.3] } },
    ] as Array<{ id: AnyNodeId; data: Partial<WallNode> }>
    // The app previews mutable geometry, then releases the gesture's history pause
    // for one authored commit. Neither preview caches nor retained readers may alias it.
    const gesture = beginSceneHistoryPauseSession(useScene, { gesture: 'wall_g_h_0_5' })
    try {
      slabSupportForLevel(env.live(), fx.l0, false)
      const preview: Nodes = { ...env.live() }
      for (const { id, data } of updates) preview[id] = { ...preview[id]!, ...data } as AnyNode
      const previewWalls = levelBoundaries(preview, fx.l0).filter(
        (n): n is WallNode => n.type === 'wall',
      )
      floorRoomFaces(previewWalls)
      resetSlabSupportMetrics()
      const previewSupport = slabSupportForLevel(preview, fx.l0, false)
      const previewMetrics = getSlabSupportMetrics()
      expect(previewMetrics.carriedRawCount).toBeGreaterThan(previewMetrics.recomputedRawCount)
      expect(previewSupport).toEqual(slabSupportForLevel(preview, fx.l0, true))
      env.topologyEvents.length = 0
      env.structureEvents.length = 0
      gesture.commitStep(() => useScene.getState().applyNodeChanges({ update: updates }))
    } finally {
      gesture.end()
    }
    expect(env.topologyEvents[0]!.examinedWallIds.length).toBe(totalWalls)
    expect(env.structureEvents[0]!.retainedRooms).toBeGreaterThanOrEqual(24)
    const oracle = fullReconcileOracle(initial, fx.levels, (doc) => {
      doc.transact(local, (tx) => tx.updateNodes(updates))
    })
    for (const levelId of fx.levels) {
      expect(canonicalLevelStructure(env.live(), levelId)).toEqual(
        canonicalLevelStructure(oracle, levelId),
      )
      expect(slabSupportForLevel(env.live(), levelId, false)).toEqual(
        slabSupportForLevel(oracle, levelId, true),
      )
    }
    expect(env.spaces()).toEqual(expectedSpacesForLevels(env.live(), fx.levels))
    useScene.temporal.getState().undo()
    expect(canonicalLevelStructure(env.live(), fx.l0)).toEqual(initialStructure)
    useScene.temporal.getState().redo()
    expect(canonicalLevelStructure(env.live(), fx.l0)).toEqual(
      canonicalLevelStructure(oracle, fx.l0),
    )
  })

  test('multi-level-wall fixture: wall move, undo, and level height edit update every bounded level identically to full recompute', () => {
    const fx = buildMultiLevelWallHouseFixture()
    const env = setupLiveScene(fx.nodes, fx.roots, fx.boundWallId)
    const initialNodes = env.live()
    assertConstructionPopulated(initialNodes, fx.levels, 'ml initial')
    const initialByLevel = Object.fromEntries(
      fx.levels.map((id) => [id, canonicalLevelStructure(initialNodes, id)]),
    )
    const initialSpaces = env.spaces()

    // 1. Move multi-level wall (bounds l0 and l1, not l2).
    const beforeMove = useScene.document.snapshot()
    const movedStart: Pt = [4.6, 0]
    const movedEnd: Pt = [4.6, 4]
    env.topologyEvents.length = 0
    env.structureEvents.length = 0

    useScene.getState().updateNode(fx.boundWallId, { start: movedStart, end: movedEnd })
    const afterMove = env.live()
    const oracleAfterMove = fullReconcileOracle(beforeMove, fx.levels, (doc) => {
      doc.transact(local, (tx) =>
        tx.updateNode(fx.boundWallId, { start: movedStart, end: movedEnd }),
      )
    })

    assertConstructionPopulated(afterMove, fx.levels, 'ml after move')
    for (const levelId of fx.levels) {
      expect(canonicalLevelStructure(afterMove, levelId), `ml move ${levelId}`).toEqual(
        canonicalLevelStructure(oracleAfterMove, levelId),
      )
      const liveSupport = slabSupportForLevel(afterMove, levelId, false)
      assertSupportPopulated(liveSupport, `ml move slab ${levelId}`)
      expect(liveSupport, `ml move slab ${levelId}`).toEqual(
        slabSupportForLevel(oracleAfterMove, levelId, true),
      )
    }
    expect(env.spaces()).toEqual(expectedSpacesForLevels(afterMove, fx.levels))

    // Both l0 and l1 must be updated; l2 must be untouched; untouched rooms on l0 & l1 retained.
    expect(new Set(env.topologyEvents.map((e) => e.levelId))).toEqual(new Set([fx.l0, fx.l1]))
    expect(new Set(env.structureEvents.map((e) => e.levelId))).toEqual(new Set([fx.l0, fx.l1]))
    for (const metrics of env.structureEvents) {
      expect(metrics.retainedRooms).toBeGreaterThan(0)
    }

    // 2. Undo restores both l0 and l1 identically to full recompute.
    useScene.temporal.getState().undo()
    const afterUndo = env.live()
    for (const levelId of fx.levels) {
      expect(canonicalLevelStructure(afterUndo, levelId), `ml undo ${levelId}`).toEqual(
        initialByLevel[levelId],
      )
      expect(slabSupportForLevel(afterUndo, levelId, false), `ml undo slab ${levelId}`).toEqual(
        slabSupportForLevel(afterUndo, levelId, true),
      )
    }
    expect(env.spaces()).toEqual(initialSpaces)

    // 3. Level height edit on l0 (3 -> 4):
    // - wall_ml_bound updates derived height (6 -> 7) and keeps bounding l0 & l1.
    // - wall_ml_fixed (height: 3.5) stops bounding l1, merging two rooms on l1 into one.
    // - l2 stays untouched.
    const beforeHeight = useScene.document.snapshot()
    env.topologyEvents.length = 0
    env.structureEvents.length = 0
    useScene.getState().updateNode(fx.l0 as AnyNodeId, { height: 4 })
    const afterHeight = env.live()
    const oracleAfterHeight = fullReconcileOracle(beforeHeight, fx.levels, (doc) => {
      doc.transact(local, (tx) => tx.updateNode(fx.l0 as AnyNodeId, { height: 4 }))
    })

    for (const levelId of fx.levels) {
      expect(canonicalLevelStructure(afterHeight, levelId), `ml height ${levelId}`).toEqual(
        canonicalLevelStructure(oracleAfterHeight, levelId),
      )
      expect(slabSupportForLevel(afterHeight, levelId, false), `ml height slab ${levelId}`).toEqual(
        slabSupportForLevel(oracleAfterHeight, levelId, true),
      )
    }
    expect(env.spaces()).toEqual(expectedSpacesForLevels(afterHeight, fx.levels))
    // l1 rooms dropped from 8 to 7 when wall_ml_fixed stopped reaching l1.
    expect(
      Object.values(afterHeight).filter((n) => n.type === 'zone' && n.parentId === fx.l1).length,
    ).toBe(7)
    // l2 was never reconciled.
    expect(env.structureEvents.map((e) => e.levelId)).not.toContain(fx.l2)
  })

  test('regression: non-local body-joint + stacked-span sequence on house upper floor matches independent cold oracle', () => {
    const fx = buildHouseFixture()
    const env = setupLiveScene(fx.nodes, fx.roots, fx.targetWallId)
    assertConstructionPopulated(env.live(), fx.levels, 'regression initial')

    const steps: Array<{
      label: string
      applyLive: () => void
      applyOracle: (doc: SceneDocument) => void
    }> = [
      {
        label: 'step 1: overshoot wall_u_v_2_1',
        applyLive: () =>
          useScene.getState().updateNode('wall_u_v_2_1' as AnyNodeId, { end: [7.74, 8.11] }),
        applyOracle: (doc) =>
          doc.transact(local, (tx) =>
            tx.updateNode('wall_u_v_2_1' as AnyNodeId, { end: [7.74, 8.11] }),
          ),
      },
      {
        label: 'step 2: delete wall_u_h_1_0',
        applyLive: () =>
          useScene.document.transact(local, (tx) => tx.deleteNode('wall_u_h_1_0' as AnyNodeId)),
        applyOracle: (doc) =>
          doc.transact(local, (tx) => tx.deleteNode('wall_u_h_1_0' as AnyNodeId)),
      },
      {
        label: 'step 3: overlap wall_u_v_0_0 onto wall_u_v_0_1',
        applyLive: () =>
          useScene.getState().updateNode('wall_u_v_0_0' as AnyNodeId, { end: [-0.02, 4.13] }),
        applyOracle: (doc) =>
          doc.transact(local, (tx) =>
            tx.updateNode('wall_u_v_0_0' as AnyNodeId, { end: [-0.02, 4.13] }),
          ),
      },
    ]

    for (const step of steps) {
      const before = useScene.document.snapshot()
      env.topologyEvents.length = 0
      step.applyLive()
      expect(
        env.topologyEvents.map((e) => e.levelId),
        `${step.label} reconciled l1`,
      ).toEqual([fx.l1])
      const live = env.live()
      const oracle = fullReconcileOracle(before, fx.levels, step.applyOracle)

      assertConstructionPopulated(live, fx.levels, step.label)
      for (const levelId of fx.levels) {
        expect(canonicalLevelStructure(live, levelId), `${step.label} ${levelId}`).toEqual(
          canonicalLevelStructure(oracle, levelId),
        )
        const liveSupport = slabSupportForLevel(live, levelId, false)
        assertSupportPopulated(liveSupport, `${step.label} slab ${levelId}`)
        expect(liveSupport, `${step.label} slab ${levelId}`).toEqual(
          slabSupportForLevel(oracle, levelId, true),
        )
      }
      expect(env.spaces(), `${step.label} spaces`).toEqual(expectedSpacesForLevels(live, fx.levels))
    }

    // After step 3, wall_u_v_0_1 must still be present (unmerged) and upper floor must retain
    // all 3 rooms, interior sides on wall_u_v_1_0, and full auto floor/ceiling surfaces.
    const finalLive = env.live()
    expect(finalLive.wall_u_v_0_1?.type).toBe('wall')
    const upperStructure = canonicalLevelStructure(finalLive, fx.l1)
    expect(upperStructure.zone).toHaveLength(3)
    expect(upperStructure.ceiling).toHaveLength(3)
    expect(upperStructure.slab.length).toBeGreaterThan(0)
    expect(Object.values(env.spaces()).filter((space) => space.levelId === fx.l1)).toHaveLength(3)
    const wallU10 = finalLive.wall_u_v_1_0 as WallNode
    expect(wallU10.frontSide).toBe('interior')
    expect(wallU10.backSide).toBe('interior')

    // Also verify `floorRoomFaces` (which uses `RoomTopologyIndex.syncBoundaries`) matches cold
    // extraction across the exact same sequence on a fresh level key (no seeded cache hit).
    const syncLevelId = 'level_upper_sync_reg' as AnyNodeId
    const upperWalls = new Map(
      levelBoundaries(fx.nodes, fx.l1)
        .filter((node): node is WallNode => node.type === 'wall')
        .map((wall) => [
          wall.id,
          {
            ...structuredClone(wall),
            id: `${wall.id}_sync` as WallNode['id'],
            parentId: syncLevelId,
          },
        ]),
    )
    const checkSync = (label: string) => {
      const list = [...upperWalls.values()]
      const incremental = floorRoomFaces(list)
        .map((r) => r.id)
        .sort()
      const cold = extractRooms(structuredClone(list), { bypassCache: true })
        .map((r) => r.id)
        .sort()
      expect(incremental, `floorRoomFaces ${label}`).toEqual(cold)
      return incremental
    }
    expect(checkSync('init')).toHaveLength(4)
    upperWalls.set('wall_u_v_2_1', {
      ...upperWalls.get('wall_u_v_2_1')!,
      end: [7.74, 8.11],
    })
    expect(checkSync('step 1')).toHaveLength(4)
    upperWalls.delete('wall_u_h_1_0')
    expect(checkSync('step 2')).toHaveLength(3)
    upperWalls.set('wall_u_v_0_0', {
      ...upperWalls.get('wall_u_v_0_0')!,
      end: [-0.02, 4.13],
    })
    expect(checkSync('step 3')).toHaveLength(3)
  })

  test('floorRoomFaces does not retain disposed tracked proxies or alias mutable boundaries', () => {
    const levelId = 'level_proxy_reg' as AnyNodeId
    const building = BuildingNode.parse({ id: 'building_proxy_reg', children: [levelId] })
    const level = LevelNode.parse({ id: levelId, parentId: building.id, level: 0, height: 3 })
    const wS = WallNode.parse({
      id: 'wall_pr_s',
      parentId: levelId,
      start: [0, 0],
      end: [8, 0],
      thickness: 0.2,
    })
    const wE = WallNode.parse({
      id: 'wall_pr_e',
      parentId: levelId,
      start: [8, 0],
      end: [8, 4],
      thickness: 0.2,
    })
    const wN = WallNode.parse({
      id: 'wall_pr_n',
      parentId: levelId,
      start: [8, 4],
      end: [0, 4],
      thickness: 0.2,
    })
    const wW = WallNode.parse({
      id: 'wall_pr_w',
      parentId: levelId,
      start: [0, 4],
      end: [0, 0],
      thickness: 0.2,
    })
    const sepA = SeparatorNode.parse({
      id: 'separator_pr_a',
      parentId: levelId,
      start: [3, 0],
      end: [3, 1],
    })
    const sepB = SeparatorNode.parse({
      id: 'separator_pr_b',
      parentId: levelId,
      start: [3, 1],
      end: [8, 1],
    })
    const nodes: Record<string, AnyNode> = {
      [building.id]: building,
      [level.id]: level,
      [wS.id]: wS,
      [wE.id]: wE,
      [wN.id]: wN,
      [wW.id]: wW,
      [sepA.id]: sepA,
      [sepB.id]: sepB,
    }
    const env = createSceneEnvironment('detached-proxy-reg')
    const recorder = new DependencyRecorder()
    const reader = createDocumentReader(
      {
        nodes: () => nodes,
        collections: () => ({}),
        materials: () => ({}),
        rootNodeIds: () => [building.id],
        installedPlugins: () => [],
        assertActive: () => env.assertActive(),
      },
      recorder,
    )
    const trackedBoundaries = [
      reader.nodes[wS.id],
      reader.nodes[wE.id],
      reader.nodes[wN.id],
      reader.nodes[wW.id],
      reader.nodes[sepA.id],
      reader.nodes[sepB.id],
    ] as (WallNode | SeparatorNode)[]
    const first = floorRoomFaces(trackedBoundaries)
    expect(first).toHaveLength(2)
    // Tracked geometry reads must still be recorded on the originating reader.
    const recordedWallS = recorder
      .dependencies()
      .find((dep) => dep.kind === 'node' && dep.id === wS.id)
    expect(recordedWallS && recordedWallS.kind === 'node' ? recordedWallS.fields : []).toContain(
      'start',
    )

    // Disposing the detached environment invalidates every proxy returned by `reader`.
    env.dispose()
    expect(() => trackedBoundaries[0]!.type).toThrow()

    // A subsequent call on the same level key with changed geometry must not touch disposed proxies.
    const mutableBoundaries = [
      structuredClone(wS),
      structuredClone(wE),
      structuredClone(wN),
      structuredClone(wW),
      { ...structuredClone(sepA), start: [4, 0] as Pt, end: [4, 1] as Pt },
      { ...structuredClone(sepB), start: [4, 1] as Pt, end: [8, 1] as Pt },
    ]
    const afterDispose = floorRoomFaces(mutableBoundaries)
    const coldAfterDispose = extractRooms(structuredClone(mutableBoundaries), { bypassCache: true })
    expect(afterDispose.map((r) => r.id).sort()).toEqual(coldAfterDispose.map((r) => r.id).sort())
    expect(afterDispose).toHaveLength(2)

    // In-place coordinate mutation of unfrozen boundaries must not alias cached index walls.
    mutableBoundaries[4]!.start[0] = 5
    mutableBoundaries[4]!.end[0] = 5
    mutableBoundaries[5]!.start[0] = 5
    const afterInPlaceMutation = floorRoomFaces(mutableBoundaries)
    const coldAfterMutation = extractRooms(structuredClone(mutableBoundaries), {
      bypassCache: true,
    })
    expect(afterInPlaceMutation.map((r) => r.id).sort()).toEqual(
      coldAfterMutation.map((r) => r.id).sort(),
    )
    expect(afterInPlaceMutation.map((r) => r.id).sort()).not.toEqual(
      afterDispose.map((r) => r.id).sort(),
    )
  })
})
