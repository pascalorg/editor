import { expect, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import { sceneRegistry, useLiveNodeOverrides, useLiveTransforms } from '@pascal-app/core'
import * as THREE from 'three'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { LayerPassIndex } from '../../../lib/layer-pass'
import { SCENE_LAYER } from '../../../lib/layers'
import { publishPerfBatchStats, readPerfBatchStats } from '../../../lib/perf-panel-store'
import useViewer from '../../../store/use-viewer'
import { countGeometryReads, culled, isolateCullTests } from './__tests__/cull-scene.fixture'
import { walkFixture } from './__tests__/walk-scene.fixture'

isolateCullTests()

test('Walk turns reuse eligible and rejected metrics until a tracked edit or explicit drift check', () => {
  const f = walkFixture()
  const chair = countGeometryReads(f.chair.id)
  const facade = countGeometryReads(f.keep[0]!.id)
  const tick = () => f.controller.update(f.camera, f.nodes)
  const stats = readPerfBatchStats()
  try {
    tick()
    tick()
    const warm = [chair(), facade()]
    expect(Math.min(...warm)).toBeGreaterThan(0)
    publishPerfBatchStats({ ...stats })
    for (let i = 0; i < 60; i++) {
      f.camera.position.x += 0.001
      f.camera.rotation.y += 0.001
      tick()
    }
    expect([chair(), facade()]).toEqual(warm)
    useViewer.getState().bumpGeometryRevision()
    tick()
    expect(chair()).toBeGreaterThan(warm[0]!)
    expect(facade()).toBeGreaterThan(warm[1]!)
    const loaded = chair()
    publishPerfBatchStats({ items: stats.items + 1 })
    tick()
    expect(chair()).toBeGreaterThan(loaded)
    expect(f.controller.hasStructureDrift(f.nodes)).toBe(false)
    const mesh = sceneRegistry.nodes.get(f.chair.id)!
    mesh.scale.setScalar(30)
    expect(f.controller.hasStructureDrift(f.nodes)).toBe(true)
    tick()
    expect(culled(f.chair)).toEqual([false])
    expect(f.controller.hasStructureDrift(f.nodes)).toBe(false)
  } finally {
    publishPerfBatchStats(stats)
    f.dispose()
  }
})

test('layout, preview transform and override changes invalidate cached Walk bounds', () => {
  const f = walkFixture()
  const index = new LayerPassIndex(f.scene, [SCENE_LAYER])
  const reads = countGeometryReads(f.chair.id)
  const tick = () => f.controller.update(f.camera, f.nodes)
  try {
    tick()
    tick()
    let last = reads()
    const expectRefresh = () => {
      tick()
      expect(reads()).toBeGreaterThan(last)
      last = reads()
    }
    f.scene.add(new THREE.Group())
    expectRefresh()
    useLiveTransforms.getState().set(f.upper.id, { position: [0, 14, 0], rotation: 0 })
    expectRefresh()
    useLiveNodeOverrides.getState().set(f.upper.id, { height: 5 })
    expectRefresh()
    useLiveNodeOverrides.getState().clear(f.upper.id)
    expectRefresh()
  } finally {
    useLiveNodeOverrides.getState().clear(f.upper.id)
    useLiveTransforms.getState().clear(f.upper.id)
    f.dispose()
    index.dispose()
  }
})

test('Orbit reuses room and roof queries during drag even when unrelated layer masks change', () => {
  const f = walkFixture()
  const unrelated = new THREE.Group()
  f.scene.add(unrelated)
  const index = new LayerPassIndex(f.scene, [SCENE_LAYER])
  const distance = spyOn(core, 'distanceToBoundary')
  const contains = spyOn(core, 'containsPoint')
  useViewer.setState({ walkthroughMode: false, cameraDragging: true })
  daylightUniforms.cameraOutside.value = 1
  const tick = () => f.controller.update(f.camera, f.nodes)
  try {
    tick()
    expect(distance.mock.calls.length).toBeGreaterThan(0)
    expect(contains.mock.calls.length).toBeGreaterThan(0)
    distance.mockClear()
    contains.mockClear()
    for (let i = 0; i < 60; i++) {
      f.camera.position.x += 0.1
      f.camera.rotation.y += 0.01
      unrelated.layers.toggle(SCENE_LAYER)
      tick()
    }
    expect(distance).toHaveBeenCalledTimes(0)
    expect(contains).toHaveBeenCalledTimes(0)
    sceneRegistry.nodes.get(f.chair.id)!.position.x = 0.25
    tick()
    expect(distance.mock.calls.length).toBeGreaterThan(0)
  } finally {
    distance.mockRestore()
    contains.mockRestore()
    index.dispose()
    f.dispose()
  }
})
