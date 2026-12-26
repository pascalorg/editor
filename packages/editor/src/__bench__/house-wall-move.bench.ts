/**
 * Headless house-sized wall move commit & undo benchmark.
 *
 * Generates a deterministic ~1,200-element, 3-level, ~180-wall house scene (or loads a JSON
 * fixture passed via `--scene <path>`) and times a wall move commit and its undo through the
 * real SceneDocument / useScene store path, with per-phase non-rendering CPU breakdown and an
 * optional derived-output parity dump/verify mode (`--dump <path>` / `--verify <path>`).
 *
 * Run from repo root:
 *   PASCAL_BLENDER=/nonexistent bun run packages/editor/src/__bench__/house-wall-move.bench.ts
 */

import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  beginSceneHistoryPauseSession,
  buildWallFinishLayout,
  CeilingNode,
  ColumnNode,
  calculateWallMiters,
  DoorNode,
  editRecord,
  extractRooms,
  findOpenWallEnds,
  floorRoomFaces,
  getPlannedLinkedWallUpdates,
  getRenderableSlabPolygon,
  getWallLevelZones,
  getWallPlaneTop,
  groundSeat,
  ItemNode,
  initializeWallLayout,
  initSpaceDetectionSync,
  initSpatialGridSync,
  isNativeDoor,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  isRailingWall,
  LevelNode,
  levelGradeStanding,
  liftedManualSlab,
  loadPlugin,
  nodeRegistry,
  openingExteriorFace,
  planWallEndRejoins,
  planWallJoinEdit,
  planWallMoveJunctions,
  prepareSlabPolygonContext,
  type RevealLayout,
  RoofNode,
  RoofSegmentNode,
  readWallJoins,
  reconcileLevelStructure,
  reconcileSceneStructure,
  resolveMovedWallSupportSlabPatch,
  roomSideFaces,
  roomWallInputs,
  SceneDocument,
  SiteNode,
  SlabNode,
  scopeSlabPolygonContext,
  slabPolygonContextForLevel,
  spatialGridManager,
  subscribeSceneCommits,
  useScene,
  WallNode,
  WindowNode,
  wallSupportForNodes,
  ZoneNode,
} from '@pascal-app/core'
import { FAMILY_VERSIONS, normalizeScene } from '@pascal-app/core/scene-migrations'
import { isElementNode } from '@pascal-app/core/schema'
import {
  buildWindowPreviewMesh,
  commitEditCandidates,
  commitRevealCandidates,
  disposeObject3DResources,
  geometryShapeHash,
  poseWindowMovingParts,
} from '@pascal-app/viewer'
import {
  buildPlainCeilingGeometry,
  buildPlainDoorGeometry,
  buildPlainWindowGeometry,
  generateExtrudedWall,
  generateSlabGeometry,
  resolveCeilingGeometryDependencies,
  resolveDoorGeometryDependencies,
  resolveWindowGeometryDependencies,
} from '@pascal-app/viewer/geometry'
import { RoomSelectionIndex } from '@pascal-app/viewer/ui'
import { Group, type Object3D } from 'three'
import { analyseOpenWallEnds } from '../hooks/use-open-wall-ends'
import useEditor from '../store/use-editor'

globalThis.requestAnimationFrame = () => 0
globalThis.cancelAnimationFrame = () => {}
if (!('localStorage' in globalThis)) {
  const mem = new Map<string, string>()
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => mem.set(k, String(v)),
    removeItem: (k: string) => mem.delete(k),
    clear: () => mem.clear(),
    key: (i: number) => [...mem.keys()][i] ?? null,
    get length() {
      return mem.size
    },
  }
}

type SceneFixture = {
  nodes: Record<AnyNodeId, AnyNode>
  rootNodeIds: AnyNodeId[]
  buildingId: string
  groundLevelId: string
  targetWallId: WallNode['id']
  moveDelta: [number, number]
}

const WINDOW_VARIANT_CONFIGS: ReadonlyArray<Partial<WindowNode>> = [
  { windowType: 'single-hung', operationState: 0.25 },
  { windowType: 'double-hung', operationState: 0.35 },
  { windowType: 'sliding', operationState: 0.4 },
  {
    windowType: 'casement',
    casementStyle: 'single',
    hingesSide: 'left',
    openingDirection: 'outward',
    operationState: 0.5,
  },
  {
    windowType: 'casement',
    casementStyle: 'french',
    openingDirection: 'inward',
    operationState: 0.5,
    shutters: 'louvered',
    shutterOpen: 0.6,
  },
  {
    windowType: 'tilt-turn',
    tiltTurnMode: 'turn',
    hingesSide: 'right',
    operationState: 0.5,
  },
  {
    windowType: 'tilt-turn',
    tiltTurnMode: 'tilt',
    operationState: 0.5,
    shutters: 'panel',
    shutterWidth: 0.85,
    shutterOpen: 0.4,
  },
  {
    windowType: 'awning',
    openingDirection: 'outward',
    awningDirection: 'up',
    operationState: 0.4,
  },
  { windowType: 'hopper', operationState: 0.4 },
  { windowType: 'louvered', operationState: 0.5 },
  { windowType: 'fixed', shutters: 'board-batten', shutterOpen: 0.7 },
  { windowType: 'fixed' },
]

const WINDOW_MOVING_PART_NAMES = [
  'shutter-left',
  'shutter-right',
  'shutter-outer',
  'casement-window-sash',
  'french-casement-left-sash',
  'french-casement-right-sash',
  'sliding-window-active-panel',
  'single-hung-active-sash',
  'double-hung-top-sash',
  'double-hung-bottom-sash',
  'louvered-window-slats',
  'awning-window-sash',
  'hopper-window-sash',
  'tilt-turn-window-sash',
] as const

const WINDOW_MOVING_PART_SET = new Set<string>(WINDOW_MOVING_PART_NAMES)

type RevealPayload = {
  reveal: ReturnType<typeof commitRevealCandidates>
  edit: ReturnType<typeof commitEditCandidates>
}

async function registerBenchRevealKinds(): Promise<() => void> {
  const restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  const kind = (
    type: keyof typeof FAMILY_VERSIONS,
    schema: unknown,
    category: string,
    capabilities?: {
      reveal?: unknown
      revealOnEdit?: readonly string[]
      revealLayout?: RevealLayout
    },
  ) =>
    ({
      kind: type,
      schemaVersion: FAMILY_VERSIONS[type] ?? 1,
      elementBase: isElementNode({ type }),
      schema,
      category,
      defaults: () => ({}),
      capabilities: capabilities ?? {},
      geometry: () => new Group(),
    }) as unknown as AnyNodeDefinition

  await loadPlugin({
    id: 'bench:reveal-capabilities',
    apiVersion: 1,
    nodes: [
      kind('site', SiteNode, 'site'),
      kind('building', BuildingNode, 'site'),
      kind('level', LevelNode, 'site'),
      kind('zone', ZoneNode, 'site', {
        revealLayout: { room: (node) => (node.type === 'zone' ? node.polygon : null) },
      }),
      kind('wall', WallNode, 'structure', {
        reveal: { phase: 'structure', style: 'rise' },
        revealLayout: { line: (node) => (isNativeWall(node) ? [node.start, node.end] : null) },
        revealOnEdit: ['start', 'end', 'curveOffset', 'height', 'thickness'],
      }),
      kind('slab', SlabNode, 'structure', {
        reveal: { phase: 'foundation', style: 'settle', height: 0.08 },
        revealOnEdit: ['polygon', 'holes', 'elevation', 'thickness', 'recessed'],
      }),
      kind('ceiling', CeilingNode, 'structure', {
        reveal: { phase: 'roof', style: 'settle', height: 0.08 },
        revealOnEdit: ['polygon', 'holes', 'height'],
      }),
      kind('door', DoorNode, 'structure', {
        reveal: { phase: 'openings', style: 'cut' },
        revealOnEdit: ['position', 'width', 'height'],
      }),
      kind('window', WindowNode, 'structure', {
        reveal: { phase: 'openings', style: 'cut' },
        revealOnEdit: ['position', 'width', 'height', 'openingShape', 'windowType'],
      }),
      kind('roof', RoofNode, 'structure', {
        reveal: { phase: 'roof', style: 'assemble', height: 4 },
      }),
      kind('roof-segment', RoofSegmentNode, 'structure', {
        revealOnEdit: ['roofType', 'width', 'depth', 'wallHeight', 'pitch'],
      }),
      kind('column', ColumnNode, 'structure', {
        reveal: { phase: 'structure', style: 'drop', height: 4 },
        revealOnEdit: ['height', 'radius', 'width', 'depth'],
      }),
      kind('item', ItemNode, 'furnishing', {
        reveal: { phase: 'furnishing', style: 'drop', height: 0.3 },
        revealOnEdit: ['scale'],
      }),
    ],
  })
  return restore
}

