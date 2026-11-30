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

/**
 * A robot's rest pose (`jointValues`) applied to its description, without a canvas, React or
 * three.js: `parseUrdf` reads a URDF into its kinematic description and `robotLinkFrames` poses
 * every link in the robot node's own frame; the drawn tree is placed by the same function
 * (`robot-object.test.ts`). URDF semantics: a joint's origin (xyz, then rpy = Rz(yaw) · Ry(pitch) ·
 * Rx(roll)) and then its motion about or along its unit axis; revolute and prismatic values clamp
 * to their limits, continuous ones do not; a joint with no value rests at 0; a value for no joint
 * is ignored; a mimic joint follows its leader's applied value × multiplier + offset, within its
 * own limits, and a value stored for it is ignored. The URDF's z-up frame (x forward, y left) is
 * the node's frame turned y-up: URDF (x, y, z) is node (x, z, −y). Radians and metres. Nothing
 * assumes a class of robot: an arm, a rover on continuous wheels with mimic steering, a legged or
 * flying robot are the same joints.
 *
 * The sample is `__fixtures__/robot-sample-arm.urdf`: base_link → base_yaw (revolute z, ±2.9) →
 * turret → mast_lift (prismatic z, 0..0.3 m) → mast → shoulder (revolute y, ±1.6) → upper_arm →
 * elbow (revolute y, ±2.4) → forearm → wrist_roll (continuous z) → wrist → tool_mount (fixed,
 * rpy π/2 0 π/2) → tool. The rover is `__fixtures__/robot-mesh-rover.urdf`: steer_left (revolute z,
 * ±0.6) → wheel_left (continuous y); steer_right mimics steer_left (× −1 + 0.1) → wheel_right
 * (continuous y); mast_mount (fixed) → mast → lidar_mount (fixed, yaw π) → lidar; bumper_mount.
 */

type Vec3 = [number, number, number]
type Axes = [Vec3, Vec3, Vec3]

const TOLERANCE = 1e-9
const SAMPLE = readFileSync(join(import.meta.dir, '__fixtures__/robot-sample-arm.urdf'), 'utf8')
const ROVER = readFileSync(join(import.meta.dir, '__fixtures__/robot-mesh-rover.urdf'), 'utf8')
const HALF_PI = Math.PI / 2
const [C7, S7] = [Math.cos(0.7), Math.sin(0.7)]

/** A link frame whose own z (the URDF's up) is the node's +Y: the root link's, at rest. */
const UPRIGHT: Axes = [
  [1, 0, 0],
  [0, 0, -1],
  [0, 1, 0],
]

const robot = (fields: Record<string, unknown> = {}) =>
  AnyNodeSchema.parse({ type: 'robot', ...fields }) as unknown as RobotNode

function expectVec(actual: readonly number[] | undefined, expected: Vec3, label: string) {
  expect(actual, label).toHaveLength(3)
  for (let i = 0; i < 3; i++) {
    expect(Math.abs(actual![i]! - expected[i]!), `${label}[${i}]`).toBeLessThanOrEqual(TOLERANCE)
  }
}

function expectFrame(frame: Frame | undefined, position: Vec3, axes: Axes, label: string) {
  expect(frame, label).toBeDefined()
  expectVec(frame!.position, position, `${label} position`)
  expectVec(frame!.axes[0], axes[0], `${label} x axis`)
  expectVec(frame!.axes[1], axes[1], `${label} y axis`)
  expectVec(frame!.axes[2], axes[2], `${label} z axis`)
}

function expectSameFrames(a: Record<string, Frame>, b: Record<string, Frame>) {
  expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort())
  for (const [link, frame] of Object.entries(b)) {
    expectFrame(a[link], frame.position, frame.axes, link)
  }
}

/** A yaw of θ about +Y applied to a vector: +X turns toward −Z (frames.md). */
const yaw = (theta: number, [x, y, z]: Vec3): Vec3 => [
  x * Math.cos(theta) + z * Math.sin(theta),
  y,
  -x * Math.sin(theta) + z * Math.cos(theta),
]

/** A yaw of θ about the URDF's z (a turn in the plan), as link axes in the node frame. */
const planYaw = (theta: number): Axes => [
  [Math.cos(theta), 0, -Math.sin(theta)],
  [-Math.sin(theta), 0, -Math.cos(theta)],
  [0, 1, 0],
]

describe('the robot kinematics exports', () => {
  test('@pascal-app/nodes exports parseUrdf, robotLinkFrames and robotExtent', () => {
    expect(typeof nodes.parseUrdf).toBe('function')
    expect(typeof nodes.robotLinkFrames).toBe('function')
    expect(typeof nodes.robotExtent).toBe('function')
  })
})

