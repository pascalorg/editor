// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  DoorNode,
  getLevelElevations,
  LevelNode,
  reconcileSceneStructure,
  SceneDocument,
  SiteNode,
  WallNode,
  WindowNode,
  type ZoneNode,
} from '@pascal-app/core'
import { Box3, BoxGeometry, Color, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { benchmarkHouse } from './build.bench'
import { documentRoomOpening } from './document-openings'
import { DocumentWallCache } from './document-wall-cache'
import { RoomLighting, type RoomSceneInput } from './rooms'

const local = { origin: 'local', history: 'record' } as const

const sky = [
  () => new Color(0.5, 0.6, 0.8),
  new Vector3(1, 1, 0).normalize(),
  new Color(1, 0.9, 0.8),
  2,
] as const

function drain(lighting: RoomLighting, input: RoomSceneInput) {
  const job = lighting.prepare(input)
  while (!job.advance()) {}
  job.commit()
}

function textures(lighting: RoomLighting) {
  const uniforms = (lighting as any).u
  return {
    map: Object.fromEntries(
      Object.entries(lighting.map.u).map(([key, node]: [string, any]) => [
        key,
        node.value?.image
          ? Array.from(node.value.image.data)
          : (node.value?.toArray?.() ?? node.value),
      ]),
    ),
    lighting: Object.fromEntries(
      Object.entries(uniforms).map(([key, node]: [string, any]) => [
        key,
        node.value?.image ? Array.from(node.value.image.data) : node.value,
      ]),
    ),
  }
}

function assertFullParity(lighting: RoomLighting, input: RoomSceneInput, label: string) {
  lighting.updateSky(...sky)
  const full = new RoomLighting()
  try {
    full.build(input)
    full.updateSky(...sky)
    expect(textures(lighting), `${label} textures`).toEqual(textures(full))
    expect(lighting.openings, `${label} openings`).toEqual(full.openings)
    expect(lighting.portals, `${label} portals`).toEqual(full.portals)
    expect(lighting.rooms, `${label} rooms`).toEqual(full.rooms)
  } finally {
    full.dispose()
  }
}

type Pt = [number, number]
type Nodes = Record<string, AnyNode>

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

function buildMultiLevelWallDocument() {
  const site = SiteNode.parse({ id: 'site_dl_ml' })
  const building = BuildingNode.parse({ id: 'building_dl_ml', parentId: site.id })
  const l0 = LevelNode.parse({ id: 'level_dl_0', parentId: building.id, level: 0, height: 3 })
  const l1 = LevelNode.parse({ id: 'level_dl_1', parentId: building.id, level: 1, height: 3 })
  const l2 = LevelNode.parse({ id: 'level_dl_2', parentId: building.id, level: 2, height: 3 })
  site.children = [building.id]
  building.children = [l0.id, l1.id, l2.id]
  const nodes: Nodes = {
    [site.id]: site,
    [building.id]: building,
    [l0.id]: l0,
    [l1.id]: l1,
    [l2.id]: l2,
  }

  // 4 bays along X (0..16), 2 bays along Z (0..8) on each of 3 levels (24 rooms total).
  // wall_ml_bound at x=4, z=0..4 lives on l0 and bounds both l0 and l1 (not l2).
  for (const [idx, lv] of [l0, l1, l2].entries()) {
    const p = `dl${idx}`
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
      addWall(nodes, lv, `wall_${p}_v_1_0`, [4, 0], [4, 4], { thickness: 0.14 })
    }
    addWall(nodes, lv, `wall_${p}_v_1_1`, [4, 4], [4, 8], { thickness: 0.14 })

    // Add an interior door on x=8 (between rooms) and exterior windows on z=0 per level.
    const doorHost = nodes[`wall_${p}_v_2_0`] as WallNode
    put(
      nodes,
      doorHost,
      DoorNode.parse({
        id: `door_${p}_mid`,
        parentId: doorHost.id,
        position: [2, 1.05, 0],
        width: 0.9,
        height: 2.1,
      }),
    )
    const winHost = nodes[`wall_${p}_h_0_right`] as WallNode
    put(
      nodes,
      winHost,
      WindowNode.parse({
        id: `window_${p}_ext`,
        parentId: winHost.id,
        position: [2, 1.5, 0],
        width: 1.2,
        height: 1.2,
      }),
    )
  }

  const mlWall = addWall(nodes, l0, 'wall_ml_bound', [4, 0], [4, 4], {
    thickness: 0.16,
    top: { target: l1.id, feature: 'top', offset: 0 },
  })
  // Door on ground floor and window on upper floor hosted by the multi-level wall.
  put(
    nodes,
    mlWall,
    DoorNode.parse({
      id: 'door_ml_l0',
      parentId: mlWall.id,
      position: [2, 1.05, 0],
      width: 0.9,
      height: 2.1,
    }),
  )
  put(
    nodes,
    mlWall,
    DoorNode.parse({
      id: 'door_ml_l1',
      parentId: mlWall.id,
      position: [2, 4.05, 0],
      width: 0.9,
      height: 2.1,
    }),
  )

  const doc = new SceneDocument()
  doc.transact(local, (tx) => tx.createNodes(Object.values(nodes).map((node) => ({ node }))))
  doc.history.clear()

  return {
    doc,
    levelIds: [l0.id, l1.id, l2.id],
    l0: l0.id,
    l1: l1.id,
    l2: l2.id,
    boundWallId: 'wall_ml_bound' as AnyNodeId,
  }
}