function buildRepresentativeWindowMeshes(
  nodes: Readonly<Record<string, AnyNode>>,
): Map<string, Object3D> {
  const meshes = new Map<string, Object3D>()
  const windows = Object.values(nodes)
    .filter((n): n is WindowNode => isNativeWindow(n))
    .sort((a, b) => a.id.localeCompare(b.id))
  for (let i = 0; i < windows.length; i += 1) {
    const win = windows[i]!
    const mesh = buildWindowPreviewMesh(win)
    // Exercise both cached live-scene meshes and detached meshes falling back to openingExteriorFace.
    if (i % 2 === 0) delete mesh.userData.windowExteriorSign
    meshes.set(win.id, mesh)
  }
  return meshes
}

function roundTransformCoord(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6
  return Object.is(rounded, -0) ? 0 : rounded
}

function snapshotWindowPoseParts(mesh: Object3D | undefined) {
  if (!mesh) return []
  const parts: Array<{
    name: string
    position: [number, number, number]
    rotation: [number, number, number]
    slatRotationsX?: number[]
  }> = []
  mesh.traverse((child) => {
    if (!WINDOW_MOVING_PART_SET.has(child.name)) return
    const entry: {
      name: string
      position: [number, number, number]
      rotation: [number, number, number]
      slatRotationsX?: number[]
    } = {
      name: child.name,
      position: [
        roundTransformCoord(child.position.x),
        roundTransformCoord(child.position.y),
        roundTransformCoord(child.position.z),
      ],
      rotation: [
        roundTransformCoord(child.rotation.x),
        roundTransformCoord(child.rotation.y),
        roundTransformCoord(child.rotation.z),
      ],
    }
    if (child.name === 'louvered-window-slats') {
      entry.slatRotationsX = child.children.map((slat) => roundTransformCoord(slat.rotation.x))
    }
    parts.push(entry)
  })
  return parts
}

function encodeTerrainHeights(cols: number, rows: number, step: number): string {
  const samples = new Int16Array(cols * rows)
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      // Gentle graded lot slope (-0.08m to +0.08m) so site terrain queries are genuinely active.
      const heightM = (c - cols / 2) * 0.004 + (r - rows / 2) * 0.002
      samples[r * cols + c] = Math.round(heightM / step)
    }
  }
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64')
}

