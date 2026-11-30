// S5 gate (do not edit while implementing the spike): reads a spike output directory and checks it
// against expectations computed here from the scene document, core's resolvers and `worldPose`,
// never from the spike's own numbers. `run.test.ts` drives it.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  type AnyNode,
  type AnyNodeId,
  buildFloorplanContext,
  calculateLevelMiters,
  computeSegmentTransforms,
  cutterContextNodes,
  type FloorplanViewState,
  type GeometryContext,
  getDoorOpeningSize,
  getLevelElevations,
  getOpeningWallCut,
  getRenderableSlabPolygon,
  getWallBodyCenterOffset,
  getWallPlanFootprint,
  getWallThickness,
  isCurvedWall,
  liftedManualSlab,
  loadPlugin,
  nodeRegistry,
  openingHostFacing,
  resolveLevelId,
  resolveStraightStairConstruction,
  resolveWinderStairConstruction,
  type SlabNode,
  type StairNode,
  type StairSegmentNode,
  slabPolygonContextFromGeometry,
  stairSegmentConstructionError,
  stairSegmentDetailError,
  type WallNode,
  withHostedCutterHoles,
  worldPoses,
} from '@pascal-app/core'
import { area, difference, union } from '@pascal-app/core/polygon-boolean'
import {
  captureRegistryVersions,
  createSceneEnvironment,
  createSceneStore,
  effectIds,
  openDetachedScene,
  sceneDocumentOf,
} from '@pascal-app/core/runtime'
import {
  activeSpatialGrid,
  createSnapshotSpatialGrid,
  getWallEffectiveHeightForNodes,
  withSpatialGrid,
} from '@pascal-app/core/spatial-grid'
import { ShapeUtils, Vector2 } from 'three'

// Tolerances. Each was checked against the meshes the viewer's own builders produce for both
// fixtures (wall, slab and door builders called directly; stair segments from the viewer's
// segment profile), where the observed deviation is 0 to 1e-4 m unless noted.
const TOL = {
  /** Wall extents in the wall frame: thickness, ends (mitred footprint), top. */
  wall: 0.01,
  /** A wall's bottom may reach down to its level's floor (face bases under a raised slab). */
  wallBelowLevel: 0.05,
  /** Rough-opening width and the clear width between jambs. */
  openingWidth: 0.001,
  /** Rough-opening height. */
  openingHeight: 0.01,
  /** Opening centre against the cut computed from the document. */
  openingCentre: 0.02,
  /** Slab top: the walking surface is at the slab's elevation. */
  slabTop: 0.002,
  /** Slab top area against its renderable polygon less its holes (relative). */
  slabArea: 0.01,
  /** Stair segment extents and stair rise. */
  stair: 0.01,
  /** Boundary edges (welded at 0.1 mm) a closed mesh may still show: CSG slivers measured up to 2.1 mm. */
  openBoundary: 0.01,
  /** Storey stacking, per level: median wall top against base + support + height. */
  storey: 0.02,
} as const

export const FAMILY_KINDS = ['wall', 'slab', 'door', 'stair', 'stair-segment'] as const
export type FamilyKind = (typeof FAMILY_KINDS)[number]
type Vec3 = [number, number, number]
type Frame = { position: Vec3; axes: [Vec3, Vec3, Vec3] }
type Nodes = Record<string, AnyNode>

export type ManifestEntry = {
  kind: FamilyKind
  levelId: string
  status: 'ok' | 'unsupported' | 'none'
  reason?: string
  producedBy?: string
  mesh?: {
    file: string
    sha256: string
    vertexCount: number
    triangleCount: number
    bounds: { min: Vec3; max: Vec3 }
  }
  parts?: { name: 'frame' | 'leaf'; firstTriangle: number; triangleCount: number }[]
  opening?: {
    wallId: string
    center: Vec3
    axis: Vec3
    normal: Vec3
    width: number
    height: number
    clearWidth: number
    operationState: number
  }
}
export type Manifest = { format: string; frame: string; nodes: Record<string, ManifestEntry> }
export type OutputMesh = { positions: Float32Array; indices: Uint32Array }
export type SpikeOutput = {
  manifest: Manifest
  meshes: Map<string, OutputMesh>
  problems: string[]
}

export const OUTPUT_FORMAT = 'pascal-headless-geometry@0'

// ---------------------------------------------------------------------------------------------
// The scene, as the editor holds it after loading, with the built-in definitions registered.

export type GateScene = {
  nodes: Nodes
  pose(id: string): Frame
  levelOf(id: string): string
  ofKind<K extends FamilyKind>(kind: K): Extract<AnyNode, { type: K }>[]
}

let registry: Promise<void> | undefined

/** The built-in definitions, which `worldPose` needs for floor-placed lifts (a stair on a slab). */
export function registerBuiltins(): Promise<void> {
  registry ??= (async () => {
    if (nodeRegistry.get('stair')) return
    const { builtinPlugin } = await import('@pascal-app/nodes')
    await loadPlugin(builtinPlugin)
  })()
  return registry
}

