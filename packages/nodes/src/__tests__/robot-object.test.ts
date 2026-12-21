import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AnyNode,
  AnyNode as AnyNodeSchema,
  loadPlugin,
  nodeRegistry,
  worldPose,
} from '@pascal-app/core'
import { composeFrames, type Frame } from '@pascal-app/core/procedural-items'
import type { RobotNode } from '@pascal-app/core/schema'
import { BuildingNode, LevelNode, SiteNode } from '@pascal-app/core/schema'
import * as nodes from '@pascal-app/nodes'
import { renderPlugin } from '@pascal-app/nodes/render'
import { buildRobotObject } from '@pascal-app/nodes/robot-object'
import {
  Box3,
  BoxGeometry,
  type Color,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  SRGBColorSpace,
  Vector3,
} from 'three'

/**
 * One URDF path. What a person sees is built by the same code the headless paths use: the robot's
 * three.js tree comes from `parseUrdf` and `robotLinkFrames`, with no URDF loader and no canvas.
 * `buildRobotObject(description, jointValues, { location, loadMesh })` returns `root` (in the robot
 * node's frame), one object per URDF link (`links`), the mesh references it could not resolve
 * (`unresolved`), the loads that failed (`failed`, once `ready` has settled) and `pose(values)`,
 * which re-places the links. Primitive visuals (box, cylinder, sphere) take the URDF's sizes, visual
 * origins and colours; each mesh visual is asked of `loadMesh(url, format)` with the URL
 * `resolveRobotMeshUrl` gives, and what it returns gets the visual's `scale` and origin.
 */

type Vec3 = [number, number, number]
type Frames = Record<string, Frame>

const TOLERANCE = 1e-9
const fixture = (name: string) => readFileSync(join(import.meta.dir, '__fixtures__', name), 'utf8')
const SAMPLE = fixture('robot-sample-arm.urdf')
const ROVER = fixture('robot-mesh-rover.urdf')
const HALF_PI = Math.PI / 2
const ROVER_LOCATION = {
  url: 'https://cdn.example.com/robots/rover/urdf/rover.urdf',
  packages: { rover_description: 'https://cdn.example.com/robots/rover' },
}
const MESH = {
  chassis: 'https://cdn.example.com/robots/rover/urdf/meshes/chassis.stl',
  wheel: 'https://cdn.example.com/robots/rover/meshes/wheel.dae',
  mast: 'https://cdn.example.com/robots/rover/meshes/mast.obj',
  lidar: 'https://assets.example.org/sensors/lidar.obj',
}

/** A stand-in mesh loader: a fresh 0.1 × 0.2 × 0.3 m box per request, recorded. */
function fakeLoader(fail: (url: string) => boolean = () => false) {
  const requests: Array<{ url: string; format: string; object: Object3D }> = []
  const loadMesh = async (url: string, format: string): Promise<Object3D> => {
    const object = new Mesh(new BoxGeometry(0.1, 0.2, 0.3), new MeshBasicMaterial())
    requests.push({ url, format, object })
    if (fail(url)) throw new Error(`no ${url}`)
    return object
  }
  return { requests, loadMesh }
}

/** The meshes in `root` drawn from the requests `which` picks: read, or copied sharing geometry. */
function drawnFrom(
  root: Object3D,
  requests: ReturnType<typeof fakeLoader>['requests'],
  which: (request: ReturnType<typeof fakeLoader>['requests'][number]) => boolean,
): Mesh[] {
  const geometries = new Set(requests.filter(which).map(({ object }) => (object as Mesh).geometry))
  const drawn: Mesh[] = []
  root.traverse((object) => {
    if ((object as Mesh).isMesh && geometries.has((object as Mesh).geometry))
      drawn.push(object as Mesh)
  })
  return drawn
}

const vector = ([x, y, z]: readonly number[]) => new Vector3(x, y, z)
const frameMatrix = (frame: Frame) =>
  new Matrix4()
    .makeBasis(vector(frame.axes[0]), vector(frame.axes[1]), vector(frame.axes[2]))
    .setPosition(vector(frame.position))

/** Mounts `root` under an object standing at `base` (the node's world pose), world matrices updated. */
function mount(root: Object3D, base: Frame) {
  const host = new Object3D()
  host.matrixAutoUpdate = false
  host.matrix.copy(frameMatrix(base))
  host.add(root)
  host.updateMatrixWorld(true)
  return host
}