describe('the sample description', () => {
  test('its links, joints, origins, axes and limits, read from the URDF', () => {
    const description = nodes.parseUrdf(SAMPLE)
    expect(description.name).toBe('pascal_sample_arm')
    expect(description.root).toBe('base_link')
    expect([...description.links].sort()).toEqual(
      ['base_link', 'forearm', 'mast', 'tool', 'turret', 'upper_arm', 'wrist'].sort(),
    )
    expect(
      description.joints.map(({ name, type, parent, child, origin, limits }) => ({
        name,
        type,
        parent,
        child,
        origin,
        limits,
      })),
    ).toEqual([
      {
        name: 'base_yaw',
        type: 'revolute',
        parent: 'base_link',
        child: 'turret',
        origin: { xyz: [0, 0, 0.2], rpy: [0, 0, 0] },
        limits: { lower: -2.9, upper: 2.9 },
      },
      {
        name: 'mast_lift',
        type: 'prismatic',
        parent: 'turret',
        child: 'mast',
        origin: { xyz: [0, 0, 0.1], rpy: [0, 0, 0] },
        limits: { lower: 0, upper: 0.3 },
      },
      {
        name: 'shoulder',
        type: 'revolute',
        parent: 'mast',
        child: 'upper_arm',
        origin: { xyz: [0, 0, 0.3], rpy: [0, 0, 0] },
        limits: { lower: -1.6, upper: 1.6 },
      },
      {
        name: 'elbow',
        type: 'revolute',
        parent: 'upper_arm',
        child: 'forearm',
        origin: { xyz: [0, 0, 0.4], rpy: [0, 0, 0] },
        limits: { lower: -2.4, upper: 2.4 },
      },
      {
        name: 'wrist_roll',
        type: 'continuous',
        parent: 'forearm',
        child: 'wrist',
        origin: { xyz: [0, 0, 0.3], rpy: [0, 0, 0] },
        limits: null,
      },
      {
        name: 'tool_mount',
        type: 'fixed',
        parent: 'wrist',
        child: 'tool',
        origin: { xyz: [0, 0, 0.06], rpy: [HALF_PI, 0, HALF_PI] },
        limits: null,
      },
    ])
    const axis = (name: string) => description.joints.find((joint) => joint.name === name)?.axis
    expect(axis('base_yaw')).toEqual([0, 0, 1])
    expect(axis('mast_lift')).toEqual([0, 0, 1])
    expect(axis('shoulder')).toEqual([0, 1, 0])
    expect(axis('elbow')).toEqual([0, 1, 0])
    expect(axis('wrist_roll')).toEqual([0, 0, 1])
    // Primitives only: no mesh to fetch.
    expect(description.meshes).toEqual([])
  })

  test('its extent, in the node frame: upright at rest, reaching forward when posed', () => {
    const description = nodes.parseUrdf(SAMPLE)
    const rest = nodes.robotExtent(description, {})
    expect(rest).not.toBeNull()
    expectVec(rest!.min, [-0.2, 0, -0.2], 'rest min')
    expectVec(rest!.max, [0.2, 1.385, 0.2], 'rest max')
    // The shoulder a quarter forward: the arm, wrist and tool lie along +X at 0.6 m.
    const reaching = nodes.robotExtent(description, { shoulder: HALF_PI })
    expectVec(reaching!.min, [-0.2, 0, -0.2], 'reaching min')
    expectVec(reaching!.max, [0.785, 0.63, 0.2], 'reaching max')
  })
})