/** Migrated by the load path, then settled by `reconcileDocument`, on stores of its own. */
export async function loadGateScene(file: string): Promise<GateScene> {
  await registerBuiltins()
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  const rawNodes = (raw.nodes ?? raw) as Record<AnyNodeId, AnyNode>
  const roots = Object.values(rawNodes)
    .filter((node) => !node.parentId)
    .map((node) => node.id as AnyNodeId)
  const store = createSceneStore(createSceneEnvironment('s5 gate'))
  store
    .getState()
    .setScene(rawNodes, roots, { materials: raw.materials, collections: raw.collections })
  for (let i = 0; i < 6; i++) await Promise.resolve()
  const detached = openDetachedScene(sceneDocumentOf(store), {
    base: { kind: 'draft', id: 's5-gate', updatedAt: '2026-11-29T00:00:00.000Z' },
    context: {
      activeLevelId: null,
      selection: [],
      units: 'metric',
      catalogVersion: 'fixture',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds('s5-gate'),
  })
  detached.host().reconcile()
  const nodes = detached.store.getState().nodes as Nodes
  const poses = worldPoses(nodes as Record<AnyNodeId, AnyNode>)
  return {
    nodes,
    pose(id) {
      const pose = poses.pose(id as AnyNodeId)
      if (!pose) throw new Error(`no world pose for ${id}`)
      return pose as Frame
    },
    levelOf(id) {
      let node = nodes[id]
      while (node && node.type !== 'level') node = node.parentId ? nodes[node.parentId] : undefined
      return node?.id ?? ''
    },
    ofKind(kind) {
      return Object.values(nodes)
        .filter((node) => node.type === kind)
        .sort((a, b) => a.id.localeCompare(b.id)) as never
    },
  }
}

function supportGrid(scene: GateScene) {
  const grid = createSnapshotSpatialGrid(() => scene.nodes, resolveLevelId)
  return <T>(run: () => T) => withSpatialGrid(() => grid, run)
}

function wallSupport(scene: GateScene, inGrid: ReturnType<typeof supportGrid>, wall: WallNode) {
  return inGrid(() =>
    activeSpatialGrid().getSlabSupportForWall(
      wall.parentId ?? '',
      wall.start,
      wall.end,
      wall.curveOffset ?? 0,
      wall.thickness,
      wall.supportSlabId,
      undefined,
      wall.supportOffset,
      wall.justification,
    ),
  )
}

/**
 * The frame the viewer draws a wall in: `worldPose`'s axes, origin at the wall's start on its
 * elected support with `supportOffset` counted once. `worldPose` counts `supportOffset` twice
 * (39 walls of scene-07 carry ±0.05 m); for every other wall the two frames are the same.
 */
function viewerWallFrame(scene: GateScene, inGrid: ReturnType<typeof supportGrid>, wall: WallNode) {
  const support = wallSupport(scene, inGrid, wall)
  const level = scene.pose(wall.parentId ?? '')
  const frame: Frame = {
    position: toSite(level, [wall.start[0], support.elevation, wall.start[1]]),
    axes: scene.pose(wall.id).axes,
  }
  return { frame, support }
}

// ---------------------------------------------------------------------------------------------
// Reading the output.

const sortedKeys = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.every(sortedKeys)
  if (!value || typeof value !== 'object') return true
  const keys = Object.keys(value)
  return (
    keys.every((key, i) => i === 0 || keys[i - 1]! < key) &&
    keys.every((key) => sortedKeys((value as Record<string, unknown>)[key]))
  )
}

const isVec3 = (value: unknown): value is Vec3 =>
  Array.isArray(value) && value.length === 3 && value.every((v) => Number.isFinite(v))

/** Every file under `dir`, relative and sorted. */
export function listFiles(dir: string): string[] {
  const files: string[] = []
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) walk(path)
      else files.push(relative(dir, path))
    }
  }
  if (existsSync(dir)) walk(dir)
  return files.sort()
}