const coverMaterial = new MeshBasicMaterial()

function roomInputFromDocument(
  nodes: Readonly<Record<string, AnyNode>>,
  levelIds: string[],
  wallCache: DocumentWallCache,
  coverMeshes: Map<string, Mesh>,
): RoomSceneInput {
  let mint = 0
  const reconciled = reconcileSceneStructure({
    nodes: structuredClone({ ...nodes }),
    levelIds,
    mintId: (kind) => `${kind}_dl_${++mint}`,
  }).nodes
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const levelIndex = new Map(levelIds.map((id, index) => [id, index]))
  const levels = levelIds.map((id) => ({
    y: elevations.get(id)?.baseY ?? 0,
    building: 0,
  }))

  const zones: RoomSceneInput['zones'] = []
  const covers: RoomSceneInput['covers'] = []
  for (const node of Object.values(reconciled)) {
    if (node.type === 'zone' && node.parentId && levelIndex.has(node.parentId)) {
      const li = levelIndex.get(node.parentId)!
      // Stable zone id by level + rounded centroid so unchanged rooms keep identity across edits.
      const cx = node.polygon.reduce((sum, [x]) => sum + x, 0) / Math.max(1, node.polygon.length)
      const cz = node.polygon.reduce((sum, [, z]) => sum + z, 0) / Math.max(1, node.polygon.length)
      const zoneId = `z_${li}_${Math.round(cx)}_${Math.round(cz)}`
      zones.push({
        id: zoneId,
        levelIndex: li,
        polygon: (node as ZoneNode).polygon.map(([x, z]) => [x, z]),
        holes: (node as ZoneNode).holes?.map((ring) => ring.map(([x, z]) => [x, z])),
      })
    }
  }
  zones.sort((a, b) => a.id.localeCompare(b.id))

  // One ceiling slab per level spanning the whole footprint, positioned at level top Y.
  for (const [li, id] of levelIds.entries()) {
    const info = elevations.get(id)
    const ceilingY = (info?.baseY ?? li * 3) + (info?.height ?? 3) - 0.1
    let mesh = coverMeshes.get(id)
    if (!mesh) {
      mesh = new Mesh(new BoxGeometry(16.4, 0.2, 8.4), coverMaterial)
      coverMeshes.set(id, mesh)
    }
    mesh.position.set(8, ceilingY, 4)
    mesh.updateMatrixWorld(true)
    covers.push({ object: mesh, kind: 'ceiling' })
  }

  const documentWalls = wallCache.read(nodes, levelIds)
  const openings: RoomSceneInput['openings'] = []
  for (const node of Object.values(nodes)) {
    if (node.type !== 'door' && node.type !== 'window') continue
    openings.push({
      id: node.id,
      kind: node.type,
      // Fresh Object3D per rebuild (new uuid), matching liveRoomScene's documentRoomOpening path.
      object: documentRoomOpening(node, nodes),
    })
  }
  openings.sort((a, b) => a.id.localeCompare(b.id))

  return {
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(16, 12, 8)),
    levels,
    zones,
    covers,
    walls: [],
    documentWalls,
    openings,
    lamps: [],
    virtualLampsOn: true,
  }
}

