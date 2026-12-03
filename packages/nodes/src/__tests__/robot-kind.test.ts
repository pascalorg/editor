import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AnyNode,
  AnyNode as AnyNodeSchema,
  getFloorPlacedFootprints,
  loadPlugin,
  nodeRegistry,
  worldPose,
} from '@pascal-app/core'
import type { Frame } from '@pascal-app/core/procedural-items'
import {
  captureRegistryVersions,
  createSceneEnvironment,
  createSceneStore,
  effectIds,
  openDetachedScene,
  type SceneSnapshot,
  sceneDocumentOf,
} from '@pascal-app/core/runtime'
import type { RobotNode } from '@pascal-app/core/schema'
import * as coreSchema from '@pascal-app/core/schema'
import { BuildingNode, LevelNode, SiteNode, SlabNode } from '@pascal-app/core/schema'
import { builtinPlugin } from '@pascal-app/nodes'
import { renderPlugin } from '@pascal-app/nodes/render'
import { FloorplanPreview } from '@pascal-app/viewer/ui'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/**
 * W4: a robot is a node kind (DECISIONS E-021) — placed, drawn in the plan, saved and reloaded like
 * any node, through the registry. Its frame is its stored placement (level-local position, a yaw
 * about +Y), lifted onto the floor under it like the other floor-placed kinds (frames.md); its
 * stored Y is its height above that floor, so a drone parks where it is put. Its floor footprint
 * is its description's extent, not a fixed box.
 */

type Vec3 = [number, number, number]
type Nodes = Record<string, AnyNode>

const TOLERANCE = 1e-9

/** A robot node through the node union, as the store and every agent create one. */
const robot = (fields: Record<string, unknown> = {}) =>
  AnyNodeSchema.parse({ type: 'robot', ...fields }) as unknown as RobotNode

/** A record of `nodes`, each parent's `children` filled from the children's `parentId`. */
function sceneOf(...nodes: unknown[]): Nodes {
  const record: Nodes = {}
  for (const node of nodes as AnyNode[]) record[node.id] = structuredClone(node)
  for (const node of Object.values(record)) {
    const parent = node.parentId ? (record[node.parentId] as { children?: string[] }) : undefined
    if (parent && Array.isArray(parent.children) && !parent.children.includes(node.id)) {
      parent.children.push(node.id)
    }
  }
  return record
}