export function readOutput(dir: string): SpikeOutput {
  const problems: string[] = []
  const meshes = new Map<string, OutputMesh>()
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return {
      manifest: { format: '', frame: '', nodes: {} },
      meshes,
      problems: ['no manifest.json'],
    }
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest
  if (manifest.format !== OUTPUT_FORMAT) problems.push(`format is not ${OUTPUT_FORMAT}`)
  if (manifest.frame !== 'site') problems.push('frame is not "site"')
  if (!sortedKeys(manifest)) problems.push('manifest object keys are not sorted')
  const expectedFiles = new Set(['manifest.json'])
  for (const [id, entry] of Object.entries(manifest.nodes ?? {})) {
    const at = (problem: string) => problems.push(`${id}: ${problem}`)
    if (!FAMILY_KINDS.includes(entry.kind)) at(`kind ${entry.kind} is not one of the four families`)
    if (typeof entry.levelId !== 'string') at('no levelId')
    if (!['ok', 'unsupported', 'none'].includes(entry.status)) at(`status ${entry.status}`)
    if (entry.status !== 'ok') {
      if (!entry.reason) at(`status ${entry.status} without a reason`)
      if (entry.mesh) at(`status ${entry.status} with a mesh`)
      continue
    }
    if (!entry.producedBy) at('no producedBy')
    const mesh = entry.mesh
    if (!mesh) {
      at('status ok without a mesh')
      continue
    }
    if (mesh.file !== `meshes/${id}.bin`) at(`mesh file ${mesh.file} is not meshes/${id}.bin`)
    expectedFiles.add(mesh.file)
    const { vertexCount: v, triangleCount: t } = mesh
    if (!Number.isInteger(v) || !Number.isInteger(t) || v < 3 || t < 1) {
      at(`counts ${v} vertices, ${t} triangles`)
      continue
    }
    const path = join(dir, mesh.file)
    if (!existsSync(path)) {
      at('mesh file missing')
      continue
    }
    const bytes = readFileSync(path)
    if (bytes.length !== 12 * v + 12 * t)
      at(`file is ${bytes.length} bytes, not ${12 * v + 12 * t}`)
    if (createHash('sha256').update(bytes).digest('hex') !== mesh.sha256) at('sha256 mismatch')
    if (bytes.length !== 12 * v + 12 * t) continue
    const copy = new Uint8Array(bytes).buffer
    const positions = new Float32Array(copy, 0, 3 * v)
    const indices = new Uint32Array(copy, 12 * v, 3 * t)
    if (!positions.every(Number.isFinite)) at('non-finite position')
    if (!indices.every((i) => i < v)) at('index out of range')
    const min: Vec3 = [Infinity, Infinity, Infinity]
    const max: Vec3 = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < positions.length; i++) {
      min[i % 3] = Math.min(min[i % 3]!, positions[i]!)
      max[i % 3] = Math.max(max[i % 3]!, positions[i]!)
    }
    const { bounds } = mesh
    if (
      !bounds ||
      !isVec3(bounds.min) ||
      !isVec3(bounds.max) ||
      [0, 1, 2].some(
        (i) =>
          Math.abs(bounds.min[i]! - min[i]!) > 1e-6 || Math.abs(bounds.max[i]! - max[i]!) > 1e-6,
      )
    )
      at('bounds are not the bounds of the positions')
    if (entry.parts) {
      let next = 0
      for (const part of entry.parts) {
        if (part.name !== 'frame' && part.name !== 'leaf') at(`part name ${part.name}`)
        if (part.firstTriangle !== next) at('parts are not contiguous from triangle 0')
        next = part.firstTriangle + part.triangleCount
      }
      if (next !== t) at('parts do not cover every triangle')
    }
    meshes.set(id, { positions, indices })
  }
  for (const file of listFiles(dir))
    if (!expectedFiles.has(file)) problems.push(`stray file ${file}`)
  return { manifest, meshes, problems }
}

/** Each family node of the document with its entry; extra or missing entries as problems. */
export function coverage(scene: GateScene, output: SpikeOutput, kind: FamilyKind): string[] {
  const problems: string[] = []
  const ids = new Set(scene.ofKind(kind).map((node) => node.id as string))
  for (const [id, entry] of Object.entries(output.manifest.nodes ?? {})) {
    if (entry.kind === kind && !ids.has(id))
      problems.push(`${id}: listed as ${kind}, not in the scene`)
  }
  for (const node of scene.ofKind(kind)) {
    const entry = output.manifest.nodes?.[node.id]
    if (!entry) {
      problems.push(`${node.id}: missing`)
      continue
    }
    if (entry.kind !== kind) problems.push(`${node.id}: kind ${entry.kind}`)
    if (entry.levelId !== scene.levelOf(node.id))
      problems.push(`${node.id}: levelId ${entry.levelId}, expected ${scene.levelOf(node.id)}`)
    const allowed =
      kind === 'stair'
        ? ['ok', 'none']
        : kind === 'stair-segment' && segmentDrawsNothing(scene, node as StairSegmentNode)
          ? ['ok', 'none']
          : ['ok']
    if (!allowed.includes(entry.status))
      problems.push(`${node.id}: status ${entry.status}${entry.reason ? ` (${entry.reason})` : ''}`)
    else if (entry.status === 'ok' && !output.meshes.has(node.id))
      problems.push(`${node.id}: mesh unreadable`)
  }
  return problems
}

function segmentDrawsNothing(scene: GateScene, segment: StairSegmentNode): boolean {
  const stair = segment.parentId ? scene.nodes[segment.parentId] : undefined
  return (
    Boolean(stairSegmentDetailError(segment)) ||
    Boolean(stairSegmentConstructionError(segment, stair?.type === 'stair' ? stair : undefined))
  )
}

// ---------------------------------------------------------------------------------------------
// Geometry helpers on output meshes (site frame) and gate frames.

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const length = (a: Vec3) => Math.sqrt(dot(a, a))
const toSite = (f: Frame, p: Vec3): Vec3 =>
  [0, 1, 2].map(
    (i) => f.position[i]! + f.axes[0][i]! * p[0] + f.axes[1][i]! * p[1] + f.axes[2][i]! * p[2],
  ) as Vec3
const toLocal = (f: Frame, p: Vec3): Vec3 => {
  const d = sub(p, f.position)
  return [dot(d, f.axes[0]), dot(d, f.axes[1]), dot(d, f.axes[2])]
}

type Range = { first: number; count: number }
const allTriangles = (mesh: OutputMesh): Range => ({ first: 0, count: mesh.indices.length / 3 })

function vertex(mesh: OutputMesh, index: number): Vec3 {
  const i = mesh.indices[index]! * 3
  return [mesh.positions[i]!, mesh.positions[i + 1]!, mesh.positions[i + 2]!]
}