function createSyntheticHouseScene(): SceneFixture {
  const nodes: Record<string, AnyNode> = {}
  const add = <T extends AnyNode>(node: T): T => {
    nodes[node.id] = node
    return node
  }

  const buildingId = 'building_bench' as AnyNodeId
  const groundId = 'level_bench_ground' as AnyNodeId
  const upperId = 'level_bench_upper' as AnyNodeId
  const roofLevelId = 'level_bench_roof' as AnyNodeId
  const siteId = 'site_bench' as AnyNodeId

  const groundChildren: AnyNodeId[] = []
  const upperChildren: AnyNodeId[] = []
  const roofChildren: AnyNodeId[] = []

  const terrainCols = 33
  const terrainRows = 33
  const terrainStep = 0.01
  add(
    SiteNode.parse({
      id: siteId,
      name: 'Bench Site',
      polygon: {
        type: 'polygon',
        points: [
          [-24, -24],
          [40, -24],
          [40, 40],
          [-24, 40],
        ],
      },
      terrain: {
        type: 'heightfield',
        origin: [-24, -24],
        spacing: 2,
        cols: terrainCols,
        rows: terrainRows,
        step: terrainStep,
        heights: encodeTerrainHeights(terrainCols, terrainRows, terrainStep),
      },
      children: [buildingId],
    }),
  )

  add(
    BuildingNode.parse({
      id: buildingId,
      name: 'Bench House',
      parentId: siteId,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      children: [groundId, upperId, roofLevelId],
    }),
  )

  // Ground floor: 7x5 room grid (35 rooms, 3m x 3m bays) with subdivided walls to reach ~142 walls.
  // Columns 0..6 (x = 0..21), rows 0..4 (z = 0..15). Column 6 is a sunken garage wing (-0.18m).
  const cols = 7
  const rows = 5
  const bayW = 3.2
  const bayD = 3.2
  let wallSeq = 0
  let doorSeq = 0
  let windowSeq = 0
  let slabSeq = 0
  let ceilingSeq = 0
  let zoneSeq = 0
  let itemSeq = 0
  let colSeq = 0

  const groundWalls: WallNode[] = []
  const addWall = (
    levelId: AnyNodeId,
    levelChildren: AnyNodeId[],
    start: [number, number],
    end: [number, number],
    thickness: number,
    outList?: WallNode[],
  ): WallNode => {
    const id = `wall_bench_${++wallSeq}` as WallNode['id']
    const wall = add(
      WallNode.parse({
        id,
        parentId: levelId,
        start,
        end,
        thickness,
        children: [],
      }),
    )
    levelChildren.push(id)
    outList?.push(wall)
    return wall
  }

  // Horizontal grid walls on ground level: subdivide segments for ~142 ground walls (~180 total).
  for (let r = 0; r <= rows; r += 1) {
    const z = r * bayD
    const exterior = r === 0 || r === rows
    for (let c = 0; c < cols; c += 1) {
      const x0 = c * bayW
      const x1 = (c + 1) * bayW
      const thickness = exterior ? 0.2 : c === cols - 1 ? 0.24 : 0.12
      if ((r + c) % 3 !== 2) {
        const xm = (x0 + x1) / 2
        addWall(groundId, groundChildren, [x0, z], [xm, z], thickness, groundWalls)
        addWall(groundId, groundChildren, [xm, z], [x1, z], thickness, groundWalls)
      } else {
        addWall(groundId, groundChildren, [x0, z], [x1, z], thickness, groundWalls)
      }
    }
  }

  // Vertical grid walls on ground level.
  let targetWallId: WallNode['id'] = '' as WallNode['id']
  for (let c = 0; c <= cols; c += 1) {
    const x = c * bayW
    const exterior = c === 0 || c === cols
    for (let r = 0; r < rows; r += 1) {
      const z0 = r * bayD
      const z1 = (r + 1) * bayD
      const thickness = exterior ? 0.2 : c === cols - 1 ? 0.24 : 0.12
      if (c === 3 && r === 2) {
        // Interior partition wall we will move horizontally by +0.4m (keeps adjacent rooms closed).
        const wall = addWall(groundId, groundChildren, [x, z0], [x, z1], thickness, groundWalls)
        targetWallId = wall.id
      } else if ((r + c) % 2 === 0) {
        const zm = (z0 + z1) / 2
        addWall(groundId, groundChildren, [x, z0], [x, zm], thickness, groundWalls)
        addWall(groundId, groundChildren, [x, zm], [x, z1], thickness, groundWalls)
      } else {
        addWall(groundId, groundChildren, [x, z0], [x, z1], thickness, groundWalls)
      }
    }
  }

  // Add realistic short stub / near-miss partition walls (exercises open wall ends & body joints).
  addWall(groundId, groundChildren, [0.4, -1.6], [2.4, -1.6], 0.15, groundWalls)
  addWall(groundId, groundChildren, [2.44, -1.6], [2.44, -0.05], 0.2, groundWalls)
  addWall(groundId, groundChildren, [6.4, -1.5], [8.8, -1.5], 0.15, groundWalls)
  addWall(groundId, groundChildren, [8.86, -1.48], [8.86, -0.04], 0.22, groundWalls)
  addWall(groundId, groundChildren, [12.0, -1.2], [14.0, -1.2], 0.12, groundWalls)
  addWall(groundId, groundChildren, [16.0, -1.4], [18.4, -1.4], 0.24, groundWalls)
  addWall(groundId, groundChildren, [18.46, -1.4], [18.46, -0.04], 0.24, groundWalls)

  // Add doors and windows on ground walls (~55 openings).
  for (let i = 0; i < groundWalls.length; i += 1) {
    const wall = groundWalls[i]!
    const len = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
    if (len < 2.2) continue
    if (doorSeq < 32 && i % 2 === 0) {
      const id = `door_bench_${++doorSeq}` as DoorNode['id']
      add(
        DoorNode.parse({
          id,
          parentId: wall.id,
          wallId: wall.id,
          position: [len / 2, 1.05, 0],
          width: 0.9,
          height: 2.1,
        }),
      )
      wall.children.push(id)
    } else if (windowSeq < 24 && i % 2 === 1) {
      const variant = WINDOW_VARIANT_CONFIGS[windowSeq % WINDOW_VARIANT_CONFIGS.length]!
      const id = `window_bench_${++windowSeq}` as WindowNode['id']
      add(
        WindowNode.parse({
          id,
          parentId: wall.id,
          wallId: wall.id,
          position: [len / 2, 1.5, 0],
          width: 1.2,
          height: 1.2,
          ...variant,
        }),
      )
      wall.children.push(id)
    }
  }

  // Room zones, manual slabs (including sunken garage wing & exterior terrace), and ceilings on ground.
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x0 = c * bayW
      const z0 = r * bayD
      const poly: [number, number][] = [
        [x0, z0],
        [x0 + bayW, z0],
        [x0 + bayW, z0 + bayD],
        [x0, z0 + bayD],
      ]
      const zId = `zone_bench_${++zoneSeq}` as ZoneNode['id']
      add(
        ZoneNode.parse({
          id: zId,
          parentId: groundId,
          name: `Room ${zoneSeq}`,
          polygon: poly,
          spaceRole: 'room',
          autoFromWalls: true,
          enclosureStatus: 'enclosed',
        }),
      )
      groundChildren.push(zId)

      const isGarage = c === cols - 1
      const sId = `slab_bench_${++slabSeq}` as SlabNode['id']
      add(
        SlabNode.parse({
          id: sId,
          parentId: groundId,
          polygon: poly,
          elevation: isGarage ? -0.18 : 0.005,
          thickness: 0.05,
          autoFromWalls: false,
        }),
      )
      groundChildren.push(sId)

      const cId = `ceiling_bench_${++ceilingSeq}` as CeilingNode['id']
      add(
        CeilingNode.parse({
          id: cId,
          parentId: groundId,
          zoneId: zId,
          boundary: 'auto',
          autoFromWalls: true,
          polygon: [
            [x0 + 0.1, z0 + 0.1],
            [x0 + bayW - 0.1, z0 + 0.1],
            [x0 + bayW - 0.1, z0 + bayD - 0.1],
            [x0 + 0.1, z0 + bayD - 0.1],
          ],
        }),
      )
      groundChildren.push(cId)
    }
  }

  // Additional exterior patio/step/recessed slabs on ground (~25 extra manual slabs, like a detailed house).
  for (let i = 0; i < 25; i += 1) {
    const x0 = (i % 5) * 3.5
    const z0 = rows * bayD + 0.5 + Math.floor(i / 5) * 2.4
    const sId = `slab_bench_${++slabSeq}` as SlabNode['id']
    add(
      SlabNode.parse({
        id: sId,
        parentId: groundId,
        polygon: [
          [x0, z0],
          [x0 + 3.2, z0],
          [x0 + 3.2, z0 + 2.0],
          [x0, z0 + 2.0],
        ],
        elevation: i === 0 ? -0.45 : -0.12 - (i % 4) * 0.05,
        thickness: 0.05,
        recessed: i === 0,
        autoFromWalls: false,
      }),
    )
    groundChildren.push(sId)
  }

  // Upper level: 4x2 rooms (~38 walls, 8 zones, 16 slabs, 16 ceilings, 15 openings).
  const upperWalls: WallNode[] = []
  const uCols = 4
  const uRows = 2
  for (let r = 0; r <= uRows; r += 1) {
    const z = r * bayD
    for (let c = 0; c < uCols; c += 1) {
      const x0 = c * bayW
      const x1 = (c + 1) * bayW
      if ((r + c) % 2 === 0) {
        const xm = (x0 + x1) / 2
        addWall(upperId, upperChildren, [x0, z], [xm, z], 0.15, upperWalls)
        addWall(upperId, upperChildren, [xm, z], [x1, z], 0.15, upperWalls)
      } else {
        addWall(upperId, upperChildren, [x0, z], [x1, z], 0.15, upperWalls)
      }
    }
  }
  for (let c = 0; c <= uCols; c += 1) {
    const x = c * bayW
    for (let r = 0; r < uRows; r += 1) {
      const z0 = r * bayD
      const z1 = (r + 1) * bayD
      if ((r + c) % 2 === 0) {
        const zm = (z0 + z1) / 2
        addWall(upperId, upperChildren, [x, z0], [x, zm], 0.15, upperWalls)
        addWall(upperId, upperChildren, [x, zm], [x, z1], 0.15, upperWalls)
      } else {
        addWall(upperId, upperChildren, [x, z0], [x, z1], 0.15, upperWalls)
      }
    }
  }
  for (let i = 0; i < upperWalls.length; i += 1) {
    const wall = upperWalls[i]!
    const len = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
    if (len < 2.2) continue
    if (doorSeq < 40 && i % 2 === 0) {
      const id = `door_bench_${++doorSeq}` as DoorNode['id']
      add(
        DoorNode.parse({
          id,
          parentId: wall.id,
          wallId: wall.id,
          position: [len / 2, 1.05, 0],
          width: 0.9,
          height: 2.1,
        }),
      )
      wall.children.push(id)
    } else if (windowSeq < 30 && i % 2 === 1) {
      const variant = WINDOW_VARIANT_CONFIGS[windowSeq % WINDOW_VARIANT_CONFIGS.length]!
      const id = `window_bench_${++windowSeq}` as WindowNode['id']
      add(
        WindowNode.parse({
          id,
          parentId: wall.id,
          wallId: wall.id,
          position: [len / 2, 1.5, 0],
          width: 1.2,
          height: 1.2,
          ...variant,
        }),
      )
      wall.children.push(id)
    }
  }
  for (let r = 0; r < uRows; r += 1) {
    for (let c = 0; c < uCols; c += 1) {
      const x0 = c * bayW
      const z0 = r * bayD
      const poly: [number, number][] = [
        [x0, z0],
        [x0 + bayW, z0],
        [x0 + bayW, z0 + bayD],
        [x0, z0 + bayD],
      ]
      const zId = `zone_bench_${++zoneSeq}` as ZoneNode['id']
      add(
        ZoneNode.parse({
          id: zId,
          parentId: upperId,
          name: `Upper Room ${zoneSeq}`,
          polygon: poly,
          spaceRole: 'room',
          autoFromWalls: true,
          enclosureStatus: 'enclosed',
        }),
      )
      upperChildren.push(zId)
      const sId = `slab_bench_${++slabSeq}` as SlabNode['id']
      add(
        SlabNode.parse({
          id: sId,
          parentId: upperId,
          polygon: poly,
          elevation: 0.005,
          thickness: 0.05,
          autoFromWalls: false,
        }),
      )
      upperChildren.push(sId)
      const cId = `ceiling_bench_${++ceilingSeq}` as CeilingNode['id']
      add(
        CeilingNode.parse({
          id: cId,
          parentId: upperId,
          zoneId: zId,
          boundary: 'auto',
          autoFromWalls: true,
          polygon: [
            [x0 + 0.1, z0 + 0.1],
            [x0 + bayW - 0.1, z0 + 0.1],
            [x0 + bayW - 0.1, z0 + bayD - 0.1],
            [x0 + 0.1, z0 + bayD - 0.1],
          ],
        }),
      )
      upperChildren.push(cId)
    }
  }

  // Roof level: roofs + roof segments (~100 nodes).
  for (let r = 0; r < 6; r += 1) {
    const roofId = `roof_bench_${r + 1}` as RoofNode['id']
    const segIds: RoofSegmentNode['id'][] = []
    for (let s = 0; s < 16; s += 1) {
      const segId = `rseg_bench_${r * 16 + s + 1}` as RoofSegmentNode['id']
      add(
        RoofSegmentNode.parse({
          id: segId,
          parentId: roofId,
          position: [r * 3.5, 0, s * 1.0],
          width: 3.5,
          depth: 3.0,
        }),
      )
      segIds.push(segId)
    }
    add(
      RoofNode.parse({
        id: roofId,
        parentId: roofLevelId,
        children: segIds,
      }),
    )
    roofChildren.push(roofId)
  }

  // Columns and furniture/fixture items to reach ~1,200 total elements.
  for (let i = 0; i < 20; i += 1) {
    const id = `column_bench_${++colSeq}` as ColumnNode['id']
    add(
      ColumnNode.parse({
        id,
        parentId: i < 14 ? groundId : upperId,
        position: [(i % 7) * bayW + 0.4, 0, Math.floor(i / 7) * bayD + 0.4],
      }),
    )
    ;(i < 14 ? groundChildren : upperChildren).push(id)
  }

  const benchAsset = {
    id: 'bench-item',
    name: 'Bench Item',
    category: 'furniture',
    src: '/bench.glb',
    thumbnail: '',
    dimensions: [0.8, 0.8, 0.8] as [number, number, number],
  }
  const currentCount = Object.keys(nodes).length + 3 // +3 levels
  const itemsNeeded = Math.max(0, 1220 - currentCount)
  for (let i = 0; i < itemsNeeded; i += 1) {
    const onGround = i < Math.floor(itemsNeeded * 0.72)
    const onUpper = !onGround && i < Math.floor(itemsNeeded * 0.92)
    const parentId = onGround ? groundId : onUpper ? upperId : roofLevelId
    const id = `item_bench_${++itemSeq}` as ItemNode['id']
    add(
      ItemNode.parse({
        id,
        parentId,
        position: [((i % 14) + 0.5) * 1.5, 0, (Math.floor(i / 14) % 10) * 1.5 + 0.5],
        asset: benchAsset,
      }),
    )
    ;(onGround ? groundChildren : onUpper ? upperChildren : roofChildren).push(id)
  }

  add(
    LevelNode.parse({
      id: groundId,
      parentId: buildingId,
      name: 'Ground Floor',
      level: 0,
      height: 3.0,
      children: groundChildren,
    }),
  )
  add(
    LevelNode.parse({
      id: upperId,
      parentId: buildingId,
      name: 'Upper Floor',
      level: 1,
      height: 3.0,
      children: upperChildren,
    }),
  )
  add(
    LevelNode.parse({
      id: roofLevelId,
      parentId: buildingId,
      name: 'Roof',
      level: 2,
      height: 2.5,
      children: roofChildren,
    }),
  )

  initializeWallLayout(Object.values(nodes))
  // Settle initial room structure cleanly so baseline matches a saved/loaded house.
  let mintSeq = 0
  const reconciled = reconcileSceneStructure({
    nodes,
    levelIds: [groundId, upperId],
    mintId: (kind) => `${kind}_init_${++mintSeq}`,
  })
  const settledNodes: Record<string, AnyNode> = { ...reconciled.nodes }
  for (const patch of reconciled.patches) {
    if (patch.op === 'create') {
      const parent = patch.node.parentId ? settledNodes[patch.node.parentId] : undefined
      if (parent && 'children' in parent && Array.isArray(parent.children)) {
        if (!parent.children.includes(patch.node.id as never)) {
          settledNodes[parent.id] = {
            ...parent,
            children: [...parent.children, patch.node.id],
          } as AnyNode
        }
      }
    } else if (patch.op === 'delete') {
      const prev = nodes[patch.id]
      const parent = prev?.parentId ? settledNodes[prev.parentId] : undefined
      if (parent && 'children' in parent && Array.isArray(parent.children)) {
        settledNodes[parent.id] = {
          ...parent,
          children: parent.children.filter((cid) => cid !== patch.id),
        } as AnyNode
      }
    }
  }

  return {
    nodes: settledNodes as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [siteId],
    buildingId,
    groundLevelId: groundId,
    targetWallId,
    moveDelta: [0.4, 0],
  }
}