function expectMatrix(actual: Matrix4 | undefined, expected: Matrix4, label: string) {
  expect(actual, label).toBeDefined()
  for (let i = 0; i < 16; i++) {
    expect(
      Math.abs(actual!.elements[i]! - expected.elements[i]!),
      `${label} element ${i}`,
    ).toBeLessThanOrEqual(TOLERANCE)
  }
}

function expectVec(actual: readonly number[], expected: Vec3, tolerance: number, label: string) {
  for (let i = 0; i < 3; i++) {
    expect(Math.abs(actual[i]! - expected[i]!), `${label}[${i}]`).toBeLessThanOrEqual(tolerance)
  }
}

/** Every link object's world matrix is the robot's world pose composed with its link frame. */
function expectLinksAt(
  links: Record<string, Object3D>,
  base: Frame,
  frames: Frames,
  label: string,
) {
  expect(Object.keys(links).sort(), label).toEqual(Object.keys(frames).sort())
  for (const [link, frame] of Object.entries(frames)) {
    expectMatrix(
      links[link]?.matrixWorld,
      frameMatrix(composeFrames(base, frame)),
      `${label}: ${link}`,
    )
  }
}

/** A robot on the upper storey of a moved and turned building: a world pose that is not trivial. */
function placed(values: Record<string, number> = {}) {
  const site = SiteNode.parse({ id: 'site_o', parentId: null, children: ['building_o'] })
  const building = BuildingNode.parse({
    id: 'building_o',
    parentId: site.id,
    position: [10, 0, 20],
    rotation: [0, HALF_PI, 0],
    children: ['level_o0', 'level_o1'],
  })
  const ground = LevelNode.parse({ id: 'level_o0', parentId: building.id, level: 0, height: 3 })
  const upper = LevelNode.parse({
    id: 'level_o1',
    parentId: building.id,
    level: 1,
    height: 3,
    children: ['robot_o'],
  })
  const robot = AnyNodeSchema.parse({
    type: 'robot',
    id: 'robot_o',
    parentId: upper.id,
    position: [2, 0, 1],
    rotation: 0.5,
    jointValues: values,
  }) as unknown as RobotNode
  const scene = Object.fromEntries(
    [site, building, ground, upper, robot].map((node) => [node.id, node]),
  ) as unknown as Record<string, AnyNode>
  const base = worldPose(robot.id, scene)
  expect(base).not.toBeNull()
  return base!
}

const IDENTITY: Frame = {
  position: [0, 0, 0],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
}

const SAMPLE_POSES: Array<Record<string, number>> = [
  {},
  { base_yaw: HALF_PI, mast_lift: 0.1, shoulder: HALF_PI, elbow: -HALF_PI, wrist_roll: 0.7 },
  { base_yaw: -1.2, mast_lift: 0.27, shoulder: -0.8, elbow: 2.1, wrist_roll: -5 },
]
const ROVER_POSES: Array<Record<string, number>> = [
  {},
  { steer_left: 0.3, wheel_left: 10 },
  { steer_left: -0.45, wheel_left: 2, wheel_right: -4 },
]

let restoreRegistry: () => void
beforeAll(async () => {
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  await loadPlugin(renderPlugin)
})
afterAll(() => restoreRegistry())