function localBounds(mesh: OutputMesh, f: Frame, range = allTriangles(mesh)) {
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (let t = range.first; t < range.first + range.count; t++)
    for (let k = 0; k < 3; k++) {
      const p = toLocal(f, vertex(mesh, 3 * t + k))
      for (let i = 0; i < 3; i++) {
        min[i] = Math.min(min[i]!, p[i]!)
        max[i] = Math.max(max[i]!, p[i]!)
      }
    }
  return { min, max }
}

/** Where the segment a→b crosses the mesh, as fractions of its length (Möller–Trumbore, both windings). */
function segmentCrossings(
  mesh: OutputMesh,
  a: Vec3,
  b: Vec3,
  range = allTriangles(mesh),
): number[] {
  const dir = sub(b, a)
  const crossings: number[] = []
  for (let t = range.first; t < range.first + range.count; t++) {
    const v0 = vertex(mesh, 3 * t)
    const e1 = sub(vertex(mesh, 3 * t + 1), v0)
    const e2 = sub(vertex(mesh, 3 * t + 2), v0)
    const p = cross(dir, e2)
    const det = dot(e1, p)
    if (Math.abs(det) < 1e-12) continue
    const s = sub(a, v0)
    const u = dot(s, p) / det
    if (u < 0 || u > 1) continue
    const q = cross(s, e1)
    const v = dot(dir, q) / det
    if (v < 0 || u + v > 1) continue
    const along = dot(e2, q) / det
    if (along >= 0 && along <= 1) crossings.push(along)
  }
  return crossings
}

const segmentHits = (mesh: OutputMesh, a: Vec3, b: Vec3, range = allTriangles(mesh)) =>
  segmentCrossings(mesh, a, b, range).length

/** Total length of edges used by one triangle only, after welding vertices within 0.1 mm. */
function openBoundaryLength(mesh: OutputMesh, eps = 1e-4): number {
  const cells = new Map<string, number[]>()
  const points: Vec3[] = []
  const canonical = new Map<number, number>()
  const weld = (index: number) => {
    const known = canonical.get(index)
    if (known !== undefined) return known
    const i = index * 3
    const p: Vec3 = [mesh.positions[i]!, mesh.positions[i + 1]!, mesh.positions[i + 2]!]
    const c = p.map((x) => Math.floor(x / eps))
    let found = -1
    search: for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const j of cells.get(`${c[0]! + dx},${c[1]! + dy},${c[2]! + dz}`) ?? []) {
            const q = points[j]!
            if ([0, 1, 2].every((k) => Math.abs(q[k]! - p[k]!) <= eps)) {
              found = j
              break search
            }
          }
    if (found < 0) {
      found = points.length
      points.push(p)
      const key = c.join(',')
      cells.set(key, [...(cells.get(key) ?? []), found])
    }
    canonical.set(index, found)
    return found
  }
  const edges = new Map<string, number>()
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [
      weld(mesh.indices[t]!),
      weld(mesh.indices[t + 1]!),
      weld(mesh.indices[t + 2]!),
    ]
    if (a === b || b === c || a === c) continue
    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const key = u < v ? `${u}|${v}` : `${v}|${u}`
      edges.set(key, (edges.get(key) ?? 0) + 1)
    }
  }
  let open = 0
  for (const [key, uses] of edges) {
    if (uses !== 1) continue
    const [u, v] = key.split('|').map(Number)
    open += length(sub(points[u!]!, points[v!]!))
  }
  return open
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

const fmt = (x: number) => x.toFixed(4)

function okMesh(output: SpikeOutput, id: string): OutputMesh | undefined {
  return output.manifest.nodes?.[id]?.status === 'ok' ? output.meshes.get(id) : undefined
}

// ---------------------------------------------------------------------------------------------
// Walls.

/**
 * In the wall's frame (+X along the chord from start, +Y up, origin on its support as the viewer
 * places it; see `viewerWallFrame`): the ends match the
 * mitred plan footprint, the thickness and top match the wall, the bottom reaches its support,
 * every hosted door and window is a hole with wall above it, and the mesh is closed. Extents and
 * holes are checked on straight standard walls (all walls of both fixtures); closedness on walls
 * at least two thicknesses long (stub walls of a few centimetres collapse in the real builder).
 */