describe('Cut 5 incremental daylight parity and work-done bounds', () => {
  // Four incremental and four full builds can exceed Bun's 5s default on shared CI runners.
  // The counters below enforce the work budget independently of runner speed.
  test('house fixture: wall move, undo, and level height edit match full build with bounded tile/room work', () => {
    const input = benchmarkHouse()
    const lighting = new RoomLighting()
    try {
      drain(lighting, input)
      assertFullParity(lighting, input, 'house initial')
      const initialTextures = textures(lighting)
      const initialRooms = structuredClone(lighting.rooms)
      const initialOpenings = structuredClone(lighting.openings)
      const initialPortals = structuredClone(lighting.portals)
      const totalTiles = lighting.map.builtTiles

      // 1. Wall move + adjacent zone polygon adjustment on ground floor.
      const movedWall = input.walls[0]!.object
      const origWallX = movedWall.position.x
      const room0 = input.zones[0]!
      const room1 = input.zones[1]!
      const origRoom0Poly = room0.polygon.map(([x, z]): Pt => [x, z])
      const origRoom1Poly = room1.polygon.map(([x, z]): Pt => [x, z])

      movedWall.position.x = origWallX + 0.25
      movedWall.updateMatrixWorld(true)
      room0.polygon = [
        [0, 0],
        [4.25, 0],
        [4.25, 4],
        [0, 4],
      ]
      room1.polygon = [
        [4.25, 0],
        [8, 0],
        [8, 4],
        [4.25, 4],
      ]

      drain(lighting, input)
      assertFullParity(lighting, input, 'house wall move')

      // Cut 5 work-done assertions: unchanged tiles, rooms, opening tiles, opening pairs, and glass reused.
      expect(lighting.map.builtTiles).toBeLessThan(Math.floor(totalTiles * 0.25))
      expect(lighting.map.reusedTiles).toBeGreaterThan(lighting.map.builtTiles * 3)
      expect(lighting.reusedRooms).toBeGreaterThanOrEqual(45)
      expect(lighting.testedOpeningTiles).toBeLessThan(Math.floor(totalTiles * 0.25))
      expect(lighting.reusedOpeningTiles).toBeGreaterThan(lighting.testedOpeningTiles * 3)
      expect(lighting.reusedOpeningPairs).toBeGreaterThan(lighting.recomputedOpeningPairs)
      expect(lighting.reusedGlassPortals).toBe(96)

      // 2. Undo restores wall and zones identically to initial & full build.
      movedWall.position.x = origWallX
      movedWall.updateMatrixWorld(true)
      room0.polygon = origRoom0Poly
      room1.polygon = origRoom1Poly

      drain(lighting, input)
      assertFullParity(lighting, input, 'house undo')
      expect(textures(lighting)).toEqual(initialTextures)
      expect(lighting.rooms).toEqual(initialRooms)
      expect(lighting.openings).toEqual(initialOpenings)
      expect(lighting.portals).toEqual(initialPortals)

      // 3. Level height edit (shift upper level y from 3 to 3.5 and lift level-1 elements by +0.5).
      input.levels[1]!.y = 3.5
      for (const wall of input.walls) {
        if (wall.levelIndex === 1) {
          wall.object.position.y += 0.5
          wall.object.updateMatrixWorld(true)
        }
      }
      for (let i = 24; i < 48; i++) {
        input.covers[i]!.object.position.y += 0.5
        input.covers[i]!.object.updateMatrixWorld(true)
        input.lamps[i]!.position.y += 0.5
      }
      for (let i = 48; i < input.covers.length; i++) {
        input.covers[i]!.object.position.y += 0.5
        input.covers[i]!.object.updateMatrixWorld(true)
      }
      for (const opening of input.openings) {
        const idx = Number(opening.id.split('-')[1])
        if (idx >= 24) {
          opening.object.position.y += 0.5
          opening.object.updateMatrixWorld(true)
        }
      }

      drain(lighting, input)
      assertFullParity(lighting, input, 'house level height edit')
      // Ground-level map tiles, opening tiles, and glass portals stay reused when upper level shifts.
      // (Note: ground rooms' coverY genuinely changes because the roof above level 1 moved up.)
      expect(lighting.map.reusedTiles).toBeGreaterThanOrEqual(Math.floor(totalTiles * 0.45))
      expect(lighting.reusedOpeningTiles).toBeGreaterThanOrEqual(Math.floor(totalTiles * 0.45))
      expect(lighting.reusedGlassPortals).toBeGreaterThanOrEqual(48)
    } finally {
      lighting.dispose()
    }
  }, 20_000)

  test('multi-level-wall fixture: wall move, undo, and level height edit match full build with bounded work', () => {
    const fx = buildMultiLevelWallDocument()
    const wallCache = new DocumentWallCache()
    const coverMeshes = new Map<string, Mesh>()
    const lighting = new RoomLighting()
    try {
      const initialInput = roomInputFromDocument(
        fx.doc.snapshot().nodes,
        fx.levelIds,
        wallCache,
        coverMeshes,
      )
      drain(lighting, initialInput)
      assertFullParity(lighting, initialInput, 'ml initial')
      const initialTextures = textures(lighting)
      const initialOpenings = structuredClone(lighting.openings)
      const initialPortals = structuredClone(lighting.portals)
      const totalTiles = lighting.map.builtTiles

      // 1. Move multi-level wall (bounds l0 and l1, leaves l2 and right bays untouched).
      fx.doc.transact(local, (tx) =>
        tx.updateNode(fx.boundWallId, { start: [4.6, 0], end: [4.6, 4] }),
      )
      const movedInput = roomInputFromDocument(
        fx.doc.snapshot().nodes,
        fx.levelIds,
        wallCache,
        coverMeshes,
      )
      drain(lighting, movedInput)
      assertFullParity(lighting, movedInput, 'ml wall move')

      // Bounded work: untouched level (l2) + right wing tiles, rooms, opening tiles & fresh document openings reused.
      expect(lighting.map.reusedTiles).toBeGreaterThan(lighting.map.builtTiles)
      expect(lighting.map.builtTiles).toBeLessThan(Math.floor(totalTiles * 0.45))
      expect(lighting.reusedRooms).toBeGreaterThanOrEqual(16)
      expect(lighting.reusedOpeningTiles).toBeGreaterThan(lighting.testedOpeningTiles)
      // All 3 exterior windows on untouched walls are reused despite fresh documentRoomOpening Object3Ds.
      expect(lighting.reusedGlassPortals).toBeGreaterThanOrEqual(3)

      // 2. Undo restores both bounded levels identically to full build & initial state.
      fx.doc.history.undo()
      const undoneInput = roomInputFromDocument(
        fx.doc.snapshot().nodes,
        fx.levelIds,
        wallCache,
        coverMeshes,
      )
      drain(lighting, undoneInput)
      assertFullParity(lighting, undoneInput, 'ml undo')
      expect(textures(lighting)).toEqual(initialTextures)
      expect(lighting.openings).toEqual(initialOpenings)
      expect(lighting.portals).toEqual(initialPortals)

      // 3. Level height edit on l0 (3 -> 3.6): multi-level wall height extends, l1/l2 rise by +0.6.
      fx.doc.transact(local, (tx) => tx.updateNode(fx.l0 as AnyNodeId, { height: 3.6 }))
      const raisedInput = roomInputFromDocument(
        fx.doc.snapshot().nodes,
        fx.levelIds,
        wallCache,
        coverMeshes,
      )
      drain(lighting, raisedInput)
      assertFullParity(lighting, raisedInput, 'ml level height edit')
      // Plan footprints are unchanged on all 3 levels -> 100% of map tiles are reused.
      expect(lighting.map.builtTiles).toBe(0)
      expect(lighting.map.reusedTiles).toBe(totalTiles)
    } finally {
      lighting.dispose()
    }
  })
})