describe('the built tree is where the headless kinematics say', () => {
  for (const [name, text, poses] of [
    ['the sample arm', SAMPLE, SAMPLE_POSES],
    ['the rover', ROVER, ROVER_POSES],
  ] as const) {
    test(`${name}: every link at rest and at two poses, built fresh and re-posed`, async () => {
      const description = nodes.parseUrdf(text)
      const reposed = buildRobotObject(
        description,
        {},
        {
          location: ROVER_LOCATION,
          loadMesh: fakeLoader().loadMesh,
        },
      )
      await reposed.ready
      for (const [index, values] of poses.entries()) {
        const base = placed(values)
        const frames = nodes.robotLinkFrames(description, values)
        const fresh = buildRobotObject(description, values, {
          location: ROVER_LOCATION,
          loadMesh: fakeLoader().loadMesh,
        })
        await fresh.ready
        mount(fresh.root, base)
        expectLinksAt(fresh.links, base, frames, `${name} pose ${index}, fresh`)
        reposed.pose(values)
        mount(reposed.root, base)
        expectLinksAt(reposed.links, base, frames, `${name} pose ${index}, re-posed`)
      }
    })
  }

  test('a clamped joint and a mimic joint show their applied values', async () => {
    const arm = nodes.parseUrdf(SAMPLE)
    const clamped = buildRobotObject(arm, { shoulder: 3, elbow: -10, mast_lift: -0.5 }, {})
    mount(clamped.root, IDENTITY)
    expectLinksAt(
      clamped.links,
      IDENTITY,
      nodes.robotLinkFrames(arm, { shoulder: 1.6, elbow: -2.4, mast_lift: 0 }),
      'sample clamped',
    )
    const rover = nodes.parseUrdf(ROVER)
    const steered = buildRobotObject(
      rover,
      { steer_left: 2, steer_right: 0.5 },
      { location: ROVER_LOCATION, loadMesh: fakeLoader().loadMesh },
    )
    await steered.ready
    mount(steered.root, IDENTITY)
    // steer_left clamps to 0.6; steer_right follows: 0.6 × −1 + 0.1, its own value ignored.
    expectLinksAt(
      steered.links,
      IDENTITY,
      nodes.robotLinkFrames(rover, { steer_left: 0.6 }),
      'rover steered',
    )
  })
})

describe('primitive visuals', () => {
  test("take the URDF's sizes and visual origins: each link's bounds at rest", () => {
    const built = buildRobotObject(nodes.parseUrdf(SAMPLE), {}, {})
    mount(built.root, IDENTITY)
    // Node frame (y up). Round primitives are tessellated, hence a millimetre.
    const expected: Record<string, [Vec3, Vec3]> = {
      base_link: [
        [-0.2, 0, -0.2],
        [0.2, 0.2, 0.2],
      ],
      turret: [
        [-0.1, 0.2, -0.1],
        [0.1, 0.3, 0.1],
      ],
      mast: [
        [-0.04, 0.3, -0.04],
        [0.04, 0.6, 0.04],
      ],
      upper_arm: [
        [-0.03, 0.6, -0.03],
        [0.03, 1, 0.03],
      ],
      forearm: [
        [-0.025, 1, -0.025],
        [0.025, 1.3, 0.025],
      ],
      wrist: [
        [-0.03, 1.3, -0.03],
        [0.03, 1.34, 0.03],
      ],
      tool: [
        [-0.025, 1.335, -0.025],
        [0.025, 1.385, 0.025],
      ],
    }
    for (const [link, [min, max]] of Object.entries(expected)) {
      const bounds = new Box3().setFromObject(built.links[link]!, true)
      expectVec(bounds.min.toArray(), min, 1e-3, `${link} min`)
      expectVec(bounds.max.toArray(), max, 1e-3, `${link} max`)
    }
  })

  test("take the URDF's material colour", () => {
    const built = buildRobotObject(nodes.parseUrdf(SAMPLE), {}, {})
    const colour = (link: string) => {
      let found: Color | undefined
      built.links[link]!.traverse((object) => {
        const material = (object as Mesh).material as (Material & { color?: Color }) | undefined
        if (!found && (object as Mesh).isMesh && material?.color) found = material.color
      })
      expect(found, `${link} has a coloured mesh`).toBeDefined()
      const srgb = { r: 0, g: 0, b: 0 }
      found!.getRGB(srgb as never, SRGBColorSpace)
      return [srgb.r, srgb.g, srgb.b]
    }
    expectVec(colour('upper_arm'), [0.96, 0.55, 0.16], 1e-5, 'signal')
    expectVec(colour('base_link'), [0.22, 0.24, 0.27], 1e-5, 'graphite')
    expectVec(colour('mast'), [0.72, 0.74, 0.77], 1e-5, 'steel')
  })

  test('a description of primitives only asks for no mesh', async () => {
    const { requests, loadMesh } = fakeLoader()
    const built = buildRobotObject(nodes.parseUrdf(SAMPLE), {}, { loadMesh })
    await built.ready
    expect(requests).toEqual([])
    expect(built.unresolved).toEqual([])
    expect(built.failed).toEqual([])
  })
})