export function checkWalls(scene: GateScene, output: SpikeOutput): string[] {
  const problems: string[] = []
  const inGrid = supportGrid(scene)
  const levels = getLevelElevations(scene.nodes as Record<AnyNodeId, AnyNode>)
  const miters = new Map<string, ReturnType<typeof calculateLevelMiters>>()
  for (const wall of scene.ofKind('wall')) {
    const mesh = okMesh(output, wall.id)
    if (!mesh) continue
    const at = (problem: string) => problems.push(`${wall.id}: ${problem}`)
    const levelId = wall.parentId ?? ''
    const level = scene.nodes[levelId]
    if (!miters.has(levelId) && level?.type === 'level')
      miters.set(
        levelId,
        calculateLevelMiters(
          level.children
            .map((id) => scene.nodes[id])
            .filter((node): node is WallNode => node?.type === 'wall'),
        ),
      )
    const { frame: f, support } = viewerWallFrame(scene, inGrid, wall)
    const thickness = getWallThickness(wall)
    const chord = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
    const b = localBounds(mesh, f)
    const standard = !isCurvedWall(wall) && (wall.wallType ?? 'standard') === 'standard'

    if (standard) {
      const depth = b.max[2] - b.min[2]
      if (Math.abs(depth - thickness) > TOL.wall)
        at(`thickness ${fmt(depth)}, expected ${fmt(thickness)}`)
      const levelFrame = scene.pose(levelId)
      const footprint = getWallPlanFootprint(wall, miters.get(levelId)!).map(
        ({ x, y }) => toLocal(f, toSite(levelFrame, [x, 0, y]))[0],
      )
      const [from, to] = [Math.min(...footprint), Math.max(...footprint)]
      if (Math.abs(b.min[0] - from) > TOL.wall || Math.abs(b.max[0] - to) > TOL.wall)
        at(
          `runs ${fmt(b.min[0])}..${fmt(b.max[0])} along its chord (${fmt(chord)} m), footprint ${fmt(from)}..${fmt(to)}`,
        )
    }
    const height = inGrid(() =>
      Math.max(
        getWallEffectiveHeightForNodes(wall, scene.nodes, 0),
        getWallEffectiveHeightForNodes(wall, scene.nodes, 1),
      ),
    )
    if (Math.abs(b.max[1] - height) > TOL.wall) at(`top ${fmt(b.max[1])}, expected ${fmt(height)}`)
    const storey = levels.get(levelId)?.height ?? 0
    if (b.min[1] > TOL.wall || b.min[1] < -(storey + TOL.wallBelowLevel))
      at(`bottom ${fmt(b.min[1])} is not between its level floor and its support`)

    if (standard) {
      const centre = getWallBodyCenterOffset(wall)
      const reach = thickness / 2 + 0.3
      for (const childId of wall.children ?? []) {
        const opening = scene.nodes[childId]
        if (opening?.type !== 'door' && opening?.type !== 'window') continue
        const cut = getOpeningWallCut(wall, opening, scene.nodes, support)
        const size = getDoorOpeningSize(opening)
        const x = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
        const mid = (cut.bottom + cut.top) / 2 - support.elevation
        const through = (y: number) =>
          segmentHits(mesh, toSite(f, [x, y, centre - reach]), toSite(f, [x, y, centre + reach]))
        if (through(mid) > 0) at(`no hole through ${opening.type} ${opening.id}`)
        const head = cut.top - support.elevation
        if (b.max[1] - head >= 0.1 && through((head + b.max[1]) / 2) === 0)
          at(`no wall above ${opening.type} ${opening.id}`)
      }
    }
    if (chord >= 2 * thickness) {
      const open = openBoundaryLength(mesh)
      if (open > TOL.openBoundary) at(`open: ${fmt(open)} m of boundary edges`)
    }
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Slabs.

const VIEW = {
  purpose: 'document',
  automaticDimensions: false,
  unit: 'metric',
  selected: false,
  highlighted: false,
  hovered: false,
  moving: false,
  palette: {},
} as unknown as FloorplanViewState

function slabContext(scene: GateScene, slab: SlabNode): GeometryContext {
  return {
    ...buildFloorplanContext(slab, scene.nodes, VIEW, undefined),
    viewState: undefined,
    extensions: undefined,
    materials: {},
    levelData: undefined,
  } as GeometryContext
}

function pointInRing(ring: [number, number][], [x, z]: [number, number]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i]!
    const [xj, zj] = ring[j]!
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside
  }
  return inside
}

/** A point well inside a ring: the centroid of its largest triangle. */
function interiorPoint(ring: [number, number][]): [number, number] {
  const contour = ring.map(([x, z]) => new Vector2(x, z))
  let best: [number, number] = ring[0]!
  let bestArea = -1
  for (const [a, b, c] of ShapeUtils.triangulateShape(contour, [])) {
    const [p, q, r] = [contour[a!]!, contour[b!]!, contour[c!]!]
    const twice = Math.abs((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x))
    if (twice > bestArea) {
      bestArea = twice
      best = [(p.x + q.x + r.x) / 3, (p.y + q.y + r.y) / 3]
    }
  }
  return best
}

/**
 * In the slab's frame (its level): the walking surface is at the slab's elevation, its upward
 * area is the renderable polygon (edges snapped to wall faces) less its holes and hosted cutters,
 * each hole wholly inside the slab is open, and the mesh is closed. Checked on manual, solid
 * slabs (no plate role, not recessed, no deck boards, no railings): every slab of both fixtures.
 */