function loadSceneFromJson(path: string): SceneFixture {
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  const canonical = normalizeScene(raw, { strict: true }).scene
  const parsedNodes = canonical.nodes as Record<AnyNodeId, AnyNode>
  const building = Object.values(parsedNodes).find((n) => n.type === 'building')
  assert(building, 'Scene JSON has no building node')
  const levels = Object.values(parsedNodes).filter((n): n is LevelNode => n.type === 'level')
  const groundLevel = levels.sort((a, b) => a.level - b.level)[0]
  assert(groundLevel, 'Scene JSON has no level node')
  const groundWalls = Object.values(parsedNodes).filter(
    (n): n is WallNode => isNativeWall(n) && n.parentId === groundLevel.id,
  )
  // Pick a mid-length interior wall with length >= 2m for a realistic wall move.
  const target =
    groundWalls.find((w) => {
      const len = Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1])
      return len >= 2.0 && len <= 6.0 && w.frontSide === 'interior' && w.backSide === 'interior'
    }) ??
    groundWalls.find((w) => Math.hypot(w.end[0] - w.start[0], w.end[1] - w.start[1]) >= 2.0) ??
    groundWalls[0]!
  const dx = target.end[0] - target.start[0]
  const dz = target.end[1] - target.start[1]
  const len = Math.hypot(dx, dz) || 1
  // Shift 0.3m along wall normal.
  const moveDelta: [number, number] = [(-dz / len) * 0.3, (dx / len) * 0.3]
  return {
    nodes: parsedNodes,
    rootNodeIds: canonical.rootNodeIds as AnyNodeId[],
    buildingId: building.id,
    groundLevelId: groundLevel.id,
    targetWallId: target.id,
    moveDelta,
  }
}

function planMoveForWall(
  nodes: Record<AnyNodeId, AnyNode>,
  wallId: WallNode['id'],
  delta: [number, number],
) {
  const wall = nodes[wallId] as WallNode
  assert(isNativeWall(wall), `Missing target wall ${wallId}`)
  const originalStart: [number, number] = [...wall.start]
  const originalEnd: [number, number] = [...wall.end]
  const nextStart: [number, number] = [originalStart[0] + delta[0], originalStart[1] + delta[1]]
  const nextEnd: [number, number] = [originalEnd[0] + delta[0], originalEnd[1] + delta[1]]

  const peers = new Set(
    wall.links
      .filter((link) => link.port !== 'through' && link.targetPort !== 'through')
      .map((link) => link.target),
  )
  const linkedWalls = [...peers].map((id) => nodes[id as AnyNodeId]).filter(isNativeWall)

  const plan = planWallMoveJunctions(linkedWalls, originalStart, originalEnd, nextStart, nextEnd)
  const linkedUpdates = getPlannedLinkedWallUpdates(
    plan,
    originalStart,
    originalEnd,
    nextStart,
    nextEnd,
  )
  const commitUpdates: Array<{ id: AnyNodeId; data: Partial<WallNode> }> = [
    { id: wallId, data: { start: nextStart, end: nextEnd } },
    ...linkedUpdates.map((entry) => ({
      id: entry.id as AnyNodeId,
      data: { start: entry.start, end: entry.end },
    })),
  ]

  const wallUpdates = commitUpdates.map((entry) => {
    const current = nodes[entry.id] as WallNode
    const candidate = { ...current, ...entry.data } as WallNode
    const patch = resolveMovedWallSupportSlabPatch(candidate, nodes)
    return {
      id: entry.id,
      data: {
        ...entry.data,
        ...(patch.supportSlabId === candidate.supportSlabId ? {} : patch),
      } as Partial<AnyNode>,
    }
  })

  const changes = planWallEndRejoins(
    nodes,
    commitUpdates.map(({ id }) => id),
    0.15,
    {
      update: wallUpdates,
      create: [],
      delete: plan.wallsToDelete.map((w) => w.id as AnyNodeId),
    },
  )
  return changes
}

