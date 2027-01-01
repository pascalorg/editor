import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AnyNode,
  clearSceneHistory,
  createTerrainField,
  encodeTerrainField,
  getSceneDocument,
  loadPlugin,
  nodeRegistry,
  registerNode,
  useScene,
  worldPose,
} from '@pascal-app/core'
import { type Frame, IDENTITY_FRAME } from '@pascal-app/core/procedural-items'
import {
  captureRegistryVersions,
  type DetachedScene,
  effectIds,
  loadCanonicalSnapshot,
  openDetachedScene,
  type SceneSnapshot,
} from '@pascal-app/core/runtime'
import { normalizeScene } from '@pascal-app/core/scene-migrations'
import {
  BaseNode,
  BlockNode,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  ColumnNode,
  ElementNode,
  ElementTypeNode,
  ItemNode,
  LevelNode,
  RampNode,
  SiteNode,
  TerrainBreakNode,
  TerrainTileNode,
  WallNode,
  WindowNode,
} from '@pascal-app/core/schema'
import { renderPlugin } from '@pascal-app/nodes/render'

/**
 * `worldPose(id, nodes)`: a node's frame in the site frame, read from the scene it is given.
 *
 * Conventions pinned here: right-handed, +Y up, metres; the site frame is the root (a site node is
 * at identity); a single-number `rotation` is a yaw about +Y and a positive yaw turns +X toward −Z;
 * a 3-tuple `rotation` is an intrinsic XYZ Euler (matrix Rx · Ry · Rz, three.js order 'XYZ');
 * `axes` are the frame's own unit X, Y and Z in site coordinates.
 */

type Vec3 = [number, number, number]
type Nodes = Record<string, AnyNode>

/** Kinds with no pose of their own: `worldPose` is null for them. */
const NO_POSE: Record<string, string> = {
  'element-type': 'A type describes reusable geometry and has no physical placement.',
  unit: 'A unit groups member zones (often on several levels) and stores no placement; nothing is placed in its frame. Its extent is its members’.',
}

const TOLERANCE = 1e-9
const ASSET = {
  id: 'asset-test',
  category: 'furniture',
  name: 'Test',
  thumbnail: 'asset://test.png',
  src: 'asset://test.glb',
}

const saved = JSON.parse(
  readFileSync(join(import.meta.dir, '__fixtures__/world-pose-corpus.json'), 'utf8'),
) as { rootNodeIds: string[]; nodes: Nodes }
// The site's own ground: a tile's samples are a blob no fixture file should carry.
const ground = { parentId: 'site_wp' as const }
for (const node of [
  RampNode.parse({
    ...ground,
    id: 'ramp_wp',
    start: [100, 120],
    segments: [{ type: 'line', end: [110, 120] }],
    endHeight: 0,
    terrainMode: 'none',
  }),
  TerrainBreakNode.parse({
    ...ground,
    id: 'terrain-break_wp',
    line: [
      [-60, 155],
      [160, 155],
    ],
    kind: 'cliff',
    left: 0,
    right: 'ground',
  }),
  TerrainTileNode.parse({
    ...ground,
    id: 'terrain-tile_wp',
    ix: 4,
    iz: 4,
    heights: encodeTerrainField(createTerrainField()).heights,
  }),
]) {
  saved.nodes[node.id] = node
  ;(saved.nodes.site_wp as SiteNode).children.push(node.id)
}

const corpus = normalizeScene(saved, { strict: true }).scene as typeof saved

/** A record of `nodes`, each parent's `children` filled from the children's `parentId`. */
function sceneOf(...nodes: AnyNode[]): Nodes {
  const record: Nodes = {}
  for (const node of nodes) record[node.id] = structuredClone(node)
  for (const node of Object.values(record)) {
    const parent = node.parentId ? (record[node.parentId] as { children?: string[] }) : undefined
    if (parent && Array.isArray(parent.children) && !parent.children.includes(node.id)) {
      parent.children.push(node.id)
    }
  }
  return record
}

function snapshotOf(nodes: Nodes): SceneSnapshot {
  return {
    nodes,
    rootNodeIds: Object.values(nodes)
      .filter((node) => !node.parentId)
      .map((node) => node.id),
    collections: {},
    materials: {},
    installedPlugins: [],
  } as unknown as SceneSnapshot
}

