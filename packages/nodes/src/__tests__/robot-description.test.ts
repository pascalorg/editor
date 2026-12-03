import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AnyNode as AnyNodeSchema } from '@pascal-app/core'
import type { RobotNode } from '@pascal-app/core/schema'
import * as nodes from '@pascal-app/nodes'

/**
 * Where a robot's description comes from. The node holds a reference, as an item holds its catalog
 * asset: the catalog that issued it (`source`), its entry there (`id`), and, when the reference
 * carries them, the URDF's URL and its mesh package roots. The public editor knows one catalog,
 * `pascal` (the descriptions the robot kind ships, read with no network); every other source is a
 * host's, which the host resolves through the resolver it configures. Mesh paths in a URDF (relative
 * to it, ROS `package://` URIs, absolute URLs) resolve against where the description was found.
 *
 * `resolveRobotDescription(reference)`: the host's resolver first, when one is configured and
 * answers; else the reference's own `url` (with its `packages`); else, for `source: 'pascal'`, the
 * shipped description of that `id`; else null (the renderer draws a placeholder).
 */

const SAMPLE = readFileSync(join(import.meta.dir, '__fixtures__/robot-sample-arm.urdf'), 'utf8')
const ROVER = readFileSync(join(import.meta.dir, '__fixtures__/robot-mesh-rover.urdf'), 'utf8')

const reference = (description: Record<string, unknown>) =>
  (AnyNodeSchema.parse({ type: 'robot', description }) as unknown as RobotNode).description

afterEach(() => nodes.configureRobotDescriptions(null))

describe('resolving a description reference', () => {
  test('@pascal-app/nodes exports the resolver, its host hook and the mesh resolver', () => {
    expect(typeof nodes.resolveRobotDescription).toBe('function')
    expect(typeof nodes.configureRobotDescriptions).toBe('function')
    expect(typeof nodes.resolveRobotMeshUrl).toBe('function')
  })

  test('the default robot resolves to the description the kind ships, with no network', async () => {
    const robot = AnyNodeSchema.parse({ type: 'robot' }) as unknown as RobotNode
    const location = await nodes.resolveRobotDescription(robot.description)
    expect(location).toMatchObject({ format: 'urdf' })
    expect(location?.url).toBeUndefined()
    expect(nodes.parseUrdf(location!.text!)).toEqual(nodes.parseUrdf(SAMPLE))
  })

  test('a reference that carries its file resolves to it, mesh roots included', async () => {
    const url = 'https://cdn.example.com/robots/rover/urdf/rover.urdf'
    const packages = { rover_description: 'https://cdn.example.com/robots/rover' }
    expect(
      await nodes.resolveRobotDescription(
        reference({ source: 'file', id: 'rover', url, packages }),
      ),
    ).toEqual({ format: 'urdf', url, packages })
    expect(
      await nodes.resolveRobotDescription(reference({ source: 'acme', id: 'rover', url })),
    ).toEqual({ format: 'urdf', url })
  })

  test("a host's catalog entry without a URL resolves only through the host", async () => {
    const go2 = reference({ source: 'acme', id: 'go2' })
    expect(await nodes.resolveRobotDescription(go2)).toBeNull()

    const asked: unknown[] = []
    const entry = {
      format: 'urdf' as const,
      url: 'https://cdn.acme.test/go2/urdf/go2.urdf?token=signed',
      packages: { go2_description: 'https://cdn.acme.test/go2' },
    }
    nodes.configureRobotDescriptions(async (ref) => {
      asked.push(ref)
      return ref.source === 'acme' ? entry : null
    })
    expect(await nodes.resolveRobotDescription(go2)).toEqual(entry)
    expect(asked).toEqual([go2])
    // The host answers first, even where the reference carries a URL (it may sign or move files).
    expect(
      await nodes.resolveRobotDescription(
        reference({ source: 'acme', id: 'go2', url: 'https://old.example.com/go2.urdf' }),
      ),
    ).toEqual(entry)
    // Where it does not answer, the built-in rules do: the shipped sample needs no host.
    const sample = await nodes.resolveRobotDescription(
      reference({ source: 'pascal', id: 'sample-arm' }),
    )
    expect(nodes.parseUrdf(sample!.text!)).toEqual(nodes.parseUrdf(SAMPLE))
    expect(await nodes.resolveRobotDescription(reference({ source: 'other', id: 'x' }))).toBeNull()

    nodes.configureRobotDescriptions(null)
    expect(await nodes.resolveRobotDescription(go2)).toBeNull()
  })

  test('the host may hand the URDF itself', async () => {
    nodes.configureRobotDescriptions(() => ({ format: 'urdf', text: ROVER }))
    const location = await nodes.resolveRobotDescription(reference({ source: 'acme', id: 'rover' }))
    expect(nodes.parseUrdf(location!.text!).name).toBe('pascal_test_rover')
  })

  test('a shipped entry that does not exist resolves to nothing', async () => {
    expect(
      await nodes.resolveRobotDescription(reference({ source: 'pascal', id: 'no-such-robot' })),
    ).toBeNull()
  })
})

