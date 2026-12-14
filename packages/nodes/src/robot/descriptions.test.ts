import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  AnyNode,
  getFloorPlacedFootprints,
  loadPlugin,
  nodeRegistry,
  type RobotNode,
} from '@pascal-app/core'
import {
  builtinPlugin,
  configureRobotDescriptions,
  parseUrdf,
  resolveRobotDescription,
  resolveRobotMeshUrl,
} from '@pascal-app/nodes'
import { buildRobotObject } from '@pascal-app/nodes/robot-object'
import { Object3D } from 'three'

/**
 * Everything a robot description makes the editor fetch passes one boundary: the URDF, each mesh
 * URL and each file a mesh pulls in must satisfy the asset policy the scene's own asset fields
 * are validated with (`AssetUrl`, narrowed by `PASCAL_ALLOWED_ASSET_ORIGINS`), and a package path
 * must stay under its root. What is refused is never requested and is reported with its reason.
 */

const ORIGINS = 'PASCAL_ALLOWED_ASSET_ORIGINS'
const BASE = 'https://cdn.example.com/robots/rover/urdf/rover.urdf'
const ROOT = 'https://cdn.example.com/robots/rover'

const oneMesh = (filename: string) =>
  parseUrdf(
    `<robot name="probe"><link name="base"><visual><geometry><mesh filename="${filename}"/></geometry></visual></link></robot>`,
  )

/** A loader that records what it is asked and loads nothing from anywhere. */
function recorder() {
  const asked: string[] = []
  return {
    asked,
    loadMesh: async (url: string) => {
      asked.push(url)
      return new Object3D()
    },
  }
}

let previous: string | undefined
beforeEach(() => {
  previous = process.env[ORIGINS]
  process.env[ORIGINS] = 'https://cdn.example.com'
})
afterEach(() => {
  if (previous === undefined) delete process.env[ORIGINS]
  else process.env[ORIGINS] = previous
  configureRobotDescriptions(null)
})

describe('mesh URLs', () => {
  test('a mesh on an origin the policy does not allow is reported, not requested', async () => {
    const { asked, loadMesh } = recorder()
    const built = buildRobotObject(
      oneMesh('https://elsewhere.example/arm.stl'),
      {},
      {
        location: { url: BASE },
        loadMesh,
      },
    )
    await built.ready
    expect(asked).toEqual([])
    expect(built.unresolved).toEqual([
      {
        link: 'base',
        path: 'https://elsewhere.example/arm.stl',
        reason: expect.stringContaining('asset policy'),
      },
    ])
  })

  test('a package path stays under its root; a relative path within the description resolves', async () => {
    const location = { url: BASE, packages: { rover: ROOT } }
    expect(resolveRobotMeshUrl('package://rover/../../secret.stl', location)).toBeNull()
    expect(
      resolveRobotMeshUrl('package://rover/meshes/../../rover-other/x.stl', location),
    ).toBeNull()
    expect(resolveRobotMeshUrl('package://rover/meshes/wheel.stl', location)).toBe(
      `${ROOT}/meshes/wheel.stl`,
    )
    expect(resolveRobotMeshUrl('../meshes/mast.obj', location)).toBe(`${ROOT}/meshes/mast.obj`)
    const { asked, loadMesh } = recorder()
    const built = buildRobotObject(
      oneMesh('package://rover/../../secret.stl'),
      {},
      {
        location,
        loadMesh,
      },
    )
    await built.ready
    expect(asked).toEqual([])
    expect(built.unresolved[0]?.reason).toMatch(/leaves the root of package rover/)
  })

  test('a scheme the policy refuses, or a path that leaves the description origin, is not fetched', () => {
    for (const path of [
      'file:///etc/robot.stl',
      'data:application/octet-stream;base64,AAAA',
      'javascript:alert(1)',
      '//elsewhere.example/arm.stl',
      'http://example.org/arm.stl',
    ])
      expect(resolveRobotMeshUrl(path, { url: BASE })).toBeNull()
  })
})

describe('a stored robot that was never parsed', () => {
  test('an invalid description reference resolves to nothing and fetches nothing', async () => {
    const watched = spyOn(globalThis, 'fetch')
    const asked: unknown[] = []
    configureRobotDescriptions((ref) => {
      asked.push(ref)
      return null
    })
    try {
      for (const description of [
        { source: 'file', id: 'x', format: 'urdf', url: 'file:///etc/robot.urdf' },
        { source: 'file', id: 'x', url: 'javascript:alert(1)' },
        'sample-arm',
        null,
      ]) {
        expect(await resolveRobotDescription(description as never)).toBeNull()
      }
      expect(asked).toEqual([])
      expect(watched).not.toHaveBeenCalled()
    } finally {
      watched.mockRestore()
    }
  })

  test('its footprint and plan read the fallback box instead of failing', async () => {
    const restore = nodeRegistry._snapshot()
    nodeRegistry._reset()
    try {
      await loadPlugin(builtinPlugin)
      const definition = nodeRegistry.get('robot')!
      const robot = {
        ...(AnyNode.parse({ type: 'robot', position: [1, 0, 1] }) as unknown as RobotNode),
        description: { source: 'file', id: 'x', url: 'file:///etc/robot.urdf' },
        jointValues: 'telemetry',
      } as unknown as RobotNode
      const [footprint] = getFloorPlacedFootprints(definition.capabilities.floorPlaced!, robot, {
        nodes: {},
      })
      expect(footprint?.dimensions).toEqual([0.6, 1, 0.6])
    } finally {
      restore()
    }
  })
})

describe('a host resolver', () => {
  test('a host resolver makes the shipped sample arm footprint unknown until it is read', async () => {
    const restore = nodeRegistry._snapshot()
    nodeRegistry._reset()
    try {
      await loadPlugin(builtinPlugin)
      const floorPlaced = nodeRegistry.get('robot')!.capabilities.floorPlaced!
      const arm = AnyNode.parse({ type: 'robot' }) as unknown as RobotNode
      const footprint = () => getFloorPlacedFootprints(floorPlaced, arm, { nodes: {} })[0]
      expect(footprint()?.dimensions[1]).toBeCloseTo(1.385, 9)
      configureRobotDescriptions(() => null)
      expect(footprint()?.dimensions).toEqual([0.6, 1, 0.6])
    } finally {
      restore()
    }
  })
})

describe('a host that names its catalogs', () => {
  test('is asked only about them: the shipped arm keeps its footprint, unless it names pascal', async () => {
    const restore = nodeRegistry._snapshot()
    nodeRegistry._reset()
    try {
      await loadPlugin(builtinPlugin)
      const floorPlaced = nodeRegistry.get('robot')!.capabilities.floorPlaced!
      const arm = AnyNode.parse({ type: 'robot' }) as unknown as RobotNode
      const footprint = () => getFloorPlacedFootprints(floorPlaced, arm, { nodes: {} })[0]
      const asked: string[] = []
      configureRobotDescriptions(
        (ref) => {
          asked.push(ref.source)
          return null
        },
        { sources: ['acme'] },
      )
      expect(footprint()?.dimensions[1]).toBeCloseTo(1.385, 9)
      expect((await resolveRobotDescription(arm.description))?.text).toContain('sample_arm')
      await resolveRobotDescription({ source: 'acme', id: 'rover', format: 'urdf' })
      expect(asked).toEqual(['acme'])
      configureRobotDescriptions(() => null, { sources: ['acme', 'pascal'] })
      expect(footprint()?.dimensions).toEqual([0.6, 1, 0.6])
    } finally {
      restore()
    }
  })
})
