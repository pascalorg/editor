import { expect, test } from 'bun:test'
import { emitter, sceneRegistry } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import * as THREE from 'three'
import { LightsNode, MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { ViewerEngineContext } from '../../../components/viewer/viewer-island'
import { daylightUniforms } from '../../../lib/daylight/runtime'
import { applyIsolation, clearIsolation } from '../../../lib/isolation'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../../lib/layers'
import { acquireLod0Lock } from '../../../lib/visual-lod'
import useViewer from '../../../store/use-viewer'
import { InteriorCullSystem } from '../interior-cull-system'
import {
  culled,
  cutAbove,
  hiddenOf,
  isolateCullTests,
  makeItem,
} from './__tests__/cull-scene.fixture'
import { walkFixture } from './__tests__/walk-scene.fixture'
import { hasDistanceCulledNodes, withDistanceCullSuspended } from './suspension'

isolateCullTests()

test('Walk streams opaque enclosed props by measured world extent and immediately releases lost proofs', () => {
  const f = walkFixture()
  const { camera, controller, nodes, keep, chair, upper } = f
  const shared = new THREE.MeshStandardMaterial()
  const micro = sceneRegistry.nodes.get(chair.id)! as THREE.Mesh
  for (const item of [chair, ...keep]) {
    const mesh = sceneRegistry.nodes.get(item.id)! as THREE.Mesh
    mesh.material = shared
  }
  const add = (name: string, extent: number) => {
    const item = makeItem(`item_${name}`, upper.id, [0.5, 0.5, 0.5], { position: [0, 0.5, 0] })
    const mesh = new THREE.Mesh(micro.geometry, shared)
    mesh.position.copy(micro.position)
    mesh.scale.x = extent / 0.5
    mesh.userData.nodeId = item.id
    micro.parent!.add(mesh)
    nodes[item.id] = item
    upper.children.push(item.id)
    sceneRegistry.nodes.set(item.id, mesh)
    sceneRegistry.byType.item!.add(item.id)
    return { item, mesh }
  }
  const furniture = add('furniture', 0.65)
  furniture.mesh.geometry = new THREE.BoxGeometry(0.65, 0.5, 0.5)
  furniture.mesh.scale.x = 1
  const clutter = add('clutter', 0.5)
  clutter.item.asset.category = 'clutter'
  const large = add('large', 3.5)
  const oversized = add('oversized', 3.51)
  const glass = add('glass', 0.4)
  glass.mesh.userData.slotId = 'glass'
  const across = add('transversal', 0.5)
  Object.assign(across.item, { transversal: true })
  const wall = add('wall', 0.5)
  wall.item.metadata = { role: 'wall' }
  const overhang = add('overhang', 0.5)
  overhang.mesh.geometry = new THREE.BoxGeometry(0.5, 0.5, 0.5).translate(-10, 0, 0)
  const above = add('above', 0.5)
  above.mesh.position.y = 5
  const foreground = add('foreground', 0.5)
  const tick = (z: number, radiusScale = 1, captureActive = false) => {
    camera.position.set(0, 14.5, z)
    camera.lookAt(0, 14.5, 0)
    controller.update(camera, nodes, useViewer.getState(), { radiusScale, captureActive })
  }
  try {
    tick(8)
    expect(hasDistanceCulledNodes()).toBe(false)
    tick(20)
    expect(culled(chair, clutter.item)).toEqual([true, true])
    expect(micro.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
    expect(culled(furniture.item)).toEqual([false])
    foreground.mesh.position.z = 49
    tick(50)
    expect(culled(furniture.item, large.item)).toEqual([true, true])
    const kept = [oversized, across, overhang, above, wall, glass, foreground]
    expect(hiddenOf([...keep, ...kept.map(({ item }) => item)])).toEqual([])
    tick(44.9)
    expect(culled(furniture.item)).toEqual([false])
    tick(44.9, 0.8)
    expect(culled(furniture.item)).toEqual([true])
    tick(17.9)
    expect(culled(chair)).toEqual([false])
    tick(50, 1, true)
    expect(hasDistanceCulledNodes()).toBe(false)
    tick(50)
    expect(culled(chair)).toEqual([true])
    useViewer.setState({
      hoveredId: chair.id,
      selection: { ...useViewer.getState().selection, selectedIds: [furniture.item.id] },
    })
    tick(50)
    expect(culled(chair, furniture.item)).toEqual([false, false])
    large.mesh.material = new THREE.MeshStandardMaterial({ transparent: true })
    expect(controller.hasStructureDrift(nodes)).toBe(true)
    tick(50)
    expect(culled(large.item)).toEqual([false])
    large.mesh.material.dispose()
    expect(micro.material).toBe(shared)
  } finally {
    f.dispose()
    furniture.mesh.geometry.dispose()
    overhang.mesh.geometry.dispose()
    shared.dispose()
  }
})

/** Read the real shader's shared uniforms once, then observe them across island frames. */
function ringBindings(mesh: THREE.Mesh<THREE.BoxGeometry, MeshStandardNodeMaterial>) {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  const camera = new THREE.PerspectiveCamera()
  const scene = new THREE.Scene()
  const lights = new LightsNode()
  let draw = mesh.material
  Object.assign(renderer, {
    _bindings: { getSharedBindGroup: (g: unknown) => g },
    _handleObjectFunction: (_: THREE.Mesh, material: MeshStandardNodeMaterial) => {
      draw = material
    },
  })
  const current = () => {
    renderer.renderObject(mesh, scene, camera, mesh.geometry, mesh.material, null, lights)
    return draw
  }
  const active = current()
  const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
  Object.assign(builder, { camera, scene, material: active })
  builder.context.material = active
  builder.build()
  const value = (name: string) =>
    builder.uniforms.fragment.find((u: { name: string }) => u.name === name).value
  return {
    active,
    current,
    eye: value('uRingCameraPos') as THREE.Vector3,
    band: value('uRingFadeParams') as THREE.Vector4,
  }
}

test('the open cutaway draws the Walk material with zero fade and no holds on the selected floor', () => {
  const f = walkFixture()
  const mesh = sceneRegistry.nodes.get(f.chair.id)! as THREE.Mesh<
    THREE.BoxGeometry,
    MeshStandardNodeMaterial
  >
  const material = new MeshStandardNodeMaterial()
  mesh.material = material
  const tick = () => f.controller.update(f.camera, f.nodes)
  try {
    daylightUniforms.cameraOutside.value = 1
    f.camera.position.set(0, 40, 120)
    f.camera.lookAt(0, 14.5, 0)
    useViewer.setState({
      walkthroughMode: false,
      ...cutAbove(f.upper.id),
    })
    tick()
    tick()
    const { active, current, band } = ringBindings(mesh)
    expect(active).not.toBe(material)
    expect(band.w).toBe(0)
    expect(culled(f.chair)).toEqual([false])
    expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    useViewer.setState({ walkthroughMode: true, hideLevelsAboveSelection: false })
    tick()
    expect(current()).toBe(active)
    expect(band.w).toBe(1)
    expect(mesh.material).toBe(material)
  } finally {
    f.dispose()
    material.dispose()
  }
})

test('mounted Walk updates the compiled fade on slow motion, stationary DRS, probes and capture locks', async () => {
  const f = walkFixture()
  const mesh = sceneRegistry.nodes.get(f.chair.id)! as THREE.Mesh<
    THREE.BoxGeometry,
    MeshStandardNodeMaterial
  >
  const material = new MeshStandardNodeMaterial()
  mesh.material = material
  const engine = { dynamicResolution: { effectiveScale: 1 }, viewRequest: { capture: false } }
  const { camera } = f
  camera.position.set(0, 14.5, 15)
  camera.lookAt(0, 14.5, 0)
  const renderer = await create(
    createElement(
      ViewerEngineContext.Provider,
      { value: engine as never },
      createElement(InteriorCullSystem),
    ),
    { camera },
  )
  const frame = () => renderer.advanceFrames(1, 1 / 60)
  const disabled = new THREE.Vector4(0, 0, 0, 0)
  try {
    await frame()
    const { active, current, eye, band } = ringBindings(mesh)
    const key = active.customProgramCacheKey()
    const version = material.version
    expect(active).not.toBe(material)
    expect(band.toArray()).toEqual([13, 18, 0.2, 1])
    camera.position.z += 0.02
    await frame()
    expect(eye).toEqual(camera.position)
    expect(hasDistanceCulledNodes()).toBe(false)
    expect(() =>
      withDistanceCullSuspended(() => {
        expect(band).toEqual(disabled)
        withDistanceCullSuspended(() => expect(band).toEqual(disabled))
        throw new Error('probe')
      }),
    ).toThrow('probe')
    expect(band.toArray()).toEqual([13, 18, 0.2, 1])
    engine.dynamicResolution.effectiveScale = 0.75
    await frame()
    expect(band.toArray()).toEqual([9.75, 13.5, 1 / 3.75, 1])
    expect(culled(f.chair)).toEqual([true])
    withDistanceCullSuspended(() => {
      expect(band).toEqual(disabled)
      expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    })
    expect(culled(f.chair)).toEqual([true])
    expect(band.w).toBe(1)
    engine.viewRequest.capture = true
    await frame()
    expect(band).toEqual(disabled)
    expect(culled(f.chair)).toEqual([false])
    engine.viewRequest.capture = false
    await frame()
    expect(band.w).toBe(1)
    for (const mode of [
      { wallMode: 'cutaway' },
      { levelMode: 'solo' },
      { levelMode: 'exploded' },
    ] as const) {
      useViewer.setState(mode)
      await frame()
      expect(band).toEqual(disabled)
      expect(culled(f.chair)).toEqual([false])
      useViewer.setState({ wallMode: 'up', levelMode: 'stacked' })
      await frame()
      expect(culled(f.chair)).toEqual([true])
    }
    applyIsolation([f.chair.id])
    await frame()
    expect(band).toEqual(disabled)
    expect(culled(f.chair)).toEqual([false])
    clearIsolation()
    await frame()
    emitter.emit('thumbnail:before-capture', undefined)
    expect(band).toEqual(disabled)
    expect(culled(f.chair)).toEqual([false])
    emitter.emit('thumbnail:after-capture', undefined)
    await frame()
    expect(band.w).toBe(1)
    const release = await acquireLod0Lock()
    try {
      expect(band).toEqual(disabled)
      expect(mesh.layers.isEnabled(SCENE_LAYER)).toBe(true)
    } finally {
      release()
    }
    for (let i = 0; i < 12; i++) {
      engine.dynamicResolution.effectiveScale = 0.65 + i / 40
      camera.position.z = 14 + i / 10
      await frame()
      expect(current()).toBe(active)
      expect(active.customProgramCacheKey()).toBe(key)
      expect(material.version).toBe(version)
      expect(material.alphaTestNode).toBeNull()
      expect(eye).toEqual(camera.position)
      expect(band.y).toBe(18 * engine.dynamicResolution.effectiveScale)
    }
    useViewer.setState({ hoveredId: f.chair.id })
    await frame()
    expect(current()).toBe(material)
  } finally {
    await renderer.unmount()
    f.dispose()
    material.dispose()
  }
})