describe('a mesh-bearing description: the rover', () => {
  const description = () => nodes.parseUrdf(ROVER)

  test('its joints, the mimic steering among them, and its meshes as written', () => {
    const rover = description()
    expect(rover.name).toBe('pascal_test_rover')
    expect(rover.root).toBe('base_link')
    expect(
      rover.joints.map(({ name, type, parent, child, limits }) => ({
        name,
        type,
        parent,
        child,
        limits,
      })),
    ).toEqual([
      {
        name: 'steer_left',
        type: 'revolute',
        parent: 'base_link',
        child: 'steer_left_link',
        limits: { lower: -0.6, upper: 0.6 },
      },
      {
        name: 'wheel_left',
        type: 'continuous',
        parent: 'steer_left_link',
        child: 'wheel_left_link',
        limits: null,
      },
      {
        name: 'steer_right',
        type: 'revolute',
        parent: 'base_link',
        child: 'steer_right_link',
        limits: { lower: -0.6, upper: 0.6 },
      },
      {
        name: 'wheel_right',
        type: 'continuous',
        parent: 'steer_right_link',
        child: 'wheel_right_link',
        limits: null,
      },
      { name: 'mast_mount', type: 'fixed', parent: 'base_link', child: 'mast', limits: null },
      { name: 'lidar_mount', type: 'fixed', parent: 'mast', child: 'lidar', limits: null },
      { name: 'bumper_mount', type: 'fixed', parent: 'base_link', child: 'bumper', limits: null },
    ])
    const mimic = (name: string) => rover.joints.find((joint) => joint.name === name)?.mimic ?? null
    expect(mimic('steer_right')).toEqual({ joint: 'steer_left', multiplier: -1, offset: 0.1 })
    expect(mimic('steer_left')).toBeNull()
    expect(mimic('wheel_left')).toBeNull()
    expect(rover.meshes).toEqual([
      'meshes/chassis.stl',
      'package://rover_description/meshes/wheel.dae',
      '../meshes/mast.obj',
      'https://assets.example.org/sensors/lidar.obj',
      'package://other_vendor/meshes/bumper.stl',
    ])
  })

  test('steering, wheels and fixed mounts posed in the node frame', () => {
    const frames = nodes.robotLinkFrames(description(), { steer_left: 0.3, wheel_left: 10 })
    expectFrame(frames.steer_left_link, [0.2, 0, -0.15], planYaw(0.3), 'steer_left_link')
    // steer_right mimics steer_left: 0.3 × −1 + 0.1.
    expectFrame(frames.steer_right_link, [0.2, 0, 0.15], planYaw(-0.2), 'steer_right_link')
    // A continuous wheel turns 10 rad unclamped: URDF Rz(0.3) · Ry(10) on its x axis.
    expectVec(
      frames.wheel_left_link!.axes[0],
      [Math.cos(0.3) * Math.cos(10), -Math.sin(10), -Math.sin(0.3) * Math.cos(10)],
      'wheel_left x axis',
    )
    expectFrame(frames.mast, [-0.1, 0.14, 0], UPRIGHT, 'mast')
    expectFrame(frames.lidar, [-0.1, 0.44, 0], planYaw(Math.PI), 'lidar')
    expectFrame(frames.bumper, [0.27, 0.05, 0], UPRIGHT, 'bumper')
  })

  test("a mimic joint follows its leader's applied value within its own limits; its own value is ignored", () => {
    const frames = (values: Record<string, number>) => nodes.robotLinkFrames(description(), values)
    expectFrame(
      frames({ steer_left: 0.6 }).steer_right_link,
      [0.2, 0, 0.15],
      planYaw(-0.5),
      'at the limit',
    )
    // The leader clamps to 0.6 first; the mimic follows what the leader shows.
    expectFrame(
      frames({ steer_left: 2 }).steer_right_link,
      [0.2, 0, 0.15],
      planYaw(-0.5),
      'leader clamped',
    )
    // −0.6 × −1 + 0.1 = 0.7, past the mimic's own 0.6.
    expectFrame(
      frames({ steer_left: -0.6 }).steer_right_link,
      [0.2, 0, 0.15],
      planYaw(0.6),
      'mimic clamped',
    )
    expectSameFrames(frames({ steer_left: 0.3, steer_right: 0.5 }), frames({ steer_left: 0.3 }))
  })

  test('its extent is unknown until its meshes are read', () => {
    expect(nodes.robotExtent(description(), {})).toBeNull()
  })
})

