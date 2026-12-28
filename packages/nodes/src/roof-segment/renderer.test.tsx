import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { LIVE_ROOF_REBUILD_MS, RoofSystem, useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { BufferGeometry, Group, Mesh, MeshStandardMaterial } from 'three'
import RoofSegmentRenderer from './renderer'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}

let oldNodes: ReturnType<typeof useScene.getState>['nodes']
beforeEach(() => {
  oldNodes = useScene.getState().nodes
})
afterEach(() => {
  useScene.setState({ nodes: oldNodes })
})

test('a painted segment whose renderer mounts after the scene-load pass still builds, unknown preset included', async () => {
  const level = LevelNode.parse({ id: 'level_roof-paint', height: 3 })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_roof-paint',
    roofType: 'gable',
    width: 8,
    depth: 6,
    pitch: 28,
    materialPreset: 'asphalt-shingle-grey',
    topMaterial: { properties: { color: '#5d6164' } },
    parentId: 'roof_roof-paint',
  })
  const roof = RoofNode.parse({
    id: 'roof_roof-paint',
    materialPreset: 'asphalt-shingle-grey',
    children: [segment.id],
    parentId: level.id,
  })
  useScene.setState({
    nodes: { [level.id]: level, [roof.id]: roof, [segment.id]: segment } as Record<
      AnyNodeId,
      AnyNode
    >,
    rootNodeIds: [level.id],
  })
  useScene.getState().markDirty(segment.id)

  // The roof system consumes the load-time dirty mark before the lazily
  // loaded segment renderer has registered its mesh.
  const renderer = await create(<RoofSystem />)
  const oldTextures = useViewer.getState().textures
  try {
    await renderer.advanceFrames(2, 1 / 60)
    await act(async () => {
      await renderer.update(
        <>
          <RoofSystem />
          <RoofSegmentRenderer node={segment} />
        </>,
      )
    })
    await renderer.advanceFrames(2, 1 / 60)
    const mesh = sceneRegistry.nodes.get(segment.id) as Mesh
    expect(mesh.geometry.userData.placeholder).toBeUndefined()
    expect(mesh.geometry.getAttribute('position').count).toBeGreaterThan(3)
    const geometry = mesh.geometry
    await act(async () => {
      useViewer.setState({ textures: false })
    })
    expect((mesh.material as MeshStandardMaterial[])[3]!.color.getHexString()).toBe('5d6164')
    expect(mesh.geometry).toBe(geometry)
  } finally {
    await renderer.unmount()
    useViewer.setState({ textures: oldTextures })
  }
})

test('a failed roof rebuild keeps the last valid mesh and recovers after retry', async () => {
  const { nodeRegistry, registerNode, SkylightNode } = await import('@pascal-app/core')
  const { useGeometryStatus } = await import('@pascal-app/viewer')
  const previous = useScene.getState()
  const restoreRegistry = nodeRegistry._snapshot()
  let fail = false
  registerNode({
    kind: 'skylight',
    elementBase: true,
    schemaVersion: 3,
    schema: SkylightNode,
    capabilities: {
      roofAccessory: {
        buildCut: () => {
          if (fail) throw new Error('Cut geometry unavailable')
          return null
        },
      },
    },
  })
  const roof = RoofNode.parse({ id: 'roof_recovery', children: ['rseg_recovery'] })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_recovery',
    parentId: roof.id,
    children: ['skylight_recovery'],
  })
  const skylight = SkylightNode.parse({
    id: 'skylight_recovery',
    parentId: segment.id,
    roofSegmentId: segment.id,
  })
  useScene.setState({
    nodes: { [roof.id]: roof, [segment.id]: segment, [skylight.id]: skylight },
    rootNodeIds: [roof.id],
    dirtyNodes: new Set([segment.id]),
  })
  const renderer = await create(
    <>
      <RoofSystem />
      <RoofSegmentRenderer node={segment} />
    </>,
  )
  try {
    await renderer.advanceFrames(2, 1 / 60)
    const mesh = sceneRegistry.nodes.get(segment.id) as Mesh
    const validGeometry = mesh.geometry
    expect(validGeometry.getAttribute('position').count).toBeGreaterThan(3)
    const stored = useScene.getState().nodes[segment.id]
    fail = true
    useScene.getState().markDirty(segment.id)
    await renderer.advanceFrames(1, 1 / 60)
    expect(mesh.geometry).toBe(validGeometry)
    expect(useGeometryStatus.getState().failures.has(segment.id)).toBe(true)
    expect(useScene.getState().nodes[segment.id]).toBe(stored)
    fail = false
    useScene.getState().markDirty(segment.id)
    await renderer.advanceFrames(1, 1 / 60)
    expect(mesh.geometry).not.toBe(validGeometry)
    expect(useGeometryStatus.getState().failures.has(segment.id)).toBe(false)
  } finally {
    await renderer.unmount()
    restoreRegistry()
    useScene.setState(previous)
  }
})