function captureDerivedOutputs(
  fixture: SceneFixture,
  roomIndexes: ReadonlyMap<string, RoomSelectionIndex>,
  windowMeshes: ReadonlyMap<string, Object3D>,
  revealPayloads: RevealPayload[],
) {
  const nodes = useScene.document.retainedView().nodes
  const levels = Object.values(nodes)
    .filter((n): n is LevelNode => n.type === 'level')
    .sort((a, b) => a.id.localeCompare(b.id))

  const spaces = Object.values(useEditor.getState().spaces)
    .map((s) => ({
      id: s.id,
      levelId: s.levelId,
      polygon: s.polygon,
      holes: s.holes,
      wallIds: [...s.wallIds].sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))

  const zones = Object.values(nodes)
    .filter((n): n is ZoneNode => n.type === 'zone')
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((z) => ({
      id: z.id,
      parentId: z.parentId,
      polygon: z.polygon,
      holes: z.holes,
      boundaryWallIds: z.boundaryWallIds,
      enclosureStatus: z.enclosureStatus,
    }))

  const autoSlabs = Object.values(nodes)
    .filter((n): n is SlabNode => isNativeSlab(n) && (n.boundary === 'auto' || n.autoFromWalls))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((s) => ({
      id: s.id,
      parentId: s.parentId,
      polygon: s.polygon,
      holes: s.holes,
      elevation: s.elevation,
      zoneIds: s.zoneIds,
    }))

  const autoCeilings = Object.values(nodes)
    .filter((n): n is CeilingNode => n.type === 'ceiling' && n.boundary === 'auto')
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      parentId: c.parentId,
      zoneId: c.zoneId,
      polygon: c.polygon,
      holes: c.holes,
    }))

  const renderedSlabs: Array<{
    id: string
    levelId: string
    isManual: boolean
    elevation: number
    renderablePolygon: Array<[number, number]>
    geometryHash: string
  }> = []
  const wallGeometryHashes: Array<{ id: string; levelId: string; geometryHash: string }> = []
  const ceilingGeometryHashes: Array<{ id: string; levelId: string; geometryHash: string }> = []
  const doorGeometryHashes: Array<{ id: string; levelId: string; geometryHash: string }> = []
  const windowGeometryHashes: Array<{ id: string; levelId: string; geometryHash: string }> = []
  const wallSides: Array<{
    id: string
    levelId: string
    start: [number, number]
    end: [number, number]
    frontSide: WallNode['frontSide']
    backSide: WallNode['backSide']
    supportSlabId: WallNode['supportSlabId']
    roomSideFaces: ReturnType<typeof roomSideFaces>
  }> = []
  const slabSupports: Array<{
    id: string
    levelId: string
    grid: {
      elevation: number
      electedSlabId: string | null
      baseElevation: number
      baseSegments: ReturnType<typeof wallSupportForNodes>['baseSegments']
      faceDatum: ReturnType<typeof wallSupportForNodes>['faceDatum']
      faceBottom: ReturnType<typeof wallSupportForNodes>['faceBottom']
    }
    doc: {
      elevation: number
      electedSlabId: string | null
      baseElevation: number
      baseSegments: ReturnType<typeof wallSupportForNodes>['baseSegments']
      faceDatum: ReturnType<typeof wallSupportForNodes>['faceDatum']
      faceBottom: ReturnType<typeof wallSupportForNodes>['faceBottom']
    }
  }> = []
  const roomRecords: Array<{
    levelId: string
    zoneId: string
    area: number
    boundaryWallIds: string[]
    clearPolygon: ReturnType<RoomSelectionIndex['update']>[number]['geometry']['clearPolygon']
  }> = []
  const roomFaces: Array<{
    levelId: string
    id: string
    referencePolygon: ReturnType<typeof floorRoomFaces>[number]['referencePolygon']
    holes: ReturnType<typeof floorRoomFaces>[number]['holes']
    spans: ReturnType<typeof floorRoomFaces>[number]['spans']
  }> = []
  const openEnds: Array<{ levelId: string; ends: ReturnType<typeof findOpenWallEnds> }> = []
  const openEndsPlain: Array<{ levelId: string; ends: ReturnType<typeof findOpenWallEnds> }> = []
  const daylightWalls: Array<{
    levelId: string
    id: string
    footprint: ReturnType<typeof roomWallInputs>[number]['footprint']
    mapFootprints: ReturnType<typeof roomWallInputs>[number]['mapFootprints']
    bottom: number
    top: [number, number]
    baseSpans: ReturnType<typeof roomWallInputs>[number]['baseSpans']
    bodySections: ReturnType<typeof roomWallInputs>[number]['bodySections']
    openings: ReturnType<typeof roomWallInputs>[number]['openings']
    frame: [number, number, number]
  }> = []
  const openingFaces: Array<{
    id: string
    levelId: string
    exterior: ReturnType<typeof openingExteriorFace>
  }> = []
  const windowPoses: Array<{
    id: string
    levelId: string
    windowType: WindowNode['windowType']
    posed: boolean
    parts: ReturnType<typeof snapshotWindowPoseParts>
  }> = []

  for (const level of levels) {
    const levelWalls = level.children
      .map((id) => nodes[id])
      .filter((n): n is WallNode => isNativeWall(n))
      .sort((a, b) => a.id.localeCompare(b.id))
    const levelSlabs = level.children
      .map((id) => nodes[id])
      .filter((n): n is SlabNode => isNativeSlab(n))
      .sort((a, b) => a.id.localeCompare(b.id))
    const levelCeilings = level.children
      .map((id) => nodes[id])
      .filter((n): n is CeilingNode => n?.type === 'ceiling')
      .sort((a, b) => a.id.localeCompare(b.id))
    const levelOpenings = levelWalls
      .flatMap((w) => (w.children ?? []).map((id) => nodes[id]))
      .filter((n): n is DoorNode | WindowNode => isNativeDoor(n) || isNativeWindow(n))
      .sort((a, b) => a.id.localeCompare(b.id))

    const slabContext = slabPolygonContextForLevel(
      level,
      (id) => nodes[id as AnyNodeId],
      levelSlabs,
    )
    const preparedSlabContext = prepareSlabPolygonContext(slabContext)
    for (const slab of levelSlabs) {
      const isManual = !(slab.plateRole || slab.autoFromWalls || slab.boundary === 'auto')
      const lifted = liftedManualSlab(nodes, slab)
      const scoped = scopeSlabPolygonContext(lifted, preparedSlabContext)
      const renderablePolygon = getRenderableSlabPolygon(lifted, scoped)
      const slabGeo = generateSlabGeometry(lifted, scoped)
      let slabHash: string
      try {
        slabHash = geometryShapeHash(slabGeo)
      } finally {
        slabGeo.dispose()
      }
      renderedSlabs.push({
        id: slab.id,
        levelId: level.id,
        isManual,
        elevation: lifted.elevation,
        renderablePolygon,
        geometryHash: slabHash,
      })
    }

    const levelMiters = levelWalls.length > 0 ? calculateWallMiters(levelWalls) : null
    for (const w of levelWalls) {
      wallSides.push({
        id: w.id,
        levelId: level.id,
        start: w.start,
        end: w.end,
        frontSide: w.frontSide,
        backSide: w.backSide,
        supportSlabId: w.supportSlabId,
        roomSideFaces: roomSideFaces(nodes, w.id),
      })
      const s = spatialGridManager.getSlabSupportForWall(
        level.id,
        w.start,
        w.end,
        w.curveOffset ?? 0,
        w.thickness,
        w.supportSlabId,
        undefined,
        w.supportOffset,
        w.justification,
      )
      const d = wallSupportForNodes(w, nodes)
      slabSupports.push({
        id: w.id,
        levelId: level.id,
        grid: {
          elevation: s.elevation,
          electedSlabId: s.electedSlabId,
          baseElevation: s.baseElevation,
          baseSegments: s.baseSegments,
          faceDatum: s.faceDatum,
          faceBottom: s.faceBottom,
        },
        doc: {
          elevation: d.elevation,
          electedSlabId: d.electedSlabId,
          baseElevation: d.baseElevation,
          baseSegments: d.baseSegments,
          faceDatum: d.faceDatum,
          faceBottom: d.faceBottom,
        },
      })
      if (levelMiters && w.wallType !== 'curtain' && !isRailingWall(w)) {
        const wallOpenings = (w.children ?? [])
          .map((id) => nodes[id])
          .filter((n): n is DoorNode | WindowNode => isNativeDoor(n) || isNativeWindow(n))
        const planeTop = getWallPlaneTop(w, level.id, nodes as Record<AnyNodeId, AnyNode>)
        const finishLayout = buildWallFinishLayout(
          w,
          getWallLevelZones(w, nodes as Record<AnyNodeId, AnyNode>),
        )
        const wallGeo = generateExtrudedWall(
          w,
          wallOpenings,
          levelMiters,
          d.elevation,
          d.baseElevation,
          d.baseSegments,
          planeTop,
          undefined,
          d.faceDatum,
          finishLayout,
          nodes,
        )
        try {
          wallGeometryHashes.push({
            id: w.id,
            levelId: level.id,
            geometryHash: geometryShapeHash(wallGeo),
          })
        } finally {
          wallGeo.dispose()
        }
      }
    }

    for (const c of levelCeilings) {
      const plain = buildPlainCeilingGeometry({
        node: c,
        deps: resolveCeilingGeometryDependencies(c, nodes) as never,
        detail: 'high',
        depsVersion: 'bench',
      })
      ceilingGeometryHashes.push({
        id: c.id,
        levelId: level.id,
        geometryHash: plain.geometryHash,
      })
    }

    for (const o of levelOpenings) {
      openingFaces.push({
        id: o.id,
        levelId: level.id,
        exterior: openingExteriorFace(o, nodes),
      })
      if (isNativeDoor(o)) {
        const plain = buildPlainDoorGeometry({
          node: o,
          deps: resolveDoorGeometryDependencies(o, nodes) as never,
          detail: 'high',
          depsVersion: 'bench',
        })
        doorGeometryHashes.push({
          id: o.id,
          levelId: level.id,
          geometryHash: plain.geometryHash,
        })
      } else {
        const plain = buildPlainWindowGeometry({
          node: o,
          deps: resolveWindowGeometryDependencies(o, nodes) as never,
          detail: 'high',
          depsVersion: 'bench',
        })
        windowGeometryHashes.push({
          id: o.id,
          levelId: level.id,
          geometryHash: plain.geometryHash,
        })
        const mesh = windowMeshes.get(o.id)
        const posed = poseWindowMovingParts(o, mesh, 0.5, 0.5)
        windowPoses.push({
          id: o.id,
          levelId: level.id,
          windowType: o.windowType,
          posed,
          parts: snapshotWindowPoseParts(mesh),
        })
      }
    }

    const levelIndex = roomIndexes.get(level.id)
    if (levelIndex) {
      for (const r of levelIndex.update(nodes)) {
        roomRecords.push({
          levelId: level.id,
          zoneId: r.zoneId,
          area: r.area,
          boundaryWallIds: r.boundaryWallIds,
          clearPolygon: r.geometry.clearPolygon,
        })
      }
    }

    for (const r of floorRoomFaces(levelWalls)) {
      roomFaces.push({
        levelId: level.id,
        id: r.id,
        referencePolygon: r.referencePolygon,
        holes: r.holes,
        spans: r.spans,
      })
    }

    openEnds.push({
      levelId: level.id,
      ends: findOpenWallEnds(nodes, level.id),
    })
    openEndsPlain.push({
      levelId: level.id,
      ends: analyseOpenWallEnds(level.id, [...levelWalls, ...levelOpenings]).ends,
    })

    for (const w of roomWallInputs(nodes, level.id).sort((a, b) => a.id.localeCompare(b.id))) {
      daylightWalls.push({
        levelId: level.id,
        id: w.id,
        footprint: w.footprint,
        mapFootprints: w.mapFootprints,
        bottom: w.bottom,
        top: w.top,
        baseSpans: w.baseSpans,
        bodySections: w.bodySections,
        openings: w.openings,
        frame: w.frame,
      })
    }
  }

  const seat = groundSeat(nodes, fixture.buildingId)
  const gradeStandings = levels.map((l) => ({
    id: l.id,
    standing: levelGradeStanding(nodes, l.id),
  }))

  // Open-end probes: (1) detached target wall on ground level (near-miss & gap), and
  // (2) tilted plain-fallback loop where bodyReach crosses a 1m grid boundary.
  const targetWall = nodes[fixture.targetWallId]
  const detachedProbes: Array<{
    gap: number
    openEnds: ReturnType<typeof findOpenWallEnds>
    roomIds: string[]
  }> = []
  if (isNativeWall(targetWall)) {
    const dx = targetWall.end[0] - targetWall.start[0]
    const dz = targetWall.end[1] - targetWall.start[1]
    const len = Math.hypot(dx, dz)
    if (len > 0.3) {
      for (const gap of [0.06, 0.15]) {
        const shrink = (len - gap) / len
        const draft = editRecord(nodes as Record<string, AnyNode>)
        draft[targetWall.id] = WallNode.parse({
          ...targetWall,
          end: [targetWall.start[0] + dx * shrink, targetWall.start[1] + dz * shrink],
        })
        const prior = Object.values(nodes).filter(
          (n): n is WallNode => isNativeWall(n) && n.parentId === fixture.groundLevelId,
        )
        const index = readWallJoins(prior, new Map(prior.map((w) => [w.id, w.links])))
        const changed = prior.map((w) => draft[w.id] as WallNode)
        const { forward } = planWallJoinEdit(index, changed, { release: [[targetWall.id, 'end']] })
        const groundWalls = changed.map((w) => {
          const links = forward.links.get(w.id)
          if (!links) return w
          const updated = { ...w, links: [...links] }
          draft[w.id] = updated
          return updated
        })
        detachedProbes.push({
          gap,
          openEnds: findOpenWallEnds(draft, fixture.groundLevelId),
          roomIds: extractRooms(groundWalls)
            .map((r) => r.id)
            .sort(),
        })
      }
    }
  }
  const plainBodyReachWalls = [
    WallNode.parse({
      id: 'wall_probe_1',
      parentId: 'level_probe',
      start: [0, 0.99],
      end: [3, 3.99],
      thickness: 0.12,
    }),
    WallNode.parse({
      id: 'wall_probe_2',
      parentId: 'level_probe',
      start: [3, 3.99],
      end: [-0.5, 7.49],
      thickness: 0.12,
    }),
    WallNode.parse({
      id: 'wall_probe_3',
      parentId: 'level_probe',
      start: [0, 6.99],
      end: [-3, 3.99],
      thickness: 0.12,
    }),
    WallNode.parse({
      id: 'wall_probe_4',
      parentId: 'level_probe',
      start: [-3, 3.99],
      end: [0, 1.089],
      thickness: 0.12,
    }),
    WallNode.parse({
      id: 'wall_probe_5',
      parentId: 'level_probe',
      start: [0.08, 6.91],
      end: [-2.79, 4.04],
      thickness: 0.4,
    }),
  ]
  initializeWallLayout(plainBodyReachWalls)
  const openEndProbes = {
    detachedTarget: detachedProbes,
    plainBodyReach: {
      roomIds: extractRooms(plainBodyReachWalls).map((r) => r.id),
      openEnds: findOpenWallEnds(
        Object.fromEntries(plainBodyReachWalls.map((w) => [w.id, w])),
        'level_probe',
      ),
    },
  }

  // Zone adoption probes: (1) adopting hand-drawn zones on the real ground level, and
  // (2) sub-millimetre divider shift sharing the same 1 mm rounded face.key on frozen document nodes.
  const groundAutoZones = Object.values(nodes)
    .filter(
      (n): n is ZoneNode =>
        n.type === 'zone' &&
        n.parentId === fixture.groundLevelId &&
        n.autoFromWalls === true &&
        n.spaceRole === 'room' &&
        n.polygon.length >= 3,
    )
    .sort((a, b) => a.id.localeCompare(b.id))
  let sceneZoneAdoption: {
    events: ReturnType<typeof reconcileLevelStructure>['events']
    rooms: Array<{
      zoneId: string
      polygon: Array<[number, number]>
      holes: Array<Array<[number, number]>>
    }>
  } | null = null
  if (groundAutoZones.length > 0) {
    const sampleZone = groundAutoZones[0]!
    let cx = 0
    let cz = 0
    for (const [px, pz] of sampleZone.polygon) {
      cx += px
      cz += pz
    }
    cx /= sampleZone.polygon.length
    cz /= sampleZone.polygon.length
    const insetPolygon = sampleZone.polygon.map(([px, pz]): [number, number] => [
      cx + (px - cx) * 0.9,
      cz + (pz - cz) * 0.9,
    ])
    const handZone = ZoneNode.parse({
      id: 'zone_bench_hand_adopt',
      parentId: fixture.groundLevelId,
      name: 'Hand Adopted',
      autoFromWalls: false,
      polygon: insetPolygon,
    })
    const draft = editRecord(nodes as Record<string, AnyNode>)
    delete draft[sampleZone.id]
    draft[handZone.id] = handZone
    const groundLevel = nodes[fixture.groundLevelId as AnyNodeId] as LevelNode
    draft[groundLevel.id] = {
      ...groundLevel,
      children: groundLevel.children.filter((id) => id !== sampleZone.id).concat(handZone.id),
    } as LevelNode
    let mintCounter = 0
    const adopted = reconcileLevelStructure({
      levelId: fixture.groundLevelId,
      nodes: draft,
      mintId: (kind) => `${kind}_adopt_${++mintCounter}`,
    })
    sceneZoneAdoption = {
      events: adopted.events,
      rooms: adopted.snapshot.rooms
        .map((r) => ({ zoneId: r.zoneId, polygon: r.polygon, holes: r.holes }))
        .sort((a, b) => a.zoneId.localeCompare(b.zoneId)),
    }
  }

  const probeLevelId = 'level_adopt_probe' as LevelNode['id']
  const probeWalls = [
    WallNode.parse({
      id: 'wall_ap_s',
      parentId: probeLevelId,
      start: [0, 0],
      end: [4, 0],
      thickness: 0.1,
    }),
    WallNode.parse({
      id: 'wall_ap_e',
      parentId: probeLevelId,
      start: [4, 0],
      end: [4, 4],
      thickness: 0.1,
    }),
    WallNode.parse({
      id: 'wall_ap_n',
      parentId: probeLevelId,
      start: [4, 4],
      end: [0, 4],
      thickness: 0.1,
    }),
    WallNode.parse({
      id: 'wall_ap_w',
      parentId: probeLevelId,
      start: [0, 4],
      end: [0, 0],
      thickness: 0.1,
    }),
    WallNode.parse({
      id: 'wall_ap_d',
      parentId: probeLevelId,
      start: [2.0004, 0],
      end: [2.0004, 4],
      thickness: 0.1,
    }),
  ]
  initializeWallLayout(probeWalls)
  const probeAutoZone = ZoneNode.parse({
    id: 'zone_ap_auto',
    parentId: probeLevelId,
    name: 'Split Auto',
    spaceRole: 'room',
    autoFromWalls: true,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
  })
  const probeHandZone = ZoneNode.parse({
    id: 'zone_ap_hand',
    parentId: probeLevelId,
    name: 'Split Hand',
    autoFromWalls: false,
    polygon: [
      [0.1, 0.1],
      [3.9, 0.1],
      [3.9, 3.9],
      [0.1, 3.9],
    ],
  })
  const runSubMmProbe = (probeZone: ZoneNode) => {
    const pLevel = LevelNode.parse({
      id: probeLevelId,
      children: [...probeWalls.map((w) => w.id), probeZone.id],
    })
    const pDoc = new SceneDocument({
      familyVersions: useScene.document.retainedView().familyVersions,
      nodes: Object.fromEntries([pLevel, ...probeWalls, probeZone].map((n) => [n.id, n])) as Record<
        AnyNodeId,
        AnyNode
      >,
      rootNodeIds: [probeLevelId],
      collections: {},
      materials: {},
      installedPlugins: [],
    })
    const pBaseNodes = pDoc.retainedView().nodes
    let pMint = 0
    const pFirst = reconcileLevelStructure({
      levelId: probeLevelId,
      nodes: pBaseNodes,
      mintId: (kind) => `${kind}_ap1_${++pMint}`,
    })
    const pShiftedNodes = editRecord(pBaseNodes as Record<string, AnyNode>)
    pShiftedNodes.wall_ap_d = WallNode.parse({
      ...probeWalls[4]!,
      start: [1.9996, 0],
      end: [1.9996, 4],
    })
    pMint = 0
    const pSecond = reconcileLevelStructure({
      levelId: probeLevelId,
      nodes: pShiftedNodes,
      mintId: (kind) => `${kind}_ap2_${++pMint}`,
    })
    return {
      first: {
        events: pFirst.events,
        rooms: pFirst.snapshot.rooms
          .map((r) => ({ zoneId: r.zoneId, polygon: r.polygon }))
          .sort((a, b) => a.zoneId.localeCompare(b.zoneId)),
      },
      second: {
        events: pSecond.events,
        rooms: pSecond.snapshot.rooms
          .map((r) => ({ zoneId: r.zoneId, polygon: r.polygon }))
          .sort((a, b) => a.zoneId.localeCompare(b.zoneId)),
      },
    }
  }
  const zoneAdoption = {
    groundLevel: sceneZoneAdoption,
    subMillimetreAutoIou: runSubMmProbe(probeAutoZone),
    subMillimetreHandAdopt: runSubMmProbe(probeHandZone),
  }

  return {
    spaces,
    zones,
    autoSlabs,
    autoCeilings,
    renderedSlabs,
    wallGeometryHashes,
    ceilingGeometryHashes,
    doorGeometryHashes,
    windowGeometryHashes,
    wallSides,
    slabSupports,
    seat,
    gradeStandings,
    roomRecords,
    roomFaces,
    openEnds,
    openEndsPlain,
    openEndProbes,
    zoneAdoption,
    daylightWalls,
    openingFaces,
    windowPoses,
    revealPayloads,
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000
}