describe('posing the sample by its joint values, in the node frame', () => {
  const description = () => nodes.parseUrdf(SAMPLE)

  test('at rest, every link stands on the one before it, the tool turned by its mount', () => {
    const frames = nodes.robotLinkFrames(description(), {})
    expectFrame(frames.base_link, [0, 0, 0], UPRIGHT, 'base_link')
    expectFrame(frames.turret, [0, 0.2, 0], UPRIGHT, 'turret')
    expectFrame(frames.mast, [0, 0.3, 0], UPRIGHT, 'mast')
    expectFrame(frames.upper_arm, [0, 0.6, 0], UPRIGHT, 'upper_arm')
    expectFrame(frames.forearm, [0, 1, 0], UPRIGHT, 'forearm')
    expectFrame(frames.wrist, [0, 1.3, 0], UPRIGHT, 'wrist')
    // rpy (π/2, 0, π/2) is Rz(π/2) · Rx(π/2): its x along the URDF's y, its y up, its z forward.
    expectFrame(
      frames.tool,
      [0, 1.36, 0],
      [
        [0, 0, -1],
        [0, 1, 0],
        [1, 0, 0],
      ],
      'tool',
    )
  })

  test('a posed arm: turned left, lifted, the shoulder forward a quarter and the elbow back', () => {
    const frames = nodes.robotLinkFrames(description(), {
      base_yaw: HALF_PI,
      mast_lift: 0.1,
      shoulder: HALF_PI,
      elbow: -HALF_PI,
      wrist_roll: 0.7,
    })
    // base_yaw turns the URDF's forward (+x) to its left (+y), the node's −Z.
    const turned: Axes = [
      [0, 0, -1],
      [-1, 0, 0],
      [0, 1, 0],
    ]
    expectFrame(frames.turret, [0, 0.2, 0], turned, 'turret')
    expectFrame(frames.mast, [0, 0.4, 0], turned, 'mast')
    expectFrame(
      frames.upper_arm,
      [0, 0.7, 0],
      [
        [0, -1, 0],
        [-1, 0, 0],
        [0, 0, -1],
      ],
      'upper_arm',
    )
    expectFrame(frames.forearm, [0, 0.7, -0.4], turned, 'forearm')
    expectFrame(
      frames.wrist,
      [0, 1, -0.4],
      [
        [-S7, 0, -C7],
        [-C7, 0, S7],
        [0, 1, 0],
      ],
      'wrist',
    )
    expectFrame(
      frames.tool,
      [0, 1.06, -0.4],
      [
        [-C7, 0, S7],
        [0, 1, 0],
        [-S7, 0, -C7],
      ],
      'tool',
    )
  })

  test('a prismatic value is metres along its axis', () => {
    const frames = nodes.robotLinkFrames(description(), { mast_lift: 0.25 })
    expectFrame(frames.mast, [0, 0.55, 0], UPRIGHT, 'mast')
    expectFrame(frames.upper_arm, [0, 0.85, 0], UPRIGHT, 'upper_arm')
  })

  test('revolute and prismatic values clamp to their limits; a continuous joint turns on', () => {
    expectSameFrames(
      nodes.robotLinkFrames(description(), { shoulder: 3, elbow: -10, mast_lift: -0.5 }),
      nodes.robotLinkFrames(description(), { shoulder: 1.6, elbow: -2.4, mast_lift: 0 }),
    )
    const wrist = nodes.robotLinkFrames(description(), { wrist_roll: 7 }).wrist
    // URDF Rz(7): its x is (cos 7, sin 7, 0), the node's (cos 7, 0, −sin 7).
    expectFrame(
      wrist,
      [0, 1.3, 0],
      [
        [Math.cos(7), 0, -Math.sin(7)],
        [-Math.sin(7), 0, -Math.cos(7)],
        [0, 1, 0],
      ],
      'wrist',
    )
  })

  test('a joint with no value rests at 0; a value for no joint is ignored', () => {
    expectSameFrames(
      nodes.robotLinkFrames(description(), { gripper: 1, elbow: 0 }),
      nodes.robotLinkFrames(description(), {}),
    )
  })
})

describe('a link in the site frame', () => {
  let restoreRegistry: () => void
  beforeAll(async () => {
    restoreRegistry = nodeRegistry._snapshot()
    nodeRegistry._reset()
    await loadPlugin(renderPlugin)
  })
  afterAll(() => restoreRegistry())

  test("the robot's world pose composed with its link frame, on a moved and turned storey", () => {
    const site = SiteNode.parse({ id: 'site_k', parentId: null, children: ['building_k'] })
    const building = BuildingNode.parse({
      id: 'building_k',
      parentId: site.id,
      position: [10, 0, 20],
      rotation: [0, HALF_PI, 0],
      children: ['level_k0', 'level_k1'],
    })
    const ground = LevelNode.parse({ id: 'level_k0', parentId: building.id, level: 0, height: 3 })
    const upper = LevelNode.parse({
      id: 'level_k1',
      parentId: building.id,
      level: 1,
      height: 3,
      children: ['robot_k'],
    })
    const values = {
      base_yaw: HALF_PI,
      mast_lift: 0.1,
      shoulder: HALF_PI,
      elbow: -HALF_PI,
      wrist_roll: 0.7,
    }
    const arm = robot({
      id: 'robot_k',
      parentId: upper.id,
      position: [2, 0, 1],
      rotation: 0.5,
      jointValues: values,
    })
    const scene = Object.fromEntries(
      [site, building, ground, upper, arm].map((node) => [node.id, node]),
    ) as unknown as Record<string, AnyNode>
    const base = worldPose(arm.id, scene)
    expect(base).not.toBeNull()
    const heading = HALF_PI + 0.5
    // The robot stands at [11, 3, 18] (see robot-kind.test.ts), turned π/2 + 0.5.
    const rest = composeFrames(base!, nodes.robotLinkFrames(nodes.parseUrdf(SAMPLE), {}).tool!)
    expectVec(rest.position, [11, 4.36, 18], 'tool at rest')
    const posed = composeFrames(
      base!,
      nodes.robotLinkFrames(nodes.parseUrdf(SAMPLE), arm.jointValues).tool!,
    )
    const offset = yaw(heading, [0, 1.06, -0.4])
    expectFrame(
      posed,
      [11 + offset[0], 3 + offset[1], 18 + offset[2]],
      [yaw(heading, [-C7, 0, S7]), [0, 1, 0], yaw(heading, [-S7, 0, -C7])],
      'tool posed',
    )
  })
})
