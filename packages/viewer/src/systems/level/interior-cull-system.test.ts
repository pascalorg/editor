import { expect, test } from 'bun:test'
import { emitter, sceneRegistry, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import * as THREE from 'three'
import { daylightUniforms, setActiveDaylightAtmosphere } from '../../lib/daylight/runtime'
import { SCENE_LAYER } from '../../lib/layers'
import { acquireLod0Lock } from '../../lib/visual-lod'
import useViewer from '../../store/use-viewer'
import {
  countGeometryReads,
  culled,
  hiddenOf,
  isolateCullTests,
  makeItem,
  mountItem,
  ROOM_LEVEL,
  roofedRoom,
} from './interior-cull/__tests__/cull-scene.fixture'
import { walkFixture } from './interior-cull/__tests__/walk-scene.fixture'
import { InteriorCullSystem } from './interior-cull-system'

isolateCullTests()

test('from outdoors by daylight, a still camera follows what loads, moves, locks or lets it indoors', async () => {
  const loading = makeItem('item_loading', ROOM_LEVEL, [1, 1, 1], { position: [0, 1, 0] })
  const chair = makeItem('item_chair', ROOM_LEVEL, [1, 1, 1], { position: [0, 1, 0] })
  useScene.setState({ nodes: roofedRoom(10, loading, chair) })
  useViewer.setState({ shading: 'daylight' as never })
  const level = new THREE.Group()
  sceneRegistry.nodes.set(ROOM_LEVEL, level)
  const { group } = mountItem(loading, level)
  const { mesh } = mountItem(chair, level)
  const camera = new THREE.PerspectiveCamera()
  camera.position.z = 120
  const renderer = await create(createElement(InteriorCullSystem), { camera })
  const hidden = async (frames = 1) => {
    await renderer.advanceFrames(frames, 1 / 60)
    return culled(loading, chair)
  }
  try {
    expect(await hidden(3)).toEqual([false, false])
    setActiveDaylightAtmosphere({ skyRadiance: () => null } as never)
    // The first frame only proposes. The second confirms.
    expect(await hidden()).toEqual([false, false])
    expect(await hidden()).toEqual([true, true])

    group.add(new THREE.Mesh(new THREE.BoxGeometry(12, 1, 1), new THREE.MeshStandardMaterial()))
    expect(await hidden()).toEqual([false, true])

    // An export takes the lock and draws without another frame in between.
    const release = await acquireLod0Lock()
    expect(culled(chair)).toEqual([false])
    expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    release()
    expect(await hidden()).toEqual([false, false])
    expect(await hidden()).toEqual([false, true])

    daylightUniforms.cameraOutside.value = 0
    expect(await hidden()).toEqual([false, false])
    daylightUniforms.cameraOutside.value = 1
    expect(await hidden(2)).toEqual([false, true])

    level.position.z = 100
    expect(await hidden()).toEqual([false, false])
    expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
  } finally {
    await renderer.unmount()
  }
})

test('dragging skips the safety scan and consecutive idle frames share one inspection', async () => {
  const f = walkFixture()
  const reads = countGeometryReads(f.chair.id)
  useViewer.setState({ cameraDragging: true })
  const renderer = await create(createElement(InteriorCullSystem), { camera: f.camera })
  try {
    await renderer.advanceFrames(3, 1 / 60)
    const warm = reads()
    expect(warm).toBeGreaterThan(0)
    await renderer.advanceFrames(12, 1 / 60)
    expect(reads()).toBe(warm)
    useViewer.setState({ cameraDragging: false })
    await renderer.advanceFrames(1, 1 / 60)
    const inspected = reads()
    expect(inspected).toBeGreaterThan(warm)
    await renderer.advanceFrames(12, 1 / 60)
    expect(reads()).toBe(inspected)
  } finally {
    await renderer.unmount()
    f.dispose()
  }
})

test('mounted Walk uses the open lobby graph without daylight and restores during a capture session', async () => {
  const f = walkFixture()
  daylightUniforms.cameraOutside.value = 1
  const renderer = await create(createElement(InteriorCullSystem), { camera: f.camera })
  const session = (active: boolean) =>
    emitter.emit('camera-controls:capture-session', { owner: 'walk-test', active })
  try {
    await renderer.advanceFrames(2, 1 / 60)
    expect(culled(f.chair)).toEqual([true])
    expect(hiddenOf(f.keep)).toEqual([])
    session(true)
    await renderer.advanceFrames(1, 1 / 60)
    expect(culled(f.chair)).toEqual([false])
    session(false)
    await renderer.advanceFrames(2, 1 / 60)
    expect(culled(f.chair)).toEqual([true])
  } finally {
    session(false)
    await renderer.unmount()
    f.dispose()
  }
})