function runPostWork(fixture: SceneFixture, windowMeshes: ReadonlyMap<string, Object3D>) {
  const nodes = useScene.document.retainedView().nodes
  const groundLevel = nodes[fixture.groundLevelId as AnyNodeId] as LevelNode
  const groundWalls: WallNode[] = []
  const groundWindows: WindowNode[] = []
  const groundOpenings: Array<DoorNode | WindowNode> = []
  for (const id of groundLevel.children) {
    const node = nodes[id]
    if (isNativeWall(node)) {
      groundWalls.push(node)
      for (const cid of node.children ?? []) {
        const child = nodes[cid]
        if (isNativeWindow(child)) {
          groundWindows.push(child)
          groundOpenings.push(child)
        } else if (isNativeDoor(child)) {
          groundOpenings.push(child)
        }
      }
    }
  }

  // 1) Slab support & room faces (what wall-treatment & wall rebuild systems run after commit/undo)
  const tSlab0 = performance.now()
  floorRoomFaces(groundWalls)
  for (const w of groundWalls) {
    const s = spatialGridManager.getSlabSupportForWall(
      fixture.groundLevelId,
      w.start,
      w.end,
      w.curveOffset ?? 0,
      w.thickness,
      w.supportSlabId,
      undefined,
      w.supportOffset,
      w.justification,
    )
    // Wall treatment reads faceDatum; wall geometry reads faceBottom.
    void s.faceDatum
    void s.faceBottom
  }
  const slabSupportMs = performance.now() - tSlab0

  // 2) Open wall ends (runs in React render memo after every wall commit and undo)
  const tOpen0 = performance.now()
  analyseOpenWallEnds(fixture.groundLevelId, [...groundWalls, ...groundOpenings])
  const openWallEndsMs = performance.now() - tOpen0

  // 3) Room / daylight inputs (roomWallInputs + opening exterior face / real sash & shutter poses)
  const tDay0 = performance.now()
  roomWallInputs(nodes, fixture.groundLevelId)
  for (const w of groundWindows) {
    openingExteriorFace(w, nodes)
    poseWindowMovingParts(w, windowMeshes.get(w.id), 0.5, 0.5)
  }
  const daylightInputsMs = performance.now() - tDay0

  return { slabSupportMs, openWallEndsMs, daylightInputsMs }
}