describe("resolving a description's mesh paths", () => {
  const meshes = () => nodes.parseUrdf(ROVER).meshes
  const resolveAll = (location: Parameters<typeof nodes.resolveRobotMeshUrl>[1]) =>
    Object.fromEntries(meshes().map((path) => [path, nodes.resolveRobotMeshUrl(path, location)]))

  test('against the URDF URL and its package roots', () => {
    const expected = {
      'meshes/chassis.stl': 'https://cdn.example.com/robots/rover/urdf/meshes/chassis.stl',
      'package://rover_description/meshes/wheel.dae':
        'https://cdn.example.com/robots/rover/meshes/wheel.dae',
      '../meshes/mast.obj': 'https://cdn.example.com/robots/rover/meshes/mast.obj',
      'https://assets.example.org/sensors/lidar.obj':
        'https://assets.example.org/sensors/lidar.obj',
      // A package no root is given for: unresolved, never guessed.
      'package://other_vendor/meshes/bumper.stl': null,
    }
    const url = 'https://cdn.example.com/robots/rover/urdf/rover.urdf'
    expect(
      resolveAll({ url, packages: { rover_description: 'https://cdn.example.com/robots/rover' } }),
    ).toEqual(expected)
    // A root given with a trailing slash is the same root.
    expect(
      resolveAll({ url, packages: { rover_description: 'https://cdn.example.com/robots/rover/' } }),
    ).toEqual(expected)
  })

  test('against an app-relative URDF path', () => {
    expect(
      resolveAll({
        url: '/robots/rover/urdf/rover.urdf',
        packages: { rover_description: '/robots/rover' },
      }),
    ).toEqual({
      'meshes/chassis.stl': '/robots/rover/urdf/meshes/chassis.stl',
      'package://rover_description/meshes/wheel.dae': '/robots/rover/meshes/wheel.dae',
      '../meshes/mast.obj': '/robots/rover/meshes/mast.obj',
      'https://assets.example.org/sensors/lidar.obj':
        'https://assets.example.org/sensors/lidar.obj',
      'package://other_vendor/meshes/bumper.stl': null,
    })
  })

  test('a URDF handed as text has no folder: relative paths stay unresolved, mapped packages resolve', () => {
    expect(
      resolveAll({ packages: { rover_description: 'https://cdn.example.com/robots/rover' } }),
    ).toEqual({
      'meshes/chassis.stl': null,
      'package://rover_description/meshes/wheel.dae':
        'https://cdn.example.com/robots/rover/meshes/wheel.dae',
      '../meshes/mast.obj': null,
      'https://assets.example.org/sensors/lidar.obj':
        'https://assets.example.org/sensors/lidar.obj',
      'package://other_vendor/meshes/bumper.stl': null,
    })
  })
})
