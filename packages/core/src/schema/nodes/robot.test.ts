import { describe, expect, test } from 'bun:test'
import { parseNode } from '../compiled-node-parsers'
import { AnyNode, RobotNode } from '../index'

/**
 * The robot node's persisted contract (DECISIONS E-021, E-020): what a person authors and nothing
 * else — the embodiment it is, the description that draws and articulates it, its placement and
 * its rest pose. Its live state (joint state over time, velocities, efforts, telemetry, battery,
 * task) belongs to the runtime tier and never enters scene JSON.
 *
 * The description is referenced the way a host-resolved catalog asset is (an item's `asset`): the
 * catalog that issued it (`source`) and its entry there (`id`), with the file's URL and its mesh
 * package roots when the reference carries them. `source: 'pascal'` is a description the robot kind
 * ships; any other source names a catalog the host resolves. Nothing here assumes legs, wheels or a
 * floor.
 */

const DIGEST = 'a'.repeat(64)

describe('RobotNode', () => {
  test('a robot parses with defaults: the shipped sample arm at the level origin, at rest', () => {
    const robot = RobotNode.parse({})
    expect(robot.id).toMatch(/^robot_/)
    expect(robot).toEqual({
      object: 'node',
      id: robot.id,
      type: 'robot',
      parentId: null,
      visible: true,
      metadata: {},
      position: [0, 0, 0],
      rotation: 0,
      embodiment: 'pascal:sample-arm',
      description: { source: 'pascal', id: 'sample-arm', format: 'urdf' },
      jointValues: {},
    })
  })

  test('placement is level-local metres and a single yaw in radians, as frames.md states', () => {
    const robot = RobotNode.parse({ position: [2, 0, -1.5], rotation: 0.5 })
    expect(robot.position).toEqual([2, 0, -1.5])
    expect(robot.rotation).toBe(0.5)
    // A drone parks at a height: Y is free.
    expect(RobotNode.parse({ position: [1, 2.5, 1] }).position).toEqual([1, 2.5, 1])
    // A tuple rotation is not a robot's: its placement turns about +Y only.
    expect(RobotNode.safeParse({ rotation: [0, 0.5, 0] }).success).toBe(false)
  })

  test('joint values round-trip through save, the node union and the compiled parser', () => {
    const robot = RobotNode.parse({
      parentId: 'level_a',
      jointValues: { base_yaw: 0.25, mast_lift: 0.12, shoulder: -1.2, wrist_roll: 7 },
    })
    const saved = JSON.parse(JSON.stringify(robot))
    expect(saved.jointValues).toEqual({
      base_yaw: 0.25,
      mast_lift: 0.12,
      shoulder: -1.2,
      wrist_roll: 7,
    })
    expect(RobotNode.parse(saved)).toEqual(robot)
    expect(AnyNode.parse(saved)).toEqual(robot)
    expect(parseNode(saved)).toMatchObject({ success: true, data: robot })
  })

  test('a joint value is a finite number', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, '0.5', null]) {
      expect(RobotNode.safeParse({ jointValues: { shoulder: value } }).success).toBe(false)
    }
  })

  test('runtime state is not part of the schema: parsing drops it', () => {
    const robot = RobotNode.parse({
      jointValues: { shoulder: 0.4 },
      jointPositions: { shoulder: 0.9 },
      jointVelocities: { shoulder: 0.1 },
      jointEfforts: { shoulder: 2 },
      trajectory: [{ t: 0, jointValues: { shoulder: 0 } }],
      telemetry: { battery: 0.8 },
      battery: 0.8,
      velocity: [0.2, 0, 0],
      pose: { position: [1, 0, 1] },
      state: 'moving',
      task: 'deliver',
    })
    expect(Object.keys(robot).sort()).toEqual(
      [
        'object',
        'id',
        'type',
        'parentId',
        'visible',
        'metadata',
        'position',
        'rotation',
        'embodiment',
        'description',
        'jointValues',
      ].sort(),
    )
    expect(robot.jointValues).toEqual({ shoulder: 0.4 })
  })

  test('an embodiment is a non-empty id', () => {
    expect(RobotNode.parse({ embodiment: 'unitree:go2-edu' }).embodiment).toBe('unitree:go2-edu')
    expect(RobotNode.safeParse({ embodiment: '' }).success).toBe(false)
  })

  test('a description is a catalog reference, with its file and mesh roots when it carries them', () => {
    const references = [
      // A host's catalog entry the host resolves: no URL in the scene.
      { source: 'articraft', id: 'quadruped-0042' },
      // A catalog entry handed in with where its files are (a URDF plus meshes at a base URL).
      {
        source: 'simready',
        id: 'nova-carter',
        url: 'https://cdn.example.com/robots/nova-carter/urdf/nova_carter.urdf',
        packages: { nova_carter_description: 'https://cdn.example.com/robots/nova-carter' },
      },
      // A file a person brought, at an app path, in their asset store, or by content digest.
      { source: 'file', id: 'my-arm', url: '/robots/my-arm.urdf' },
      { source: 'file', id: 'my-arm', url: 'asset://robot-arm' },
      { source: 'file', id: 'my-arm', url: `artifact://${DIGEST}` },
    ]
    for (const reference of references) {
      const robot = RobotNode.parse({ description: reference })
      expect(robot.description).toEqual({ format: 'urdf', ...reference })
      expect(AnyNode.parse(JSON.parse(JSON.stringify(robot)))).toEqual(robot)
    }
    for (const description of [
      { id: 'quadruped-0042' },
      { source: 'articraft' },
      { source: '', id: 'quadruped-0042' },
      { source: 'articraft', id: '' },
      { source: 'file', id: 'x', url: 'file:///etc/robot.urdf' },
      { source: 'file', id: 'x', url: 'javascript:alert(1)' },
      { source: 'file', id: 'x', format: 'gltf', url: 'https://example.com/robot.glb' },
      { source: 'file', id: 'x', url: '/r.urdf', packages: { pkg: 'file:///opt/ros' } },
    ]) {
      expect(RobotNode.safeParse({ description }).success).toBe(false)
    }
  })

  test('a robot keeps the slab it stands on, like other floor-placed kinds', () => {
    expect(RobotNode.parse({ supportSlabId: 'slab_a' }).supportSlabId).toBe('slab_a')
  })
})