async function main() {
  const args = process.argv.slice(2)
  const argValue = (flag: string) => {
    const idx = args.indexOf(flag)
    return idx >= 0 ? args[idx + 1] : undefined
  }
  const scenePath = argValue('--scene')
  const dumpPath = argValue('--dump')
  const verifyPath = argValue('--verify')
  if (dumpPath || verifyPath) {
    let state = 0x9e3779b9
    const nextByte = () => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return state & 0xff
    }
    crypto.getRandomValues = (<T extends ArrayBufferView>(array: T): T => {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
      for (let i = 0; i < view.length; i += 1) view[i] = nextByte()
      return array
    }) as typeof crypto.getRandomValues
  }
  const repeats = Number(argValue('--repeats') ?? 7)
  const warmup = Number(argValue('--warmup') ?? 2)

  const fixture = scenePath ? loadSceneFromJson(scenePath) : createSyntheticHouseScene()
  const totalNodes = Object.keys(fixture.nodes).length
  const totalLevels = Object.values(fixture.nodes).filter((n) => n.type === 'level').length
  const totalWalls = Object.values(fixture.nodes).filter((n) => isNativeWall(n)).length

  // First measure bare transact + undo (no settlers) for clean attribution.
  const bareTransactSamples: number[] = []
  const bareUndoSamples: number[] = []
  {
    useScene.getState().setScene(fixture.nodes, fixture.rootNodeIds)
    useScene.temporal.getState().clear()
    const stopGridOnly = initSpatialGridSync()
    const bareChanges = planMoveForWall(
      useScene.document.retainedView().nodes,
      fixture.targetWallId,
      fixture.moveDelta,
    )
    stopGridOnly()
    // Re-load clean with no subscribers at all to time pure SceneDocument transact + node-actions.
    useScene.getState().setScene(fixture.nodes, fixture.rootNodeIds)
    useScene.temporal.getState().clear()
    for (let i = 0; i < warmup + repeats; i += 1) {
      const t0 = performance.now()
      const drop = beginSceneHistoryPauseSession(useScene, { gesture: fixture.targetWallId })
      try {
        drop.commitStep(() => useScene.getState().applyNodeChanges(bareChanges))
      } finally {
        drop.end()
      }
      const moveMs = performance.now() - t0
      const u0 = performance.now()
      useScene.temporal.getState().undo()
      const undoMs = performance.now() - u0
      if (i >= warmup) {
        bareTransactSamples.push(moveMs)
        bareUndoSamples.push(undoMs)
      }
    }
  }

  // Next measure spatialGridSync-only delta (transact + spatialGridSync settler).
  const withGridMoveSamples: number[] = []
  const withGridUndoSamples: number[] = []
  {
    useScene.getState().setScene(fixture.nodes, fixture.rootNodeIds)
    useScene.temporal.getState().clear()
    const stopGrid = initSpatialGridSync()
    const changes = planMoveForWall(
      useScene.document.retainedView().nodes,
      fixture.targetWallId,
      fixture.moveDelta,
    )
    for (let i = 0; i < warmup + repeats; i += 1) {
      const t0 = performance.now()
      const drop = beginSceneHistoryPauseSession(useScene, { gesture: fixture.targetWallId })
      try {
        drop.commitStep(() => useScene.getState().applyNodeChanges(changes))
      } finally {
        drop.end()
      }
      const moveMs = performance.now() - t0
      const u0 = performance.now()
      useScene.temporal.getState().undo()
      const undoMs = performance.now() - u0
      if (i >= warmup) {
        withGridMoveSamples.push(moveMs)
        withGridUndoSamples.push(undoMs)
      }
    }
    stopGrid()
  }

  // Full realistic integrated pipeline:
  // spatialGridSync + spaceDetectionSync + UI subscribers (groundSeat, RoomSelectionIndex) +
  // construction-reveal commit listener + post-commit work (slabSupport, openWallEnds, daylightInputs).
  const restoreRegistry = await registerBenchRevealKinds()
  useScene.getState().setScene(fixture.nodes, fixture.rootNodeIds)
  useScene.temporal.getState().clear()
  const stopSpatial = initSpatialGridSync()
  let mintCounter = 0
  const stopSpace = initSpaceDetectionSync(useScene, useEditor, {
    mintId: (kind) => `${kind}_bench_det_${++mintCounter}`,
  })
  const initialNodes = useScene.document.retainedView().nodes
  const levelIds = Object.values(initialNodes)
    .filter((n): n is LevelNode => n.type === 'level')
    .map((l) => l.id)
    .sort()
  const roomIndexes = new Map<string, RoomSelectionIndex>()
  for (const levelId of levelIds) {
    const idx = new RoomSelectionIndex(levelId)
    idx.update(initialNodes)
    roomIndexes.set(levelId, idx)
  }
  const groundRoomIndex = roomIndexes.get(fixture.groundLevelId)!
  const windowMeshes = buildRepresentativeWindowMeshes(initialNodes)

  let groundSeatAccum = 0
  let roomSelectAccum = 0
  let revealCommitAccum = 0
  let currentCommitReveals: RevealPayload[] = []

  // Mirrors floating-level-selector.tsx useScene subscriber calling groundSeat on every commit.
  const stopGroundSeatSub = useScene.subscribe((state, previous) => {
    if (state.nodes === previous.nodes) return
    const t0 = performance.now()
    groundSeat(state.nodes, fixture.buildingId)
    groundSeatAccum += performance.now() - t0
  })

  // Mirrors use-selected-room.ts useScene subscriber updating RoomSelectionIndex on every commit.
  const stopRoomSelectSub = useScene.subscribe((state, previous) => {
    if (state.nodes === previous.nodes) return
    const t0 = performance.now()
    groundRoomIndex.update(state.nodes)
    roomSelectAccum += performance.now() - t0
  })

  // Mirrors construction-reveal.tsx subscribeSceneCommits listener.
  const stopRevealSub = subscribeSceneCommits((commit) => {
    const t0 = performance.now()
    const reveal = commitRevealCandidates(commit, 'full')
    const edit = commitEditCandidates(commit, 'full')
    currentCommitReveals.push({ reveal, edit })
    revealCommitAccum += performance.now() - t0
  })

  const metrics = {
    movePlan: [] as number[],
    moveCommitTotal: [] as number[],
    moveGroundSeatSub: [] as number[],
    moveRoomSelectSub: [] as number[],
    moveRevealCommitSub: [] as number[],
    moveSlabSupport: [] as number[],
    moveOpenWallEnds: [] as number[],
    moveDaylightInputs: [] as number[],
    moveAllNonRender: [] as number[],
    undoCommitTotal: [] as number[],
    undoGroundSeatSub: [] as number[],
    undoRoomSelectSub: [] as number[],
    undoRevealCommitSub: [] as number[],
    undoSlabSupport: [] as number[],
    undoOpenWallEnds: [] as number[],
    undoDaylightInputs: [] as number[],
    undoAllNonRender: [] as number[],
  }

  let capturedOutputs: Record<string, unknown> | null = null

  try {
    for (let i = 0; i < warmup + repeats; i += 1) {
      // 1. Pre-commit move planning
      const tPlan0 = performance.now()
      const changes = planMoveForWall(
        useScene.document.retainedView().nodes,
        fixture.targetWallId,
        fixture.moveDelta,
      )
      const movePlanMs = performance.now() - tPlan0

      // 2. Real store commit (transact + settlers + subscribers + commit listeners)
      groundSeatAccum = 0
      roomSelectAccum = 0
      revealCommitAccum = 0
      currentCommitReveals = []
      const tCommit0 = performance.now()
      const drop = beginSceneHistoryPauseSession(useScene, { gesture: fixture.targetWallId })
      try {
        drop.commitStep(() => useScene.getState().applyNodeChanges(changes))
      } finally {
        drop.end()
      }
      const moveCommitMs = performance.now() - tCommit0
      const moveGroundMs = groundSeatAccum
      const moveRoomSelMs = roomSelectAccum
      const moveRevealMs = revealCommitAccum
      const moveRevealPayloads = currentCommitReveals

      // 3. Post-commit non-rendering work
      const postMove = runPostWork(fixture, windowMeshes)

      const shouldCapture = i === warmup
      const postMoveSnapshot = shouldCapture
        ? captureDerivedOutputs(fixture, roomIndexes, windowMeshes, moveRevealPayloads)
        : null

      // 4. Real undo
      groundSeatAccum = 0
      roomSelectAccum = 0
      revealCommitAccum = 0
      currentCommitReveals = []
      const tUndo0 = performance.now()
      useScene.temporal.getState().undo()
      const undoCommitMs = performance.now() - tUndo0
      const undoGroundMs = groundSeatAccum
      const undoRoomSelMs = roomSelectAccum
      const undoRevealMs = revealCommitAccum
      const undoRevealPayloads = currentCommitReveals

      // 5. Post-undo non-rendering work
      const postUndo = runPostWork(fixture, windowMeshes)

      if (shouldCapture) {
        capturedOutputs = {
          postMove: postMoveSnapshot,
          postUndo: captureDerivedOutputs(fixture, roomIndexes, windowMeshes, undoRevealPayloads),
        }
      }

      if (i >= warmup) {
        metrics.movePlan.push(movePlanMs)
        metrics.moveCommitTotal.push(moveCommitMs)
        metrics.moveGroundSeatSub.push(moveGroundMs)
        metrics.moveRoomSelectSub.push(moveRoomSelMs)
        metrics.moveRevealCommitSub.push(moveRevealMs)
        metrics.moveSlabSupport.push(postMove.slabSupportMs)
        metrics.moveOpenWallEnds.push(postMove.openWallEndsMs)
        metrics.moveDaylightInputs.push(postMove.daylightInputsMs)
        metrics.moveAllNonRender.push(
          movePlanMs +
            moveCommitMs +
            postMove.slabSupportMs +
            postMove.openWallEndsMs +
            postMove.daylightInputsMs,
        )
        metrics.undoCommitTotal.push(undoCommitMs)
        metrics.undoGroundSeatSub.push(undoGroundMs)
        metrics.undoRoomSelectSub.push(undoRoomSelMs)
        metrics.undoRevealCommitSub.push(undoRevealMs)
        metrics.undoSlabSupport.push(postUndo.slabSupportMs)
        metrics.undoOpenWallEnds.push(postUndo.openWallEndsMs)
        metrics.undoDaylightInputs.push(postUndo.daylightInputsMs)
        metrics.undoAllNonRender.push(
          undoCommitMs +
            postUndo.slabSupportMs +
            postUndo.openWallEndsMs +
            postUndo.daylightInputsMs,
        )
      }
    }
  } finally {
    for (const mesh of windowMeshes.values()) disposeObject3DResources(mesh)
    stopRevealSub()
    stopRoomSelectSub()
    stopGroundSeatSub()
    stopSpace()
    stopSpatial()
    useScene.getState().unloadScene()
    restoreRegistry()
  }

  const outputJson = JSON.stringify(capturedOutputs)
  const outputSha256 = createHash('sha256').update(outputJson).digest('hex')

  if (dumpPath) {
    writeFileSync(dumpPath, outputJson)
  }
  if (verifyPath) {
    const expectedJson = readFileSync(verifyPath, 'utf8')
    const expected = JSON.parse(expectedJson)
    assert.deepStrictEqual(
      JSON.parse(outputJson),
      expected,
      `Derived outputs diverged from baseline in ${verifyPath}`,
    )
  }

  const moveTransact = median(bareTransactSamples)
  const moveWithGrid = median(withGridMoveSamples)
  const moveSpatialGridSettler = Math.max(0, moveWithGrid - moveTransact)
  const moveCommitTotal = median(metrics.moveCommitTotal)
  const moveGroundSeatSub = median(metrics.moveGroundSeatSub)
  const moveRoomSelectSub = median(metrics.moveRoomSelectSub)
  const moveRevealCommitSub = median(metrics.moveRevealCommitSub)
  const moveSpaceDetectionSettler = Math.max(
    0,
    moveCommitTotal - moveWithGrid - moveGroundSeatSub - moveRoomSelectSub - moveRevealCommitSub,
  )

  const undoTransact = median(bareUndoSamples)
  const undoWithGrid = median(withGridUndoSamples)
  const undoSpatialGridSettler = Math.max(0, undoWithGrid - undoTransact)
  const undoCommitTotal = median(metrics.undoCommitTotal)
  const undoGroundSeatSub = median(metrics.undoGroundSeatSub)
  const undoRoomSelectSub = median(metrics.undoRoomSelectSub)
  const undoRevealCommitSub = median(metrics.undoRevealCommitSub)
  const undoSpaceDetectionSettler = Math.max(
    0,
    undoCommitTotal - undoWithGrid - undoGroundSeatSub - undoRoomSelectSub - undoRevealCommitSub,
  )

  console.log(
    JSON.stringify(
      {
        scene: scenePath ? scenePath.split('/').pop() : 'synthetic-house',
        elements: totalNodes,
        levels: totalLevels,
        walls: totalWalls,
        repeats,
        outputSha256,
        verified: verifyPath ? true : undefined,
        wallMove: {
          movePlanMs: roundMs(median(metrics.movePlan)),
          commitTotalMs: roundMs(moveCommitTotal),
          commitBreakdown: {
            transactMs: roundMs(moveTransact),
            spatialGridSettlerMs: roundMs(moveSpatialGridSettler),
            spaceDetectionSettlerMs: roundMs(moveSpaceDetectionSettler),
            groundSeatSubMs: roundMs(moveGroundSeatSub),
            roomSelectionSubMs: roundMs(moveRoomSelectSub),
            revealCommitSubMs: roundMs(moveRevealCommitSub),
          },
          slabSupportMs: roundMs(median(metrics.moveSlabSupport)),
          openWallEndsMs: roundMs(median(metrics.moveOpenWallEnds)),
          daylightInputsMs: roundMs(median(metrics.moveDaylightInputs)),
          totalNonRenderMs: roundMs(median(metrics.moveAllNonRender)),
        },
        undo: {
          commitTotalMs: roundMs(undoCommitTotal),
          commitBreakdown: {
            transactMs: roundMs(undoTransact),
            spatialGridSettlerMs: roundMs(undoSpatialGridSettler),
            spaceDetectionSettlerMs: roundMs(undoSpaceDetectionSettler),
            groundSeatSubMs: roundMs(undoGroundSeatSub),
            roomSelectionSubMs: roundMs(undoRoomSelectSub),
            revealCommitSubMs: roundMs(undoRevealCommitSub),
          },
          slabSupportMs: roundMs(median(metrics.undoSlabSupport)),
          openWallEndsMs: roundMs(median(metrics.undoOpenWallEnds)),
          daylightInputsMs: roundMs(median(metrics.undoDaylightInputs)),
          totalNonRenderMs: roundMs(median(metrics.undoAllNonRender)),
        },
      },
      null,
      2,
    ),
  )
}

await main()