function detached(nodes: Nodes): DetachedScene {
  return openDetachedScene(snapshotOf(nodes), {
    base: { kind: 'authority', seq: 1 },
    context: {
      activeLevelId: null,
      selection: [],
      units: 'metric',
      catalogVersion: 'world-pose',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds('world-pose'),
  } as Parameters<typeof openDetachedScene>[1])
}

function expectVec(actual: readonly number[] | undefined, expected: Vec3, label: string) {
  expect(actual, label).toHaveLength(3)
  for (let i = 0; i < 3; i++) {
    expect(Math.abs(actual![i]! - expected[i]!), `${label}[${i}]`).toBeLessThanOrEqual(TOLERANCE)
  }
}

function expectPose(pose: Frame | null, position: Vec3, axes: [Vec3, Vec3, Vec3]) {
  expect(pose).not.toBeNull()
  expectVec(pose!.position, position, 'position')
  expectVec(pose!.axes[0], axes[0], 'x axis')
  expectVec(pose!.axes[1], axes[1], 'y axis')
  expectVec(pose!.axes[2], axes[2], 'z axis')
}

const dot = (a: readonly number[], b: readonly number[]) =>
  a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!
const cross = (a: readonly number[], b: readonly number[]): Vec3 => [
  a[1]! * b[2]! - a[2]! * b[1]!,
  a[2]! * b[0]! - a[0]! * b[2]!,
  a[0]! * b[1]! - a[1]! * b[0]!,
]

/** The frame axes (matrix columns) of Rx(a) · Ry(b) · Rz(c), written out by hand. */
function xyzEulerAxes([a, b, c]: Vec3): [Vec3, Vec3, Vec3] {
  const [ca, sa, cb, sb, cc, sc] = [
    Math.cos(a),
    Math.sin(a),
    Math.cos(b),
    Math.sin(b),
    Math.cos(c),
    Math.sin(c),
  ]
  const m = [
    [cb * cc, -cb * sc, sb],
    [sa * sb * cc + ca * sc, -sa * sb * sc + ca * cc, -sa * cb],
    [-ca * sb * cc + sa * sc, ca * sb * sc + sa * cc, ca * cb],
  ]
  return [0, 1, 2].map((j) => [m[0]![j]!, m[1]![j]!, m[2]![j]!]) as [Vec3, Vec3, Vec3]
}

const IDENTITY_AXES: [Vec3, Vec3, Vec3] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
/** A yaw of θ about +Y: +X turns toward −Z. */
const yawAxes = (theta: number): [Vec3, Vec3, Vec3] => [
  [Math.cos(theta), 0, -Math.sin(theta)],
  [0, 1, 0],
  [Math.sin(theta), 0, Math.cos(theta)],
]

/** Site → building → two 3 m levels, no slabs, no terrain. */
function storeys(building: { position?: Vec3; rotation?: Vec3 } = {}) {
  const site = SiteNode.parse({ id: 'site_t', parentId: null })
  const host = BuildingNode.parse({ id: 'building_t', parentId: site.id, ...building })
  const ground = LevelNode.parse({ id: 'level_t0', parentId: host.id, level: 0, height: 3 })
  const upper = LevelNode.parse({ id: 'level_t1', parentId: host.id, level: 1, height: 3 })
  return [site, host, ground, upper] as const
}

let restoreRegistry: () => void
beforeAll(async () => {
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  await loadPlugin(renderPlugin)
})
afterAll(() => restoreRegistry())

describe('worldPose coverage', () => {
  test('every built-in definition contributes a frame, in its render (headless-loadable) facet', () => {
    const without = renderPlugin
      .nodes!.filter((definition) => typeof definition.frame !== 'function')
      .map((definition) => definition.kind)
    expect(without).toEqual([])
  })

  test('the fixture corpus holds every registered built-in kind', () => {
    const covered = new Set(Object.values(corpus.nodes).map((node) => node.type))
    const uncovered = renderPlugin
      .nodes!.map((definition) => definition.kind)
      .filter((kind) => !covered.has(kind))
    expect(uncovered).toEqual([])
    for (const kind of Object.keys(NO_POSE)) {
      expect(nodeRegistry.has(kind), `${kind} is a registered kind`).toBe(true)
    }
  })

  test('every corpus node has a finite, orthonormal, right-handed pose unless its kind has none', () => {
    expect(Object.keys(corpus.nodes).sort()).toEqual(
      [
        ...Object.keys(saved.nodes),
        'element-type_box-vent',
        'element-type_ridge-vent',
        'element-type_turbine-vent',
        'element-type_eyebrow-vent',
      ].sort(),
    )
    const failures: string[] = []
    for (const node of Object.values(corpus.nodes)) {
      const pose = worldPose(node.id, corpus.nodes)
      if (NO_POSE[node.type]) {
        if (pose !== null) failures.push(`${node.id}: ${node.type} has no pose, got one`)
        continue
      }
      if (!pose) {
        failures.push(`${node.id}: no pose`)
        continue
      }
      const [x, y, z] = pose.axes
      const ok =
        pose.position.every(Number.isFinite) &&
        [x, y, z].every((axis) => Math.abs(dot(axis, axis) - 1) <= TOLERANCE) &&
        Math.abs(dot(x, y)) <= TOLERANCE &&
        Math.abs(dot(y, z)) <= TOLERANCE &&
        Math.abs(dot(z, x)) <= TOLERANCE &&
        Math.abs(dot(cross(x, y), z) - 1) <= TOLERANCE
      if (!ok) failures.push(`${node.id}: ${JSON.stringify(pose)}`)
    }
    expect(failures).toEqual([])
  })

  test('the site is the root frame; a missing node has no pose', () => {
    expectPose(worldPose('site_wp', corpus.nodes), [0, 0, 0], IDENTITY_AXES)
    expect(worldPose('wall_missing', corpus.nodes)).toBeNull()
  })
})

describe('worldPose conventions', () => {
  const [site, building, ground, upper] = storeys()

  test('a wall frame starts at its start and runs along it: +X and +Z walls', () => {
    const alongX = WallNode.parse({
      id: 'wall_tx',
      parentId: ground.id,
      start: [1, 0],
      end: [5, 0],
    })
    const alongZ = WallNode.parse({
      id: 'wall_tz',
      parentId: ground.id,
      start: [0, 0],
      end: [0, 4],
    })
    const nodes = sceneOf(site, building, ground, upper, alongX, alongZ)
    expectPose(worldPose(alongX.id, nodes), [1, 0, 0], IDENTITY_AXES)
    // Its local +X follows the wall (+Z here), +Y stays up, so its +Z is world −X.
    expectPose(
      worldPose(alongZ.id, nodes),
      [0, 0, 0],
      [
        [0, 0, 1],
        [0, 1, 0],
        [-1, 0, 0],
      ],
    )
  })

  test('wall-hosted openings and items are placed in their wall frame', () => {
    const wall = WallNode.parse({ id: 'wall_tz', parentId: ground.id, start: [0, 0], end: [0, 4] })
    const window = WindowNode.parse({
      id: 'window_t',
      parentId: wall.id,
      wallId: wall.id,
      position: [2, 1.2, 0],
    })
    const frame = ItemNode.parse({
      id: 'item_twall',
      parentId: wall.id,
      wallId: wall.id,
      position: [1, 1.5, 0],
      asset: { ...ASSET, attachTo: 'wall' },
    })
    const nodes = sceneOf(site, building, ground, upper, wall, window, frame)
    const wallAxes: [Vec3, Vec3, Vec3] = [
      [0, 0, 1],
      [0, 1, 0],
      [-1, 0, 0],
    ]
    expectPose(worldPose(window.id, nodes), [0, 1.2, 2], wallAxes)
    expectPose(worldPose(frame.id, nodes), [0, 1.5, 1], wallAxes)
  })

  test('a positive yaw turns +X toward −Z, for a tuple rotation and a single-number one', () => {
    const item = ItemNode.parse({
      id: 'item_tyaw',
      parentId: ground.id,
      position: [3, 0, 4],
      rotation: [0, Math.PI / 2, 0],
      asset: ASSET,
    })
    const column = ColumnNode.parse({
      id: 'column_tyaw',
      parentId: ground.id,
      position: [6, 0, 6],
      rotation: Math.PI / 2,
    })
    const nodes = sceneOf(site, building, ground, upper, item, column)
    expectPose(worldPose(item.id, nodes), [3, 0, 4], yawAxes(Math.PI / 2))
    expectPose(worldPose(column.id, nodes), [6, 0, 6], yawAxes(Math.PI / 2))
  })

  test('a 3-tuple rotation is an XYZ Euler: Rx · Ry · Rz', () => {
    const rotation: Vec3 = [0.3, 0.5, 0.7]
    const item = ItemNode.parse({
      id: 'item_teuler',
      parentId: ground.id,
      position: [5, 0.5, 4],
      rotation,
      asset: ASSET,
    })
    const nodes = sceneOf(site, building, ground, upper, item)
    expectPose(worldPose(item.id, nodes), [5, 0.5, 4], xyzEulerAxes(rotation))
  })

  test('an upper level stacks on the one below, inside a moved and turned building', () => {
    const [s, b, g, u] = storeys({ position: [10, 0, 20], rotation: [0, Math.PI / 2, 0] })
    const wall = WallNode.parse({ id: 'wall_tup', parentId: u.id, start: [1, 0], end: [5, 0] })
    const nodes = sceneOf(s, b, g, u, wall)
    const turned = yawAxes(Math.PI / 2)
    expectPose(worldPose(b.id, nodes), [10, 0, 20], turned)
    expectPose(worldPose(g.id, nodes), [10, 0, 20], turned)
    expectPose(worldPose(u.id, nodes), [10, 3, 20], turned)
    // Level-local [1, 0, 0] on the 3 m storey, turned a quarter: +X becomes −Z.
    expectPose(worldPose(wall.id, nodes), [10, 3, 19], turned)
  })

  test('an item on a block face is placed in the face frame', () => {
    // Default box topology: x and z in [−1, 1], y in [0, 2.4]; f-right faces +X.
    const block = BlockNode.parse({ id: 'block_t', parentId: ground.id, position: [2, 0, 2] })
    const item = ItemNode.parse({
      id: 'item_tface',
      parentId: block.id,
      blockFaceId: 'f-right',
      position: [0.2, 0.3, 0],
      asset: ASSET,
    })
    const nodes = sceneOf(site, building, ground, upper, block, item)
    // Face frame: origin at the face centroid [1, 1.2, 0], x along −Z, y up, z its +X normal.
    expectPose(
      worldPose(item.id, nodes),
      [3, 1.5, 1.8],
      [
        [0, 0, -1],
        [0, 1, 0],
        [1, 0, 0],
      ],
    )
  })

  test('a cabinet module is placed in its cabinet run', () => {
    const cabinet = CabinetNode.parse({
      id: 'cabinet_t',
      parentId: ground.id,
      position: [1, 0, 1],
      rotation: Math.PI,
    })
    const module = CabinetModuleNode.parse({
      id: 'cabinet-module_t',
      parentId: cabinet.id,
      position: [0.5, 0.1, 0],
    })
    const nodes = sceneOf(site, building, ground, upper, cabinet, module)
    expectPose(worldPose(module.id, nodes), [0.5, 0.1, 1], yawAxes(Math.PI))
  })

  test('a hierarchy linked only through children arrays resolves', () => {
    const wall = WallNode.parse({
      id: 'wall_tlinked',
      parentId: null,
      start: [10, 0],
      end: [16, 0],
    })
    const lower = LevelNode.parse({ id: 'level_tl0', parentId: null, level: 0, height: 3 })
    const higher = LevelNode.parse({
      id: 'level_tl1',
      parentId: null,
      level: 1,
      height: 3,
      children: [wall.id],
    })
    const host = BuildingNode.parse({
      id: 'building_tl',
      parentId: null,
      position: [100, 0, 0],
      children: [lower.id, higher.id],
    })
    const nodes = sceneOf(host, lower, higher, wall)
    expectPose(worldPose(wall.id, nodes), [110, 3, 0], IDENTITY_AXES)
  })
})

describe('worldPose for plugin kinds', () => {
  const [site, building, ground, upper] = storeys({
    position: [4, 0, -2],
    rotation: [0, Math.PI / 2, 0],
  })
  const turned = yawAxes(Math.PI / 2)
  const plugin = (id: string, kind: string, fields: Record<string, unknown>) =>
    ({
      id,
      type: kind,
      object: 'node',
      parentId: ground.id,
      visible: true,
      metadata: {},
      ...fields,
    }) as unknown as AnyNode

  test('without a frame contribution, the stored position and rotation place it on its parent', () => {
    const restore = nodeRegistry._snapshot()
    try {
      registerNode({
        kind: 'acme-plinth',
        schemaVersion: 1,
        schema: BaseNode,
        category: 'furnish',
        capabilities: {},
      } as never)
      const yawed = plugin('acme_yawed', 'acme-plinth', { position: [2, 0, 3], rotation: 0.5 })
      const tilted = plugin('acme_tilted', 'acme-plinth', {
        position: [1, 1, 1],
        rotation: [0.1, 0.2, 0.3],
      })
      const unregistered = plugin('acme_loose', 'acme-unregistered', { position: [0, 2, 0] })
      const nodes = sceneOf(site, building, ground, upper, yawed, tilted, unregistered)
      // Level-local [2, 0, 3] in a building turned a quarter at [4, 0, −2]: (x, z) → (z, −x).
      expectPose(worldPose(yawed.id, nodes), [7, 0, -4], yawAxes(Math.PI / 2 + 0.5))
      const local = xyzEulerAxes([0.1, 0.2, 0.3])
      const turn = ([x, y, z]: Vec3): Vec3 => [z, y, -x]
      expectPose(
        worldPose(tilted.id, nodes),
        [5, 1, -3],
        [turn(local[0]), turn(local[1]), turn(local[2])],
      )
      expectPose(worldPose(unregistered.id, nodes), [4, 2, -2], turned)
    } finally {
      restore()
    }
  })

  test("a frame contribution is the node's frame in its parent's frame; null means no pose", () => {
    const restore = nodeRegistry._snapshot()
    try {
      const definition = (kind: string, frame: () => Frame | null) =>
        ({
          kind,
          schemaVersion: 1,
          schema: BaseNode,
          category: 'furnish',
          capabilities: {},
          frame,
        }) as never
      registerNode(
        definition('acme-mount', () => ({ position: [1, 2, 3], axes: IDENTITY_FRAME.axes })),
      )
      registerNode(definition('acme-note', () => null))
      const mount = plugin('acme_mount', 'acme-mount', { position: [9, 9, 9] })
      const note = plugin('acme_note', 'acme-note', { position: [9, 9, 9] })
      const nodes = sceneOf(site, building, ground, upper, mount, note)
      expectPose(worldPose(mount.id, nodes), [7, 2, -3], turned)
      expect(worldPose(note.id, nodes)).toBeNull()
    } finally {
      restore()
    }
  })
})

describe('worldPose reads only the scene it is given', () => {
  const [site, building, ground, upper] = storeys()
  /** The same ids in every variant: a wall from `start` to `end`, a window 1 m along it. */
  const variant = (start: [number, number], end: [number, number]) =>
    sceneOf(
      site,
      building,
      ground,
      upper,
      WallNode.parse({ id: 'wall_trt', parentId: ground.id, start, end }),
      WindowNode.parse({
        id: 'window_trt',
        parentId: 'wall_trt',
        wallId: 'wall_trt',
        position: [1, 1, 0],
      }),
    )

  let saved: SceneSnapshot
  const scenes: DetachedScene[] = []
  beforeAll(() => {
    saved = getSceneDocument()
  })
  afterAll(() => {
    for (const scene of scenes) if (!scene.disposed) scene.dispose()
    loadCanonicalSnapshot(useScene, saved)
    clearSceneHistory()
  })

  test('two detached scenes and the editor store give their own answers', () => {
    const a = detached(variant([0, 0], [4, 0]))
    const b = detached(variant([10, 0], [10, 4]))
    scenes.push(a, b)
    loadCanonicalSnapshot(useScene, snapshotOf(variant([-5, 0], [-5, -4])))

    expectVec(worldPose('window_trt', a.reader().nodes)?.position, [1, 1, 0], 'scene a')
    expectVec(worldPose('window_trt', b.reader().nodes)?.position, [10, 1, 1], 'scene b')
    expectVec(worldPose('window_trt', useScene.getState().nodes)?.position, [-5, 1, -1], 'editor')

    // The editor store emptied: the detached scenes still answer from their own nodes.
    loadCanonicalSnapshot(useScene, snapshotOf({}))
    expectVec(
      worldPose('window_trt', b.reader().nodes)?.position,
      [10, 1, 1],
      'scene b, store empty',
    )
    expect(worldPose('window_trt', useScene.getState().nodes)).toBeNull()
  })

  test('a plain record that no store holds resolves the same as a detached scene of it', () => {
    const nodes = variant([10, 0], [10, 4])
    const scene = detached(nodes)
    scenes.push(scene)
    loadCanonicalSnapshot(useScene, snapshotOf({}))
    expect(worldPose('window_trt', nodes)).toEqual(worldPose('window_trt', scene.reader().nodes))
  })
})

test('an element pose composes its host placement and surface chart, and a type has no pose', () => {
  const face = { origin: [0, 0, 1], uAxis: [1, 0, 0], normal: [0, 0, 1] }
  const polygon = [-4, 4, 4, -4].map((u, i) => [u, i < 2 ? -4 : 4])
  const opening = {
    surfaceId: 'front',
    frame: face,
    polygon,
    thickness: 0.2,
    cutMode: 'analytic-2d',
  }
  const host = ElementNode.parse({
    id: 'element_pose_host',
    containedIn: null,
    position: [10, 0, 0],
    rotation: [0, Math.PI / 2, 0],
    bimClass: 'wall',
    placements: {
      generator: { kind: 'explicit' },
      rows: [{ placementId: 'row', slotKey: 'i:0', pose: [3, 0, 0, 0, 0, 0] }],
    },
    contracts: { hostsOpening: [opening] },
  })
  const hostedBy = { hostId: host.id, hostPlacementId: 'row', surfaceId: 'front', cutMode: 'none' }
  const child = ElementNode.parse({
    id: 'element_pose_child',
    parentId: host.id,
    containedIn: null,
    bimClass: 'window',
    hostedBy,
    position: [1, 2, 0.5],
  })
  const shape = { kind: 'recipe', recipeId: 'pascal:box', version: 1 }
  const type = ElementTypeNode.parse({ bimClass: 'wall', shapeSource: shape })
  const nodes = sceneOf(host, child, type)
  const runtime = detached(nodes)
  try {
    for (const scene of [nodes, runtime.reader().nodes])
      expectPose(worldPose(child.id, scene), [11.5, 2, -4], yawAxes(Math.PI / 2))
    expect(worldPose(type.id, nodes)).toBeNull()
  } finally {
    runtime.dispose()
  }
})

// The last bit of the trigonometry behind these differs between platforms: compare to the nanometre,
// and leave out the hashes the geometry holds of its own unrounded numbers.
const rounded = (key: string, value: unknown) => {
  if (key === 'bufferHash' || key === 'geometryHash') return undefined
  return typeof value === 'number' ? Math.round(value * 1e9) / 1e9 : value
}

test('vent geometry matches the four pre-activation meshes, materials and transforms', async () => {
  const { createBuiltinGeometryBuilder } = await import('../geometry')
  const geometry = createBuiltinGeometryBuilder(corpus.nodes)
  for (const [id, expected] of Object.entries({
    bvent_wp: '4620171538253118457',
    'eyebrow-vent_wp': '16363025596379554048',
    rvent_wp: '13993669336754744786',
    tvent_wp: '3542690680094792577',
  })) {
    const node = corpus.nodes[id]!
    expect(node).toMatchObject({
      type: 'roof-vent',
      shapeSource: { kind: 'native', recipeId: saved.nodes[id]!.type },
    })
    expect(Bun.hash(JSON.stringify(geometry(node), rounded)).toString(), id).toBe(expected)
  }
})