test('a dragged trim rebuilds its roof at a pace, its last step always, and a release at once', async () => {
  const previous = useScene.getState()
  const roof = RoofNode.parse({ id: 'roof_paced', children: ['rseg_paced'] })
  const segment = RoofSegmentNode.parse({ id: 'rseg_paced', parentId: roof.id, width: 8, depth: 6 })
  const group = new Group()
  const merged = new Mesh(new BufferGeometry(), new MeshStandardMaterial())
  merged.name = 'merged-roof'
  const wrapper = new Group()
  wrapper.name = 'segments-wrapper'
  wrapper.visible = false
  const plane = new Mesh(new BufferGeometry())
  wrapper.add(plane)
  group.add(merged, wrapper)
  sceneRegistry.nodes.set(roof.id, group)
  sceneRegistry.nodes.set(segment.id, plane)
  useScene.setState({
    nodes: { [roof.id]: roof, [segment.id]: segment } as never,
    rootNodeIds: [roof.id],
    dirtyNodes: new Set([segment.id]),
  })
  let now = 10_000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const renderer = await create(<RoofSystem />)
  const frame = async (ms: number) => {
    now += ms
    await renderer.advanceFrames(1, ms / 1000)
  }
  const left = () => {
    merged.geometry.computeBoundingBox()
    return merged.geometry.boundingBox!.min.x
  }
  const trimmed = (value: number) => ({ ...segment.trim!, left: value })
  try {
    await frame(16)
    await frame(16)
    const whole = left()
    const built = new Set([merged.geometry])
    // Half a second of dragging, a frame each 16 ms.
    for (let step = 1; step <= 29; step++) {
      useLiveNodeOverrides.getState().set(segment.id, { trim: trimmed(step / 16) })
      useScene.getState().markDirty(segment.id)
      await frame(16)
      built.add(merged.geometry)
    }
    const rebuilds = built.size - 1
    expect(rebuilds).toBeGreaterThanOrEqual(5)
    expect(rebuilds).toBeLessThanOrEqual(Math.ceil((29 * 16) / LIVE_ROOF_REBUILD_MS) + 1)
    // Held still, the last step is built.
    await frame(LIVE_ROOF_REBUILD_MS)
    expect(left()).toBeCloseTo(-4 + 29 / 16)
    expect(left()).toBeGreaterThan(whole + 1)

    useLiveNodeOverrides.getState().set(segment.id, { trim: trimmed(2.5) })
    useScene.getState().markDirty(segment.id)
    await frame(16)
    expect(left()).toBeCloseTo(-4 + 29 / 16)
    // Let go in the same breath: no wait for the pace.
    useScene.setState({
      nodes: { [roof.id]: roof, [segment.id]: { ...segment, trim: trimmed(2.5) } } as never,
    })
    useLiveNodeOverrides.getState().clear(segment.id)
    useScene.getState().markDirty(segment.id)
    await frame(1)
    expect(left()).toBeCloseTo(-1.5)
  } finally {
    clock.mockRestore()
    await renderer.unmount()
    sceneRegistry.nodes.delete(roof.id)
    sceneRegistry.nodes.delete(segment.id)
    useLiveNodeOverrides.getState().clearAll()
    useScene.setState(previous)
  }
})