export function checkSlabs(scene: GateScene, output: SpikeOutput): string[] {
  const problems: string[] = []
  for (const slab of scene.ofKind('slab')) {
    const mesh = okMesh(output, slab.id)
    if (!mesh) continue
    const at = (problem: string) => problems.push(`${slab.id}: ${problem}`)
    const open = openBoundaryLength(mesh)
    if (open > TOL.openBoundary) at(`open: ${fmt(open)} m of boundary edges`)
    if (slab.plateRole || slab.recessed || slab.railing?.length) continue
    const f = scene.pose(slab.id)
    const ctx = slabContext(scene, slab)
    const top = liftedManualSlab(scene.nodes as Record<AnyNodeId, AnyNode>, slab).elevation
    const b = localBounds(mesh, f)
    if (Math.abs(b.max[1] - top) > TOL.slabTop) at(`top ${fmt(b.max[1])}, expected ${fmt(top)}`)

    const outline = getRenderableSlabPolygon(slab, slabPolygonContextFromGeometry(ctx))
    const holes = withHostedCutterHoles(slab, cutterContextNodes(slab, ctx)).holes.filter(
      (hole) => hole.length >= 3,
    )
    const expected = area(
      holes.length ? difference(outline, union(holes)) : [{ outer: outline, holes: [] }],
    )
    let upward = 0
    for (let t = 0; t < mesh.indices.length / 3; t++) {
      const [p, q, r] = [0, 1, 2].map((k) => toLocal(f, vertex(mesh, 3 * t + k))) as [
        Vec3,
        Vec3,
        Vec3,
      ]
      const n = cross(sub(q, p), sub(r, p))
      const twice = length(n)
      if (twice === 0 || Math.abs(n[1]) / twice < 0.99) continue
      if (Math.abs((p[1] + q[1] + r[1]) / 3 - top) <= 0.005) upward += twice / 2
    }
    if (Math.abs(upward / expected - 1) > TOL.slabArea)
      at(`walking surface ${upward.toFixed(3)} m², expected ${expected.toFixed(3)} m²`)

    for (const hole of holes) {
      if (!hole.every((point) => pointInRing(outline, point))) continue
      const [x, z] = interiorPoint(hole)
      if (
        segmentHits(mesh, toSite(f, [x, b.max[1] + 0.5, z]), toSite(f, [x, b.min[1] - 0.5, z])) > 0
      )
        at(`hole at ${fmt(x)}, ${fmt(z)} is closed`)
    }
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Doors.

/**
 * The opening record matches the cut the document asks of its wall (rough width and height,
 * centre on the wall body's mid-plane, the wall's axis and normal, clear width between the
 * jambs, operation state). The mesh splits into `frame` (fixed to the wall) and `leaf` (what
 * fills the opening); the frame stands in the hole (centred on it, head at its top, down to its
 * bottom) and leaves the passage through it clear. Doors on roof-segment faces are out of scope
 * (none in the fixtures).
 */
export function checkDoors(scene: GateScene, output: SpikeOutput): string[] {
  const problems: string[] = []
  const inGrid = supportGrid(scene)
  for (const door of scene.ofKind('door')) {
    const mesh = okMesh(output, door.id)
    const entry = output.manifest.nodes?.[door.id]
    if (!mesh || !entry) continue
    const at = (problem: string) => problems.push(`${door.id}: ${problem}`)
    const wall = door.parentId ? scene.nodes[door.parentId] : undefined
    if (wall?.type !== 'wall') continue
    const { frame: f, support } = viewerWallFrame(scene, inGrid, wall)
    const thickness = getWallThickness(wall)
    const cut = getOpeningWallCut(wall, door, scene.nodes, support)
    const size = getDoorOpeningSize(door)
    const x = door.position[0] - size.leafOffsetX * openingHostFacing(door)
    const centre = toSite(f, [
      x,
      (cut.bottom + cut.top) / 2 - support.elevation,
      getWallBodyCenterOffset(wall),
    ])

    const opening = entry.opening
    if (!opening) at('no opening record')
    else {
      if (opening.wallId !== wall.id) at(`opening.wallId ${opening.wallId}`)
      if (Math.abs(opening.width - size.width) > TOL.openingWidth)
        at(`opening.width ${opening.width}, expected ${size.width}`)
      const height = cut.top - cut.bottom
      if (Math.abs(opening.height - height) > TOL.openingHeight)
        at(`opening.height ${opening.height}, expected ${fmt(height)}`)
      if (!isVec3(opening.center) || length(sub(opening.center, centre)) > TOL.openingCentre)
        at(`opening.center ${JSON.stringify(opening.center)}, expected ${centre.map(fmt)}`)
      if (!isVec3(opening.axis) || dot(opening.axis, f.axes[0]) < 0.999)
        at('opening.axis is not the wall axis')
      if (!isVec3(opening.normal) || Math.abs(dot(opening.normal, f.axes[2])) < 0.999)
        at('opening.normal is not the wall normal')
      const clear =
        door.openingKind === 'opening' ? size.width : size.width - 2 * door.frameThickness
      if (Math.abs(opening.clearWidth - clear) > TOL.openingWidth)
        at(`opening.clearWidth ${opening.clearWidth}, expected ${fmt(clear)}`)
      if (opening.operationState !== (door.operationState ?? 0))
        at(`opening.operationState ${opening.operationState}, expected ${door.operationState ?? 0}`)
    }

    const parts = entry.parts ?? []
    const frame = parts.find((part) => part.name === 'frame')
    const leaf = parts.find((part) => part.name === 'leaf')
    if (!frame || frame.triangleCount < 1) {
      at('no frame part')
      continue
    }
    if (door.openingKind !== 'opening' && (!leaf || leaf.triangleCount < 1)) at('no leaf part')
    // Measured in the wall's frame: the viewer seats an opening on its floor datum
    // (`getOpeningWallPlacement`), which `worldPose` of the door does not (stored position only).
    const range = { first: frame.firstTriangle, count: frame.triangleCount }
    const b = localBounds(mesh, f, range)
    const [w, h, d] = [0, 1, 2].map((i) => b.max[i]! - b.min[i]!) as Vec3
    if (w < size.width - 0.02 || w > size.width + 0.3)
      at(`frame is ${fmt(w)} wide, opening ${fmt(size.width)}`)
    if (h < size.height - 0.02 || h > size.height + 0.3)
      at(`frame is ${fmt(h)} high, opening ${fmt(size.height)}`)
    // A garage door's overhead tracks run into the room (2.4 m on scene-07's tilt-up door).
    if (d > thickness + 3) at(`frame is ${fmt(d)} deep in a ${fmt(thickness)} wall`)
    if (Math.abs((b.min[0] + b.max[0]) / 2 - x) > TOL.openingCentre)
      at(
        `frame is centred at ${fmt((b.min[0] + b.max[0]) / 2)} along the wall, opening at ${fmt(x)}`,
      )
    const head = cut.top - support.elevation
    if (Math.abs(b.max[1] - head) > TOL.openingCentre)
      at(`frame head at ${fmt(b.max[1])}, the cut's top at ${fmt(head)}`)
    if (b.min[1] > cut.bottom - support.elevation + TOL.openingCentre)
      at(
        `frame stops at ${fmt(b.min[1])}, above the cut's bottom ${fmt(cut.bottom - support.elevation)}`,
      )
    const reach = thickness / 2 + 0.3
    const normal = f.axes[2]
    const a = centre.map((c, i) => c - normal[i]! * reach) as Vec3
    const z = centre.map((c, i) => c + normal[i]! * reach) as Vec3
    if (segmentHits(mesh, a, z, range) > 0)
      at('frame blocks the passage through the opening centre')
  }
  return problems
}

// ---------------------------------------------------------------------------------------------
// Stairs.

export type StairArrival = { stairId: string; top: number; floor: number; riser: number }

/**
 * In each segment's frame (`worldPose`: the stair's chain, the stair lifted onto its floor), a
 * flight tops out at its height and a landing at 0; segments drawn from the plain profile (no
 * construction detail, both fixtures) span their width across X and their length along +Z, and a
 * flight's surface over each tread centre is that tread. Along a
 * stair the segments climb, and the top is the stair base plus the sum of its flights. Where the
 * document's stair lands within a riser of the floor of the level above (at the top segment's
 * centre), the mesh does too; those stairs are returned so the caller can require one.
 */
export function checkStairs(
  scene: GateScene,
  output: SpikeOutput,
): { problems: string[]; arrivals: StairArrival[] } {
  const problems: string[] = []
  const arrivals: StairArrival[] = []
  const elevations = getLevelElevations(scene.nodes as Record<AnyNodeId, AnyNode>)
  for (const stair of scene.ofKind('stair') as StairNode[]) {
    const segments = (stair.children ?? [])
      .map((id) => scene.nodes[id])
      .filter((node): node is StairSegmentNode => node?.type === 'stair-segment')
    if (segments.length === 0) continue
    const transforms = computeSegmentTransforms(segments)
    const tops: number[] = []
    segments.forEach((segment, i) => {
      const mesh = okMesh(output, segment.id)
      if (!mesh) return
      const at = (problem: string) => problems.push(`${segment.id}: ${problem}`)
      const b = localBounds(mesh, scene.pose(segment.id))
      const top = segment.segmentType === 'landing' ? 0 : segment.height
      if (Math.abs(b.max[1] - top) > TOL.stair) at(`top ${fmt(b.max[1])}, expected ${fmt(top)}`)
      const absolute = transforms[i]!.position[1]
      const plain =
        !resolveStraightStairConstruction(segment, absolute, stair) &&
        !resolveWinderStairConstruction(segment, absolute, stair)
      if (plain) {
        if (Math.abs(b.max[0] - b.min[0] - segment.width) > TOL.stair)
          at(`width ${fmt(b.max[0] - b.min[0])}, expected ${fmt(segment.width)}`)
        if (Math.abs(b.min[2]) > TOL.stair || Math.abs(b.max[2] - segment.length) > TOL.stair)
          at(`runs ${fmt(b.min[2])}..${fmt(b.max[2])}, expected 0..${fmt(segment.length)}`)
        // A flight is steps, not a ramp or a block: the surface over each tread's centre is that
        // tread, one riser above the last.
        if (segment.segmentType !== 'landing' && segment.stepCount > 0) {
          const pose = scene.pose(segment.id)
          const going = segment.length / segment.stepCount
          const riser = segment.height / segment.stepCount
          for (let step = 0; step < segment.stepCount; step++) {
            const z = (step + 0.5) * going
            const [from, to] = [b.max[1] + 1, b.min[1] - 1]
            const first = Math.min(
              ...segmentCrossings(mesh, toSite(pose, [0, from, z]), toSite(pose, [0, to, z])),
            )
            const surface = from + (to - from) * first
            if (!(Math.abs(surface - (step + 1) * riser) <= TOL.stair))
              at(`tread ${step + 1} at ${fmt(surface)}, expected ${fmt((step + 1) * riser)}`)
          }
        }
      }
      let siteTop = -Infinity
      for (let k = 1; k < mesh.positions.length; k += 3)
        siteTop = Math.max(siteTop, mesh.positions[k]!)
      tops.push(siteTop)
    })
    if (tops.length !== segments.length) continue
    const at = (problem: string) => problems.push(`${stair.id}: ${problem}`)
    tops.forEach((top, i) => {
      if (i > 0 && top < tops[i - 1]! - 0.001)
        at(
          `segment ${segments[i]!.id} tops out at ${fmt(top)}, below the previous ${fmt(tops[i - 1]!)}`,
        )
    })
    const base = scene.pose(stair.id).position[1]
    const rise = segments.reduce((sum, s) => sum + (s.segmentType === 'landing' ? 0 : s.height), 0)
    const meshTop = Math.max(...tops)
    if (Math.abs(meshTop - (base + rise)) > TOL.stair)
      at(`tops out at ${fmt(meshTop)}, expected base ${fmt(base)} + rise ${fmt(rise)}`)

    const source = elevations.get(scene.levelOf(stair.id))
    if (!source) continue
    const above = [...elevations.entries()].find(
      ([, e]) => e.buildingId === source.buildingId && e.ordinal === source.ordinal + 1,
    )
    if (!above) continue
    const [aboveId] = above
    const last = segments[segments.length - 1]!
    const lastTop = last.segmentType === 'landing' ? 0 : last.height
    const arrival = toSite(scene.pose(last.id), [0, lastTop, last.length / 2])
    const levelFrame = scene.pose(aboveId)
    const [ax, , az] = toLocal(levelFrame, arrival)
    const floors = scene
      .ofKind('slab')
      .filter((slab) => slab.parentId === aboveId && pointInRing(slab.polygon, [ax, az]))
      .map((slab) => slab.elevation)
    const floor = levelFrame.position[1] + Math.max(0, ...floors)
    const riser = Math.max(
      ...segments
        .filter((s) => s.segmentType !== 'landing' && s.stepCount > 0)
        .map((s) => s.height / s.stepCount),
    )
    if (Math.abs(base + rise - floor) > riser) continue
    arrivals.push({ stairId: stair.id, top: meshTop, floor, riser })
    if (Math.abs(meshTop - floor) > riser)
      at(
        `tops out at ${fmt(meshTop)}, more than a riser (${fmt(riser)}) from the floor above at ${fmt(floor)}`,
      )
  }
  return { problems, arrivals }
}

// ---------------------------------------------------------------------------------------------
// Whole scene.

/**
 * Every mesh lies inside the scene's extent (plan extent of its walls and slabs plus 1 m; from a
 * metre below the lowest level to 3 m above the top of the highest), and each level's walls stand
 * where its storey puts them.
 */
export function checkScene(scene: GateScene, output: SpikeOutput): string[] {
  const problems: string[] = []
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  const elevations = getLevelElevations(scene.nodes as Record<AnyNodeId, AnyNode>)
  for (const [levelId, e] of elevations) {
    const y = scene.pose(levelId).position[1]
    min[1] = Math.min(min[1], y - 1)
    max[1] = Math.max(max[1], y + e.height + 3)
  }
  const plan = (levelId: string | null | undefined, points: readonly [number, number][]) => {
    const level = scene.pose(levelId ?? '')
    for (const [x, z] of points) {
      const p = toSite(level, [x, 0, z])
      for (const i of [0, 2]) {
        min[i] = Math.min(min[i]!, p[i]! - 1)
        max[i] = Math.max(max[i]!, p[i]! + 1)
      }
    }
  }
  for (const wall of scene.ofKind('wall')) plan(wall.parentId, [wall.start, wall.end])
  for (const slab of scene.ofKind('slab')) plan(slab.parentId, slab.polygon)
  for (const [id, entry] of Object.entries(output.manifest.nodes ?? {})) {
    const bounds = entry.status === 'ok' ? entry.mesh?.bounds : undefined
    if (!bounds || !isVec3(bounds.min) || !isVec3(bounds.max)) continue
    if ([0, 1, 2].some((i) => bounds.min[i]! < min[i]! || bounds.max[i]! > max[i]!))
      problems.push(`${id}: outside the scene extent`)
  }

  // Storeys, read from the stacking `getLevelElevations` resolves rather than from `worldPose`:
  // per level, the median wall top in the output against the median of base + elected support
  // + effective height. (In scene-07 a 1 m storey carries 2.7 m walls on 1.8 m slabs, so the
  // level offsets alone do not say where its walls stand.)
  const inGrid = supportGrid(scene)
  const tops = new Map<string, { measured: number[]; expected: number[] }>()
  for (const wall of scene.ofKind('wall')) {
    const bounds = okMesh(output, wall.id)
      ? output.manifest.nodes[wall.id]?.mesh?.bounds
      : undefined
    const levelId = wall.parentId ?? ''
    const level = elevations.get(levelId)
    const building = level?.buildingId ? scene.nodes[level.buildingId] : undefined
    if (!bounds || !isVec3(bounds.max) || !level || building?.type !== 'building') continue
    const support = wallSupport(scene, inGrid, wall).elevation
    const height = inGrid(() =>
      Math.max(
        getWallEffectiveHeightForNodes(wall, scene.nodes, 0),
        getWallEffectiveHeightForNodes(wall, scene.nodes, 1),
      ),
    )
    const entry = tops.get(levelId) ?? { measured: [], expected: [] }
    entry.measured.push(bounds.max[1])
    entry.expected.push((building.position?.[1] ?? 0) + level.baseY + support + height)
    tops.set(levelId, entry)
  }
  for (const [levelId, { measured, expected }] of tops) {
    const [m, e] = [median(measured), median(expected)]
    if (Math.abs(m - e) > TOL.storey)
      problems.push(
        `${levelId}: walls top out at ${fmt(m)} (median), the storey puts them at ${fmt(e)}`,
      )
  }
  return problems
}