/** Site → building → two 3 m levels, no slabs, no terrain. */
function storeys(building: { position?: Vec3; rotation?: Vec3 } = {}) {
  const site = SiteNode.parse({ id: 'site_r', parentId: null })
  const host = BuildingNode.parse({ id: 'building_r', parentId: site.id, ...building })
  const ground = LevelNode.parse({ id: 'level_r0', parentId: host.id, level: 0, height: 3 })
  const upper = LevelNode.parse({ id: 'level_r1', parentId: host.id, level: 1, height: 3 })
  return [site, host, ground, upper] as const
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

/** A yaw of θ about +Y: +X turns toward −Z (frames.md). */
const yawAxes = (theta: number): [Vec3, Vec3, Vec3] => [
  [Math.cos(theta), 0, -Math.sin(theta)],
  [0, 1, 0],
  [Math.sin(theta), 0, Math.cos(theta)],
]

const definitionIn = (plugin: typeof renderPlugin) =>
  plugin.nodes!.find((definition) => definition.kind === 'robot')

let restoreRegistry: () => void
beforeAll(async () => {
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  await loadPlugin(builtinPlugin)
})
afterAll(() => restoreRegistry())

describe('the robot kind in the registry', () => {
  test('the render entry registers it with what a placed, turned, drawn kind needs', () => {
    const definition = definitionIn(renderPlugin)
    expect(definition, 'robot is a definition of @pascal-app/nodes/render').toBeDefined()
    expect(definition!.schema).toBe((coreSchema as Record<string, unknown>).RobotNode as never)
    expect(typeof definition!.frame).toBe('function')
    expect(typeof definition!.floorplan).toBe('function')
    // It draws through a renderer of its own, loaded lazily (its meshes arrive asynchronously).
    expect(definition!.renderer).toBeDefined()
    const { capabilities } = definition!
    expect(capabilities.movable?.axes).toEqual(expect.arrayContaining(['x', 'z']))
    expect(capabilities.rotatable?.axes).toEqual(['y'])
    expect(capabilities.floorPlaced).toBeDefined()
    expect(capabilities.selectable).toBeDefined()
    expect(capabilities.deletable).not.toBe(false)
    // Its defaults are the schema's: the sample embodiment, at rest.
    const defaults = robot(definition!.defaults() as Record<string, unknown>)
    const parsed = robot()
    expect({ ...defaults, id: parsed.id }).toEqual(parsed)
    expect(definition!.presentation?.label).toBeTruthy()
    expect(definition!.presentation?.hidden).not.toBe(true)
    expect(definition!.mcp?.description).toBeTruthy()
  })

  test('the full entry adds placement and posing by hand: a tool, its hints and an inspector', () => {
    const definition = definitionIn(builtinPlugin)
    expect(definition, 'robot is a definition of @pascal-app/nodes').toBeDefined()
    expect(typeof definition!.tool).toBe('function')
    expect(definition!.toolHints?.length).toBeGreaterThan(0)
    expect(definition!.parametrics).toBeDefined()
    expect(nodeRegistry.get('robot')?.kind).toBe('robot')
  })
})

describe('where a robot stands', () => {
  test('on an upper level of a moved and turned building: the composed pose, by hand', () => {
    const [site, building, ground, upper] = storeys({
      position: [10, 0, 20],
      rotation: [0, Math.PI / 2, 0],
    })
    const arm = robot({ id: 'robot_up', parentId: upper.id, position: [2, 0, 1], rotation: 0.5 })
    const nodes = sceneOf(site, building, ground, upper, arm)
    // Level-local [2, 0, 1] in a building turned a quarter at [10, 0, 20]: (x, z) → (z, −x),
    // on the 3 m storey; its yaw adds to the building's.
    expectPose(worldPose(arm.id, nodes), [11, 3, 18], yawAxes(Math.PI / 2 + 0.5))
  })

  test('a positive yaw turns its forward (+X) toward −Z, as frames.md states', () => {
    const [site, building, ground, upper] = storeys()
    const arm = robot({
      id: 'robot_yaw',
      parentId: ground.id,
      position: [1, 0, 2],
      rotation: Math.PI / 2,
    })
    const nodes = sceneOf(site, building, ground, upper, arm)
    expectPose(
      worldPose(arm.id, nodes),
      [1, 0, 2],
      [
        [0, 0, -1],
        [0, 1, 0],
        [1, 0, 0],
      ],
    )
  })

  test('over a raised slab it stands on the slab, like the other floor-placed kinds', () => {
    const [site, building, ground, upper] = storeys()
    const deck = SlabNode.parse({
      id: 'slab_rdeck',
      parentId: ground.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      elevation: 0.3,
    })
    const arm = robot({ id: 'robot_deck', parentId: ground.id, position: [2, 0, 2] })
    const nodes = sceneOf(site, building, ground, upper, deck, arm)
    expectPose(worldPose(arm.id, nodes), [2, 0.3, 2], yawAxes(0))
  })

  test('a robot parked at a height keeps it above the floor under it: nothing snaps it down', () => {
    const [site, building, ground, upper] = storeys()
    const deck = SlabNode.parse({
      id: 'slab_rpad',
      parentId: ground.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      elevation: 0.3,
    })
    const drone = robot({
      id: 'robot_drone',
      parentId: ground.id,
      position: [6, 2.5, 6],
      embodiment: 'acme:quadcopter',
      description: { source: 'acme', id: 'quadcopter' },
    })
    const overPad = robot({ id: 'robot_dronepad', parentId: ground.id, position: [2, 2.5, 2] })
    const nodes = sceneOf(site, building, ground, upper, deck, drone, overPad)
    expectPose(worldPose(drone.id, nodes), [6, 2.5, 6], yawAxes(0))
    expectPose(worldPose(overPad.id, nodes), [2, 2.8, 2], yawAxes(0))
  })
})

describe('what a robot occupies on the floor', () => {
  test("the shipped sample's floor footprint is its extent at rest, turned with it", () => {
    const definition = definitionIn(builtinPlugin)
    expect(definition?.capabilities.floorPlaced, 'robot is floor-placed').toBeDefined()
    const [site, building, ground, upper] = storeys()
    const arm = robot({ id: 'robot_foot', parentId: ground.id, position: [3, 0, 2], rotation: 0.4 })
    const nodes = sceneOf(site, building, ground, upper, arm)
    const footprints = getFloorPlacedFootprints(
      definition!.capabilities.floorPlaced!,
      nodes[arm.id]!,
      { nodes: nodes as never },
    )
    expect(footprints).toHaveLength(1)
    const [footprint] = footprints
    // Base 0.4 × 0.4 m; the tool sphere tops it at 1.385 m (see robot-kinematics.test.ts).
    expectVec(footprint!.dimensions, [0.4, 1.385, 0.4], 'dimensions')
    expectVec(footprint!.rotation, [0, 0.4, 0], 'rotation')
    if (footprint!.position) {
      expect(Math.abs(footprint!.position[0] - 3)).toBeLessThanOrEqual(TOLERANCE)
      expect(Math.abs(footprint!.position[2] - 2)).toBeLessThanOrEqual(TOLERANCE)
    }
  })
})

describe('the read-only plan', () => {
  /** The markup the render entry's plan draws for the robot, or null when it draws none. */
  function planOf(fields: Record<string, unknown>): string | null {
    const arm = robot({ id: 'robot_plan', parentId: 'level_plan', ...fields })
    const level = LevelNode.parse({ id: 'level_plan', children: [arm.id] })
    const markup = renderToStaticMarkup(
      createElement(FloorplanPreview, {
        levelId: level.id,
        scene: { nodes: { [level.id]: level, [arm.id]: arm } },
        showCompass: false,
        showLevelSelector: false,
      }),
    )
    const start = markup.indexOf('data-floorplan-node-id="robot_plan"')
    if (start < 0) return null
    const next = markup.indexOf('data-floorplan-node-id=', start + 1)
    return markup.slice(start, next > 0 ? next : markup.indexOf('</svg>', start))
  }

  test('draws a robot where it stands, and turns its symbol with it', async () => {
    const restore = nodeRegistry._snapshot()
    nodeRegistry._reset()
    try {
      await loadPlugin(renderPlugin)
      const facing = planOf({ position: [1, 0, 1], rotation: 0 })
      expect(facing, 'the plan draws the robot').not.toBeNull()
      expect(facing!).toMatch(/<(path|polygon|polyline|circle|rect|line)\b/)
      expect(planOf({ position: [1, 0, 1], rotation: Math.PI / 2 })).not.toBe(facing)
      expect(planOf({ position: [3, 0, -2], rotation: 0 })).not.toBe(facing)
    } finally {
      restore()
    }
  })
})

describe('save and reload', () => {
  const [site, building, ground, upper] = storeys({ position: [4, 0, -2] })
  const robots = () => ({
    posed: robot({
      id: 'robot_posed',
      name: 'Arm by the door',
      parentId: ground.id,
      position: [2, 0, 1.5],
      rotation: -0.75,
      jointValues: { base_yaw: 0.4, mast_lift: 0.12, shoulder: -0.9, elbow: 1.3, wrist_roll: 6.5 },
    }),
    // A catalog robot a host handed in, parked off the floor.
    described: robot({
      id: 'robot_described',
      parentId: upper.id,
      position: [-1, 1.8, 3],
      rotation: 2,
      embodiment: 'acme:rover',
      description: {
        source: 'acme',
        id: 'rover-2',
        url: 'https://cdn.example.com/robots/rover/urdf/rover.urdf',
        packages: { rover_description: 'https://cdn.example.com/robots/rover' },
      },
      jointValues: { steer_left: -0.2, wheel_left: 12.5 },
    }),
  })

  /** The editor's load: `setScene` (every load migration) on a store of its own. */
  async function load(snapshot: { nodes: Nodes; rootNodeIds: string[] } & Partial<SceneSnapshot>) {
    const store = createSceneStore(createSceneEnvironment('robot save and reload'))
    store
      .getState()
      .setScene(structuredClone(snapshot.nodes) as never, snapshot.rootNodeIds as never, {
        materials: snapshot.materials,
        collections: snapshot.collections,
      })
    for (let i = 0; i < 6; i++) await Promise.resolve()
    return sceneDocumentOf(store)
  }

  test('a scene with robots saves and loads back identical, each robot as authored', async () => {
    const { posed, described } = robots()
    const nodes = sceneOf(site, building, ground, upper, posed, described)
    const first = await load({ nodes, rootNodeIds: [site.id] })
    const saved = JSON.parse(JSON.stringify(first)) as SceneSnapshot
    expect(saved.nodes[posed.id as never]).toEqual(posed as never)
    expect(saved.nodes[described.id as never]).toEqual(described as never)

    const reloaded = await load(saved as never)
    expect(JSON.parse(JSON.stringify(reloaded))).toEqual(saved)

    const scene = openDetachedScene(saved, {
      base: { kind: 'authority', seq: 1 },
      context: {
        activeLevelId: null,
        selection: [],
        units: 'metric',
        catalogVersion: 'robot',
        registryVersions: captureRegistryVersions(),
      },
      ids: effectIds('robot'),
    } as Parameters<typeof openDetachedScene>[1])
    try {
      expect(scene.reader().nodes[posed.id]).toEqual(posed as never)
      expect(scene.reader().nodes[described.id]).toEqual(described as never)
    } finally {
      scene.dispose()
    }
  })

  test('a scene saved before robots existed loads the same with a robot added to it', async () => {
    const corpus = JSON.parse(
      readFileSync(join(import.meta.dir, '__fixtures__/world-pose-corpus.json'), 'utf8'),
    ) as { rootNodeIds: string[]; nodes: Nodes }
    // The corpus without its robots is a scene of kinds that predate W4.
    const before: Nodes = {}
    for (const [id, node] of Object.entries(corpus.nodes)) {
      if (node.type === 'robot') continue
      const copy = structuredClone(node) as AnyNode & { children?: string[] }
      if (Array.isArray(copy.children))
        copy.children = copy.children.filter((child) => corpus.nodes[child]?.type !== 'robot')
      before[id] = copy
    }
    const level = before.level_wp1 as AnyNode & { children: string[] }
    const added = robot({ id: 'robot_added', parentId: level.id, position: [1, 0, 1] })
    const withRobot: Nodes = {
      ...structuredClone(before),
      [level.id]: { ...structuredClone(level), children: [...level.children, added.id] } as AnyNode,
      [added.id]: added as unknown as AnyNode,
    }

    const old = await load({ nodes: before, rootNodeIds: corpus.rootNodeIds })
    const current = await load({ nodes: withRobot, rootNodeIds: corpus.rootNodeIds })
    expect(current.nodes[added.id as never]).toEqual(added as never)
    const changed = Object.keys(old.nodes).filter((id) => {
      const a = old.nodes[id as never] as AnyNode & { children?: string[] }
      const b = current.nodes[id as never] as AnyNode & { children?: string[] }
      if (id === level.id)
        return (
          JSON.stringify({ ...a, children: [...(a.children ?? []), added.id] }) !==
          JSON.stringify(b)
        )
      return JSON.stringify(a) !== JSON.stringify(b)
    })
    expect(changed).toEqual([])
    expect(Object.keys(current.nodes).sort()).toEqual([...Object.keys(old.nodes), added.id].sort())
  })
})