describe('mesh visuals', () => {
  test('are asked for by their resolved URL and format; an unmapped package is reported, not asked', async () => {
    const { requests, loadMesh } = fakeLoader()
    const built = buildRobotObject(
      nodes.parseUrdf(ROVER),
      {},
      {
        location: ROVER_LOCATION,
        loadMesh,
      },
    )
    await built.ready
    expect(requests.map(({ url, format }) => `${format} ${url}`).sort()).toEqual(
      [
        `stl ${MESH.chassis}`,
        // Both wheels name one file in one colour: it is read once.
        `dae ${MESH.wheel}`,
        `obj ${MESH.mast}`,
        `obj ${MESH.lidar}`,
      ].sort(),
    )
    expect(built.unresolved).toEqual([
      expect.objectContaining({ link: 'bumper', path: 'package://other_vendor/meshes/bumper.stl' }),
    ])
    expect(built.failed).toEqual([])
  })

  test("what the loader returns gets the visual's scale and origin", async () => {
    const { requests, loadMesh } = fakeLoader()
    const built = buildRobotObject(
      nodes.parseUrdf(ROVER),
      {},
      {
        location: ROVER_LOCATION,
        loadMesh,
      },
    )
    await built.ready
    mount(built.root, IDENTITY)
    // Every mesh drawn from a file: the one read and the copies sharing its geometry.
    const boundsOf = (url: string) =>
      drawnFrom(built.root, requests, (request) => request.url === url).map((object) => {
        const box = new Box3().setFromObject(object, true)
        return {
          centre: box.getCenter(new Vector3()).toArray() as Vec3,
          size: box.getSize(new Vector3()).toArray() as Vec3,
        }
      })
    // A 0.1 × 0.2 × 0.3 box in each visual's frame, seen in the node frame (URDF z is node y).
    // Geometry is float32, hence a micrometre.
    const GEOMETRY = 1e-6
    const [chassis] = boundsOf(MESH.chassis)
    // scale 0.001, origin 0.08 m up.
    expectVec(chassis!.centre, [0, 0.08, 0], GEOMETRY, 'chassis centre')
    expectVec(chassis!.size, [0.0001, 0.0003, 0.0002], GEOMETRY, 'chassis size')
    // Turned a quarter about x by the visual origin: its local y is the link's z.
    const wheels = boundsOf(MESH.wheel).sort((a, b) => a.centre[2] - b.centre[2])
    expect(wheels).toHaveLength(2)
    expectVec(wheels[0]!.centre, [0.2, 0, -0.15], GEOMETRY, 'left wheel centre')
    expectVec(wheels[1]!.centre, [0.2, 0, 0.15], GEOMETRY, 'right wheel centre')
    expectVec(wheels[0]!.size, [0.1, 0.2, 0.3], GEOMETRY, 'left wheel size')
    // At rest steer_right sits at its mimic offset, 0.1 rad: its wheel's bounds turn with it.
    const [c, s] = [Math.cos(0.1), Math.sin(0.1)]
    expectVec(
      wheels[1]!.size,
      [0.1 * c + 0.3 * s, 0.2, 0.1 * s + 0.3 * c],
      GEOMETRY,
      'right wheel size',
    )
    const [mast] = boundsOf(MESH.mast)
    expectVec(mast!.centre, [-0.1, 0.14, 0], GEOMETRY, 'mast centre')
    expectVec(mast!.size, [0.1, 0.3, 0.2], GEOMETRY, 'mast size')
    const [lidar] = boundsOf(MESH.lidar)
    expectVec(lidar!.centre, [-0.1, 0.44, 0], GEOMETRY, 'lidar centre')
    expectVec(lidar!.size, [0.1, 0.3, 0.2], GEOMETRY, 'lidar size')
  })

  test('a failed load is reported once ready settles; the rest still load', async () => {
    const { requests, loadMesh } = fakeLoader((url) => url === MESH.chassis)
    const built = buildRobotObject(
      nodes.parseUrdf(ROVER),
      {},
      {
        location: ROVER_LOCATION,
        loadMesh,
      },
    )
    await built.ready
    expect(built.failed).toEqual([
      expect.objectContaining({ link: 'base_link', url: MESH.chassis }),
    ])
    expect(drawnFrom(built.root, requests, (request) => request.url !== MESH.chassis)).toHaveLength(
      4,
    )
  })
})
