import { expect, spyOn, test } from 'bun:test'
import {
  AnimationClip,
  BatchedMesh,
  BoxGeometry,
  type BufferAttribute,
  Color,
  DataTexture,
  DirectionalLight,
  DynamicDrawUsage,
  FloatType,
  Group,
  InstancedMesh,
  type Material,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  RenderObjectRefreshType,
  type Scene,
  Texture,
  Vector2,
  Vector4,
  VideoTexture,
} from 'three'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import { NodeSampledTexture } from 'three/src/renderers/common/nodes/NodeSampledTexture.js'
import NodeSampler from 'three/src/renderers/common/nodes/NodeSampler.js'
import {
  ColorNodeUniform,
  NumberNodeUniform,
  Vector2NodeUniform,
  Vector4NodeUniform,
} from 'three/src/renderers/common/nodes/NodeUniform.js'
import NodeUniformsGroup from 'three/src/renderers/common/nodes/NodeUniformsGroup.js'
import {
  context,
  Fn,
  float,
  lights,
  OnAfterObjectUpdate,
  objectGroup,
  texture,
  uniform,
  vec3,
  velocity,
} from 'three/tsl'
import {
  type BundleGroup,
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  NodeUniform,
  Renderer,
  RenderTarget,
  type WebGPURenderer,
} from 'three/webgpu'
import {
  type EmitterHandle,
  manageEmitter,
  releaseEmitter,
  updateEmitter,
} from '../lib/daylight/emitter-table'
import { invalidateHistory } from '../lib/daylight/frame-history'
import { IndirectAOScenePass } from '../lib/daylight/indirect-ao'
import { setRingFadeTier } from '../lib/daylight/material-hooks'
import { GRID_LAYER, OVERLAY_LAYER, SHADOW_ONLY_LAYER, ZONE_LAYER } from '../lib/layers'
import { applyPomFinish } from '../lib/pbr-pom'
import { applyRingDitherToMaterial } from '../lib/ring-dither-fade'
import { fixture } from './__tests__/render-bundles-fixture'
import { RenderBundles, registerBundleBlocker } from './render-bundles'

// Use r187's actual frame dispatch, std140 packing and cloned sampler state.
// The backend stands in for GPU uploads and group replacement at addBundle.
function replayFixture() {
  const f = fixture()
  f.instances.visible = false
  const nodes = new NodeManager(f.renderer, f.renderer.backend)
  const uploads: object[] = []
  Object.assign(f.renderer, { _nodes: nodes, _currentRenderBundle: null })
  Object.assign(f.renderer.backend, { updateBinding: (buffer: object) => uploads.push(buffer) })
  const full: Mesh[] = []
  const skipped: Mesh[] = []
  const after: Mesh[] = []
  const common = uniform(1)
  const tint = uniform(new Color()).onObjectUpdate(({ object }) => object!.userData.tint)
  const uv = uniform(new Vector2()).onObjectUpdate(({ object }) => object!.userData.uv)
  const rect = uniform(new Vector4()).onObjectUpdate(({ object }) => object!.userData.rect)
  const fallback = new Texture()
  const map = texture(fallback).onObjectUpdate(({ object }) => object!.userData.map ?? fallback)
  const state = {
    updateNodes: [objectGroup, map, tint, uv, rect, velocity],
    updateBeforeNodes: [],
    updateAfterNodes: [velocity],
  }
  const instanceState = {
    ...state,
    updateAfterNodes: [OnAfterObjectUpdate(({ object }) => after.push(object as Mesh)), velocity],
  }
  function bindings() {
    const buffer = new NodeUniformsGroup('object', objectGroup)
    const color = new ColorNodeUniform(new NodeUniform('tint', 'color', tint))
    const offset = new Vector2NodeUniform(new NodeUniform('uv', 'vec2', uv))
    const region = new Vector4NodeUniform(new NodeUniform('rect', 'vec4', rect))
    const shared = new NumberNodeUniform(new NodeUniform('common', 'float', common))
    buffer.addUniform(color).addUniform(offset).addUniform(region).addUniform(shared)
    const sampler = new NodeSampler('map_sampler', map, objectGroup)
    const sampled = new NodeSampledTexture('map', map, objectGroup)
    const local = { name: 'object', bindings: [sampler, sampled, buffer], group: {} }
    return { local, buffer, color, offset, region, shared, sampler, sampled }
  }
  const packed = new Map<Mesh, ReturnType<typeof bindings>>()
  f.setBeforeAdd((bundle, draws) => {
    for (const draw of draws) {
      const { object } = draw
      const recording = !('bundle' in draw)
      if (recording) {
        const group = bindings()
        packed.set(object, group)
        const builder =
          object.userData.builder ?? (object instanceof InstancedMesh ? instanceState : state)
        Object.assign(draw, {
          bundle,
          camera: f.camera,
          material: object.material,
          getBindings: () => [group.local],
          getNodeBuilderState: () => builder,
        })
      } else {
        const result = nodes.needsRefresh(draw)
        if (result === RenderObjectRefreshType.NONE) {
          skipped.push(object)
          continue
        }
        expect(result).toBe(RenderObjectRefreshType.FULL)
        full.push(object)
      }
      nodes.updateForRender(draw)
      const { local, sampler, sampled, buffer } = packed.get(object)!
      const previous = sampled.texture
      sampler.update()
      sampled.update()
      if (previous !== sampled.texture) local.group = {}
      buffer.update()
      buffer.clearUpdateRanges()
      nodes.updateAfter(draw)
    }
  })
  function replay(direction = -1, passes = 1) {
    full.length = skipped.length = after.length = uploads.length = 0
    // Both beauty passes deliberately have the same frame id.
    nodes.nodeFrame.frameId++
    return f.frame(false, f.camera, direction, passes)
  }
  return {
    ...f,
    replay,
    full,
    skipped,
    after,
    uploads,
    state,
    instanceState,
    common,
    packed,
    fallback,
  }
}

test('one FULL leader per material and builder across recordings, even when replay order reverses', () => {
  const {
    floor,
    geometry,
    material,
    meshes,
    settle,
    replay,
    full,
    skipped,
    state,
    common,
    packed,
  } = replayFixture()
  const distant = Array.from({ length: 4 }, () => new Mesh(geometry, material))
  for (const mesh of distant) mesh.position.x = 64
  floor.add(...distant)
  const second = { ...state }
  meshes[1]!.userData.builder = meshes[2]!.userData.builder = second
  const other = new MeshStandardMaterial()
  meshes[3]!.material = meshes[4]!.material = other
  expect(settle().groups).toHaveLength(2)
  replay()
  expect(full).toEqual([distant[3]!, meshes[4]!, meshes[2]!])
  expect(skipped).toHaveLength(11)
  replay(1, 2)
  const leaders = [meshes[9]!, meshes[4]!, meshes[2]!]
  expect(full).toEqual([...leaders, ...leaders])
  expect(skipped).toHaveLength(22)
  common.value = 42
  replay()
  expect(full).toHaveLength(14)
  expect(skipped).toHaveLength(0)
  for (const { buffer, shared } of packed.values()) expect(buffer.buffer[shared.offset]).toBe(42)
  replay()
  expect(full).toHaveLength(3)
})

test('object color, vec2 and vec4 callbacks pack only the changed copies, including a changing leader', () => {
  const { settle, replay, meshes, packed, full, skipped, uploads } = replayFixture()
  for (const [i, mesh] of meshes.entries()) {
    mesh.userData.tint = new Color(i, 2, 3)
    mesh.userData.uv = new Vector2(i, 4)
    mesh.userData.rect = new Vector4(i, 5, 6, 7)
  }
  settle()
  const copy = meshes[2]!
  const leader = meshes[9]!
  leader.userData.tint.g = 99
  copy.userData.tint.setRGB(1, 0.25, 0.5)
  copy.userData.uv.set(0.5, 0.75)
  copy.userData.rect.set(8, 9, 10, 11)
  replay()
  expect(full).toEqual([leader])
  expect(skipped).toHaveLength(9)
  const { buffer, color, offset, region } = packed.get(copy)!
  expect(uploads).toEqual([buffer])
  expect(buffer.updateRanges).toHaveLength(0)
  expect([...buffer.buffer.slice(color.offset, color.offset + 3)]).toEqual([1, 0.25, 0.5])
  expect([...buffer.buffer.slice(offset.offset, offset.offset + 2)]).toEqual([0.5, 0.75])
  expect([...buffer.buffer.slice(region.offset, region.offset + 4)]).toEqual([8, 9, 10, 11])
  replay()
  expect(uploads).toHaveLength(0)
})

test('TextureNode selection checks sampler and sampled texture before skipping or re-encoding', () => {
  const { settle, replay, meshes, packed, full, skipped, fallback } = replayFixture()
  const copy = meshes[2]!
  const replacement = new Texture()
  settle()
  copy.userData.map = replacement
  const result = replay()
  expect(full).toEqual([meshes[9]!, copy])
  expect(skipped).toHaveLength(8)
  expect(result.encoded).toHaveLength(10)
  const { sampled, sampler } = packed.get(copy)!
  expect(sampled.texture).toBe(replacement)
  expect(sampler.texture).toBe(replacement)
  replay()
  expect(replay().encoded).toHaveLength(0)
  expect(skipped).toContain(copy)
  replacement.needsUpdate = true
  replay()
  expect(full).toEqual([meshes[9]!, copy])
  expect(sampled.version).toBe(replacement.version)
  sampled.texture = fallback
  replay()
  expect(full).toContain(copy)
  expect(sampled.texture).toBe(replacement)
  replay()
  sampler.texture = fallback
  replay()
  expect(full).toContain(copy)
  expect(sampler.texture).toBe(replacement)
})

test('instance velocity afterObject runs once for both FULL and NONE, ordinary events stay FULL', () => {
  const { floor, meshes, geometry, material, settle, replay, full, skipped, after, instanceState } =
    replayFixture()
  const pages = Array.from({ length: 4 }, () => new InstancedMesh(geometry, material, 3))
  floor.add(...pages)
  for (const mesh of meshes.slice(0, 2)) mesh.userData.builder = instanceState
  settle()
  replay()
  expect(full).toEqual([pages[3]!, meshes[9]!, meshes[1]!, meshes[0]!])
  expect(skipped).toContain(pages[1]!)
  expect(after).toEqual([...pages.reverse(), meshes[1]!, meshes[0]!])
})

test('an off-screen recording misses a common change and returns FULL before skipping again', () => {
  const { floor, geometry, material, settle, replay, common, full, clipped, packed, camera } =
    replayFixture()
  const distant = Array.from({ length: 4 }, () => new Mesh(geometry, material))
  for (const mesh of distant) mesh.position.set(64, 0, -5)
  floor.add(...distant)
  camera.updateMatrixWorld()
  settle()
  replay(1)
  for (const mesh of distant) clipped.add(mesh)
  common.value = 7
  expect(replay(1).groups).toHaveLength(1)
  replay(1)
  expect(full).toHaveLength(1)
  const { buffer, shared } = packed.get(distant[0]!)!
  expect(buffer.buffer[shared.offset]).toBe(1)
  clipped.clear()
  expect(replay(1).groups).toHaveLength(2)
  expect(full).toHaveLength(5)
  expect(buffer.buffer[shared.offset]).toBe(7)
  replay(1)
  expect(full).toHaveLength(1)
})

test('WebGL and incomplete backends never install bundle hooks', () => {
  for (const backend of [{}, { beginBundle() {} }]) {
    expect(RenderBundles.create({ backend } as WebGPURenderer)).toBeUndefined()
  }
})

test('warm visible leaves are borrowed in depth order without reparenting or disturbing native passes', () => {
  const { floor, instances, meshes, frame, settle, camera } = fixture()
  expect(frame().native).toHaveLength(11)
  expect(frame().native).toHaveLength(11)
  const { group, members, native } = settle()
  expect(group?.static).toBe(false)
  expect(group?.children).toHaveLength(0)
  expect(members[0]).toBe(instances)
  expect(members).toHaveLength(11)
  expect(native).toHaveLength(0)
  expect(instances.parent).toBe(floor)
  camera.position.x++
  expect(frame().group).toBe(group)
  expect(frame(false, new PerspectiveCamera()).native).toHaveLength(11)
  meshes[2]!.visible = false
  expect(frame().native).toHaveLength(10)
  expect(settle().members).not.toContain(meshes[2])
  expect(floor.children).toHaveLength(11)
})

test('changes to shared inputs, pass size, geometry, and instance slots force a fresh warmup', () => {
  const { floor, material, geometry, instances, frame, settle, domElement } = fixture()
  material.map = new Texture()
  for (const change of [
    () => floor.position.x++,
    () => (material.color.r *= 0.5),
    () => material.map!.offset.x++,
    () => material.map!.dispose(),
    () => geometry.setDrawRange(0, 12),
    () => (geometry.attributes.position!.needsUpdate = true),
    () => instances.count--,
    () => (instances.instanceMatrix.needsUpdate = true),
    () => domElement.width++,
    () => geometry.dispose(),
  ]) {
    const group = settle().group!
    const version = group.version
    change()
    expect(frame().native).toHaveLength(11)
    expect(group.version).toBeGreaterThan(version)
  }
  const position = geometry.attributes.position as BufferAttribute
  position.setUsage(DynamicDrawUsage)
  expect(settle().members).toHaveLength(0)
})

test('normalized displacement needs fresh projection, stable bounds and a settled texture', () => {
  const { floor, meshes, geometry, material, instances, settle, frame, clipped, bundles } =
    fixture()
  const height = new DataTexture(new Uint8Array(4), 1, 1)
  const surface = new MeshStandardMaterial({
    displacementMap: height,
    displacementScale: -0.5,
    displacementBias: 0.125,
  })
  const displaced = meshes[2]!
  displaced.position.set(12, 0, -4)
  displaced.material = surface
  const floating = new Mesh(
    geometry,
    new MeshStandardMaterial({
      displacementMap: new DataTexture(new Float32Array(4), 1, 1, undefined, FloatType),
    }),
  )
  instances.material = surface
  floor.add(floating)
  expect(settle().native).toEqual([instances, floating])
  expect(bundles.diagnostics.geometryRejected).toBe(2)
  for (const change of [
    () => surface.displacementScale++,
    () => surface.displacementBias++,
    () => (height.needsUpdate = true),
    () => height.dispose(),
  ]) {
    change()
    expect(frame().members).toHaveLength(0)
    expect(settle().members).toContain(displaced)
  }
  clipped.add(displaced)
  expect(frame().members).toHaveLength(0)
  expect(settle().members).not.toContain(displaced)
  clipped.clear()
  expect(frame().native).toContain(displaced)
  expect(frame().native).toContain(displaced)
  expect(frame().members).toContain(displaced)
  instances.material = material
  height.userData.pendingLoad = true
  expect(settle().native).toEqual([displaced, floating])
})

test('camera-dependent batches, custom draws, animated branches and non-opaque surfaces stay native', () => {
  const { floor, geometry, material, meshes, settle } = fixture()
  const batch = new BatchedMesh(1, 32, 36, material)
  const glass = new Mesh(geometry, new MeshPhysicalMaterial({ transmission: 0.9 }))
  const blend = new Mesh(geometry, new MeshBasicMaterial({ transparent: true }))
  const custom = meshes[0]!
  custom.onBeforeRender = () => {}
  meshes[1]!.userData.dynamicPart = true
  floor.add(batch, glass, blend)
  const frame = settle()
  expect(frame.members).toHaveLength(9)
  expect(frame.native).toEqual([custom, meshes[1]!, batch, glass, blend])
  floor.userData.itemHasAnimations = true
  expect(settle().members).toHaveLength(0)
  batch.dispose()
})

test('editor and capture bypass clear cached submissions and failure restores renderer hooks', () => {
  const { frame, settle, scene, renderer, camera, pipeline, bundles } = fixture()
  expect(settle().members).toHaveLength(11)
  const unregister = registerBundleBlocker(scene, () => true)
  expect(frame().native).toHaveLength(11)
  unregister()
  expect(frame().members).toHaveLength(0)
  expect(settle().members).toHaveLength(11)
  expect(frame(true).members).toHaveLength(0)
  expect(frame().members).toHaveLength(0)
  const before = pipeline.finishRenderList
  const refresh = () => 1
  const nodes = { needsRefresh: refresh }
  Object.assign(renderer, { _nodes: nodes })
  bundles.begin(renderer, scene, camera, false)
  expect(pipeline.finishRenderList).not.toBe(before)
  expect(nodes.needsRefresh).not.toBe(refresh)
  bundles.end(false)
  expect(nodes.needsRefresh).toBe(refresh)
  expect(pipeline.finishRenderList).toBe(before)
  expect(frame().native).toHaveLength(11)
})

test('beauty MRT retains a native floor draw for AO history, normal-only passes remain independent', () => {
  const { setMrt, settle, frame, meshes, instances, renderer } = fixture()
  setMrt('normal')
  expect(settle().native).toHaveLength(11)
  setMrt('output')
  renderer.transparent = false
  expect(settle().native).toHaveLength(11)
  renderer.transparent = true
  const result = settle()
  expect(result.native).toEqual([meshes[0]!])
  expect(result.members).toHaveLength(10)
  expect(result.members).toContain(instances)
  expect(frame().native).toEqual(result.native)
  for (const mesh of [...meshes, instances]) mesh.visible = false
  expect(frame().members).toHaveLength(0)
})

test('node materials and linked leaves share a cell across wrappers, with camera and history changes', () => {
  const { floor, meshes, instances, camera, settle, frame, bundles, setMrt } = fixture()
  floor.userData.kind = 'level'
  const materials = [
    new MeshStandardNodeMaterial(),
    new MeshPhysicalNodeMaterial(),
    new MeshLambertNodeMaterial(),
  ]
  for (const [i, mesh] of meshes.entries()) {
    const wrapper = new Group()
    wrapper.userData.linkedVisual = true
    floor.add(wrapper)
    wrapper.add(mesh)
    mesh.layers.enable(SHADOW_ONLY_LAYER)
    mesh.material = materials[i % 3]!
  }
  setMrt('output')
  frame()
  frame()
  const warm = frame()
  expect(warm.native).toEqual([instances])
  expect(bundles.stats).toEqual({ groups: 1, bundledDraws: 10, replayedGroups: 0 })
  for (const reason of ['lighting', 'rooms', 'projection', 'cut', 'content']) {
    camera.position.x += 0.25
    camera.updateMatrixWorld()
    camera.projectionMatrix.elements[8] += 0.001
    invalidateHistory(camera, reason)
    expect(frame().group).toBe(warm.group)
    expect(bundles.stats).toEqual({ groups: 1, bundledDraws: 10, replayedGroups: 1 })
  }
  meshes[1]!.parent!.userData.editing = true
  expect(frame().members).toHaveLength(0)
  expect(settle().native).toEqual([instances, meshes[1]!])
  floor.animations.push(new AnimationClip())
  expect(settle().members).toHaveLength(0)
  expect(bundles.stats.skippedReason).toBe('no-stable-cell')
})

test('visibility changes invalidate only the affected spatial cell and structural owner', () => {
  const { floor, geometry, material, scene, settle, frame, bundles } = fixture()
  const building = new Group()
  scene.add(building)
  building.add(floor)
  floor.userData.kind = 'level'
  const linked = new Group()
  linked.userData.linkedLevelProxy = true
  linked.position.y = 24 // Keep the independent visibility case in a separate band.
  building.add(linked)
  const far: Mesh[] = []
  for (let i = 0; i < 9; i++) {
    const mesh = new Mesh(geometry, material)
    mesh.position.x = 48
    floor.add(mesh)
    far.push(mesh)
    linked.add(new Mesh(geometry, material))
  }
  expect(settle().members).toHaveLength(29)
  expect(bundles.stats.groups).toBe(3)
  far[0]!.visible = false
  expect(frame().members).toHaveLength(20)
  expect(bundles.stats.replayedGroups).toBe(2)
  linked.visible = false
  expect(frame().members).toHaveLength(11)
  expect(settle().members).toHaveLength(19)
  linked.visible = true
  expect(frame().members).toHaveLength(19)
  expect(settle().members).toHaveLength(28)
})

test('non-scene layers and draw-time ring proxies stay native', () => {
  const { floor, geometry, material, meshes, instances, settle, frame } = fixture()
  const excluded: Mesh[] = []
  for (const layer of [GRID_LAYER, OVERLAY_LAYER, ZONE_LAYER]) {
    const extra = new Mesh(geometry, material)
    extra.layers.enable(layer)
    floor.add(extra)
    excluded.push(extra)
  }
  const clipped = new MeshStandardNodeMaterial()
  expect(applyRingDitherToMaterial(clipped, 'micro')).toBe(true)
  const cutout = new Mesh(geometry, clipped)
  floor.add(cutout)
  excluded.push(cutout)
  expect(settle().native).toEqual(excluded)
  const target = meshes[2]!
  setRingFadeTier(target, 'furniture')
  setRingFadeTier(instances, 'micro')
  try {
    expect(frame().members).toHaveLength(0)
    expect(settle().native).toEqual([target, instances, ...excluded])
    expect(target.material).toBe(material)
  } finally {
    setRingFadeTier(target, null)
    setRingFadeTier(instances, null)
  }
  expect(settle().native).toEqual(excluded)
})

test('reject unsafe node surfaces and pending, video and render-target physical maps individually', () => {
  const { floor, geometry, settle } = fixture()
  const target = new RenderTarget()
  const video = new VideoTexture({} as HTMLVideoElement)
  const materials: Material[] = [
    new MeshStandardNodeMaterial({ alphaTest: 0.5 }),
    new MeshStandardNodeMaterial({ alphaHash: true }),
    new MeshStandardNodeMaterial({ alphaMap: new Texture() }),
    new MeshStandardNodeMaterial({ displacementMap: new Texture() }),
    new MeshStandardNodeMaterial({ wireframe: true }),
    new MeshStandardNodeMaterial({ clippingPlanes: [] }),
    new MeshPhysicalNodeMaterial({ transmission: 0.4 }),
    new MeshPhysicalNodeMaterial({ transmissionNode: float(0.4) }),
    new MeshStandardNodeMaterial({ opacityNode: float(0.4) }),
    new MeshPhysicalNodeMaterial({ clearcoatNormalMap: target.texture }),
    new MeshPhysicalNodeMaterial({ sheenColorMap: video }),
    new MeshLambertNodeMaterial({ specularMap: target.texture }),
    new MeshStandardNodeMaterial({ colorNode: texture(target.texture).mul(0.75) }),
    new MeshStandardNodeMaterial({ colorNode: texture(video) }),
    ...['pendingTextures', 'editorHighlight', 'isGlass', 'isOpeningGlass', '__pomPlaceholder'].map(
      (key) => new MeshStandardNodeMaterial({ userData: { [key]: true } }),
    ),
  ]
  const custom = new MeshStandardNodeMaterial()
  custom.onBeforeCompile = () => {}
  materials.push(custom)
  const excluded = materials.map((mat) => new Mesh(geometry, mat))
  floor.add(...excluded)
  expect(settle().native.map((mesh) => mesh.id)).toEqual(excluded.map((mesh) => mesh.id))
  target.dispose()
  video.dispose()
})

test('physical properties and POM uploads restart warmup without relying on material.version', () => {
  const { meshes, settle, frame } = fixture()
  const mat = new MeshPhysicalNodeMaterial({
    map: new Texture(),
    clearcoat: 0.4,
    clearcoatMap: new Texture(),
    specularIntensityMap: new Texture(),
  })
  meshes[0]!.material = mat
  const height = new Texture()
  expect(applyPomFinish(mat, height, 0.03)).toBe(true)
  for (const change of [
    () => mat.clearcoatNormalScale.y++,
    () => mat.normalScale.x++,
    () => mat.sheenColor.r++,
    () => mat.iridescenceThicknessMaximum++,
    () => mat.anisotropyRotation++,
    () => mat.specularIntensityMap!.offset.y++,
    () => mat.clearcoatMap!.dispose(),
    () => mat.userData.__pomScale++,
    () => {
      height.needsUpdate = true
    },
  ]) {
    const group = settle().group!
    expect(group).toBeDefined()
    const previous = group.version
    change()
    expect(frame().members).toHaveLength(0)
    expect(group.version).toBeGreaterThan(previous)
  }
})

test('High beauty uses its PassNode target and preserves an AO signature draw with or without MRT', () => {
  const { renderer, scene, camera, meshes, settle, frame, bundles, setMrt, setBeautyPass } =
    fixture()
  const beauty = new IndirectAOScenePass('color', scene, camera)
  const privateTarget = new RenderTarget()
  // IndirectAOScenePass installs its wrapper inside the submission and restores it afterwards.
  setBeautyPass(beauty)
  const nativeOnly = () => {
    expect(settle().native).toHaveLength(11)
    expect(bundles.stats.skippedReason).toBe('no-beauty-pass')
    expect(bundles.diagnostics.totalOpaque).toBe(0)
  }
  try {
    nativeOnly()
    renderer.getRenderTarget = () => privateTarget
    nativeOnly()
    renderer.getRenderTarget = () => beauty.renderTarget
    renderer.transparent = false
    nativeOnly()
    renderer.transparent = true
    expect(settle().native).toEqual([meshes[0]!])
    expect(bundles.stats.replayedGroups).toBe(1)
    camera.layers.set(OVERLAY_LAYER)
    expect(frame().group).toBeUndefined()
    expect(bundles.stats.skippedReason).toBe('no-beauty-pass')
    camera.layers.set(0)
    setMrt('output')
    expect(settle().native).toEqual([meshes[0]!])
    renderer.getRenderTarget = () => privateTarget
    nativeOnly()
    renderer.getRenderTarget = () => beauty.renderTarget
    scene.overrideMaterial = meshes[0]!.material as Material
    nativeOnly()
    scene.overrideMaterial = null
    renderer.opaque = false
    nativeOnly()
  } finally {
    privateTarget.dispose()
    beauty.dispose()
  }
})

test.each([true, false])(
  'nested RTT beauty replays after the guard reset (tracking %s)',
  (track) => {
    const guard = () => {}
    const { renderer, scene, camera, settle, bundles, setBeautyPass, setMrt } = fixture(guard)
    const beauty = new IndirectAOScenePass('color', scene, camera)
    setBeautyPass(beauty, track)
    setMrt('output')
    renderer.getRenderTarget = () => beauty.renderTarget
    beauty.renderTarget.texture.name = 'renamed'
    try {
      expect(settle().members).toHaveLength(10)
      expect(bundles.stats.replayedGroups).toBe(1)
      expect(renderer.getRenderObjectFunction()).toBe(guard)
    } finally {
      beauty.dispose()
    }
  },
)

test('four visible node and linked batches across levels qualify together within a building band', () => {
  const { scene, floor, material, geometry, settle, frame, bundles } = fixture()
  floor.visible = false
  const tower = new Group()
  tower.name = 'building_tower'
  const other = new Group()
  other.userData.kind = 'building'
  scene.add(tower, other)
  const levels = []
  for (const [building, y] of [
    [tower, 0],
    [tower, 4],
    [tower, 24],
    [other, 4],
  ] as const) {
    const level = new Group()
    level.name = `level_${y}`
    level.position.y = y
    building.add(level)
    const container = new Group()
    container.userData[y === 4 ? 'linkedLevelProxy' : 'nodeBatch'] = true
    level.add(container)
    for (const x of [-12, 12]) {
      const mesh = new Mesh(geometry, material)
      mesh.userData.nodeBatch = true
      mesh.position.x = x
      container.add(mesh)
    }
    levels.push(level)
  }
  frame()
  const first = bundles.diagnostics
  expect(first).toMatchObject({
    totalOpaque: 8,
    eligibleCount: 8,
    cellTooSmall: 4,
    warming: 4,
    passReady: false,
  })
  expect(settle().members).toHaveLength(4)
  expect(bundles.stats).toEqual({ groups: 1, bundledDraws: 4, replayedGroups: 1 })
  expect(bundles.diagnostics).toMatchObject({ cellTooSmall: 4, warming: 0, passReady: true })
  expect(first.warming).toBe(4)
  levels[1]!.userData.editing = true
  expect(frame().members).toHaveLength(0)
  expect(bundles.diagnostics).toMatchObject({ ownerRejected: 2, eligibleCount: 6, cellTooSmall: 6 })
})

test('each projected draw has a single rejection reason and blocked submissions reset counts', () => {
  const { meshes, scene, frame, settle, bundles } = fixture()
  meshes[0]!.material = new MeshStandardNodeMaterial({ alphaTest: 0.1 })
  meshes[1]!.onBeforeRender = () => {}
  meshes[2]!.userData.hovered = true
  setRingFadeTier(meshes[3]!, 'micro')
  try {
    expect(settle().members).toHaveLength(7)
    expect(bundles.diagnostics).toEqual({
      totalOpaque: 11,
      eligibleCount: 7,
      materialRejected: 1,
      geometryRejected: 1,
      ownerRejected: 1,
      variantRejected: 1,
      cellTooSmall: 0,
      warming: 0,
      passReady: true,
      blockerActive: false,
    })
    const unblock = registerBundleBlocker(scene, () => true)
    frame()
    unblock()
    expect(bundles.diagnostics).toMatchObject({
      totalOpaque: 0,
      eligibleCount: 0,
      passReady: false,
      blockerActive: true,
    })
    expect(bundles.stats.skippedReason).toBe('bypassed')
    frame()
    expect(bundles.diagnostics.blockerActive).toBe(false)
  } finally {
    setRingFadeTier(meshes[3]!, null)
  }
})

test('camera turns reorder cells but replay the same GPU commands within each cell', () => {
  const { floor, geometry, material, meshes, instances, camera, settle, frame, bundles } = fixture()
  const distant = Array.from({ length: 4 }, () => new Mesh(geometry, material))
  for (const mesh of distant) mesh.position.x = 64
  floor.add(...distant)
  const nearOrder = [...meshes, instances].reverse()
  const farOrder = [...distant].reverse()
  const warm = settle()
  expect(warm.members).toEqual([...farOrder, ...nearOrder])
  for (const direction of [1, -1, 1, -1]) {
    camera.rotation.y += Math.PI
    camera.updateMatrixWorld()
    const turned = frame(false, camera, direction)
    expect(turned.members).toEqual(direction > 0 ? [...nearOrder, ...farOrder] : warm.members)
    expect(turned.encoded).toEqual([])
    expect(bundles.stats).toEqual({ groups: 2, bundledDraws: 15, replayedGroups: 2 })
  }
})

test('intersecting repeated surfaces keep separate handles and exchange depth order on turns', () => {
  const { floor, geometry, material, meshes, instances, settle, frame, bundles, camera } = fixture()
  instances.visible = false
  for (const mesh of meshes) mesh.visible = false
  const trimGeometry = new BoxGeometry(0.25, 1, 1)
  const trimMaterial = new MeshStandardMaterial({ color: 0xff0000 })
  const walls: Mesh[] = []
  const trim: Mesh[] = []
  for (let i = 0; i < 4; i++) {
    const wall = new Mesh(geometry, material)
    const edge = new Mesh(trimGeometry, trimMaterial)
    edge.position.set(0.4, i, 0)
    wall.position.y = i
    floor.add(wall, edge)
    walls.push(wall)
    trim.push(edge)
  }
  const warm = settle()
  expect(warm.groups).toHaveLength(2)
  expect(warm.members).toEqual([...trim.reverse(), ...walls.reverse()])
  const turned = frame(false, camera, 1)
  expect(turned.members).toEqual([...walls, ...trim])
  expect(turned.encoded).toEqual([])
  expect(bundles.stats.replayedGroups).toBe(2)
})

test('moving cameras drain four new or invalidated groups per frame without starving replays', () => {
  const now = spyOn(performance, 'now').mockReturnValue(0)
  try {
    const { floor, geometry, material, frame, bundles, camera } = fixture()
    for (let i = 1; i < 6; i++) {
      for (let j = 0; j < 4; j++) {
        const mesh = new Mesh(geometry, material)
        mesh.position.x = 64 * i
        floor.add(mesh)
      }
    }
    expect(frame().native).toHaveLength(31)
    expect(frame().native).toHaveLength(31)
    const drain = () => {
      for (const [groups, native, replayedGroups] of [
        [4, 15, 0],
        [6, 0, 4],
      ] as const) {
        camera.position.x++
        camera.updateMatrixWorld()
        const result = frame()
        expect(result.native).toHaveLength(native)
        expect(new Set([...result.native, ...result.members]).size).toBe(31)
        expect(bundles.diagnostics.warming).toBe(native)
        expect(bundles.stats).toMatchObject({ groups, replayedGroups })
      }
      const result = frame()
      expect(bundles.stats.replayedGroups).toBe(6)
      return result.groups
    }
    for (const group of drain()) group.needsUpdate = true
    drain()
    material.color.g = 0.1
    expect(frame().native).toHaveLength(31)
    expect(frame().native).toHaveLength(31)
    drain()
  } finally {
    now.mockRestore()
  }
})

test('a second beauty list in one moving submission shares the recording limit', () => {
  const now = spyOn(performance, 'now').mockReturnValue(0)
  try {
    const { floor, geometry, material, frame, camera, bundles } = fixture()
    for (let i = 0; i < 20; i++) {
      const mesh = new Mesh(geometry, material)
      mesh.position.x = 64 * (1 + Math.floor(i / 4))
      floor.add(mesh)
    }
    frame()
    frame()
    camera.position.x++
    camera.updateMatrixWorld()
    expect(frame(false, camera, 1, 2).native).toHaveLength(8)
    expect(bundles.stats).toMatchObject({ groups: 8, replayedGroups: 4 })
    expect(frame().native).toHaveLength(0)
    expect(bundles.stats).toMatchObject({ groups: 6, replayedGroups: 4 })
  } finally {
    now.mockRestore()
  }
})

test('partially visible groups wait out continuous frustum changes before being recorded again', () => {
  const { camera, settle, meshes, frame, bundles } = fixture()
  settle()
  meshes[0]!.visible = false
  for (let i = 0; i < 5; i++) {
    camera.rotation.y += 0.1
    camera.updateMatrixWorld()
    if (i === 2) meshes[0]!.visible = true
    const count = i < 2 ? 10 : 11
    expect(frame(false, camera, 1, 2).native).toHaveLength(count)
    expect(bundles.diagnostics.warming).toBe(count * 2)
  }
  expect(frame().members).toHaveLength(11)
  frame()
  expect(bundles.stats.replayedGroups).toBe(1)
})

test('collective draws need no dispatch probe and individual tier changes are observed immediately', () => {
  const { meshes, instances, settle, frame, bundles } = fixture()
  instances.visible = false
  for (const [i, mesh] of meshes.entries()) {
    mesh.userData = i % 2 ? { linkedLevelProxyChild: true } : { nodeBatch: true }
  }
  const target = meshes[0]!
  setRingFadeTier(target, 'micro')
  setRingFadeTier(target, null)
  const probe = spyOn(Renderer.prototype, 'renderObject')
  try {
    expect(settle().members).toHaveLength(10)
    expect(probe).not.toHaveBeenCalled()
    target.userData = {}
    for (const tier of ['micro', 'furniture'] as const) {
      setRingFadeTier(target, tier)
      frame()
      expect(bundles.diagnostics.variantRejected).toBe(1)
      expect(settle().native).toEqual([target])
      setRingFadeTier(target, null)
      frame()
      expect(bundles.diagnostics.variantRejected).toBe(0)
      expect(settle().native).toHaveLength(0)
    }
  } finally {
    probe.mockRestore()
    setRingFadeTier(target, null)
  }
})

test('external renderObjectFunction stays native even on a named beauty target', () => {
  const { renderer, scene, camera, settle, bundles, setBeautyPass, setPassHook } = fixture()
  const beauty = new IndirectAOScenePass('color', scene, camera)
  renderer.getRenderTarget = () => beauty.renderTarget
  try {
    expect(settle().members).toHaveLength(11)
    renderer.setRenderObjectFunction(() => {
      throw new Error('an external callback must never be probed')
    })
    expect(settle().native).toHaveLength(11)
    expect(bundles.stats.skippedReason).toBe('no-beauty-pass')
    renderer.setRenderObjectFunction(null)
    expect(settle().members).toHaveLength(11)
    setBeautyPass(beauty)
    setPassHook(() => {
      throw new Error('in-pass substitution must remain native')
    })
    expect(settle().native).toHaveLength(11)
    expect(bundles.stats.skippedReason).toBe('no-beauty-pass')
  } finally {
    beauty.dispose()
  }
})

test('idle submissions record eight new cells even with a second beauty list', () => {
  const { floor, geometry, material, frame, camera, bundles } = fixture()
  for (let i = 0; i < 36; i++) {
    const mesh = new Mesh(geometry, material)
    mesh.position.x = 64 * (1 + Math.floor(i / 4))
    floor.add(mesh)
  }
  frame()
  frame()
  expect(frame(false, camera, 1, 2).native).toHaveLength(8)
  expect(bundles.stats).toMatchObject({ groups: 16, replayedGroups: 8 })
  expect(frame().native).toHaveLength(0)
  expect(bundles.stats).toMatchObject({ groups: 10, replayedGroups: 8 })
})

test('empty helpers and hidden descendants are safe until another draw or light is visible', () => {
  const { meshes, instances, geometry, material, frame, settle } = fixture()
  const branch = new Group()
  const leaf = new Mesh(geometry, material)
  branch.add(leaf)
  branch.visible = false
  meshes[0]!.add(new Group().add(branch))
  instances.add(new Group())
  instances.instanceMatrix.setUsage(DynamicDrawUsage)
  expect(settle().native).toHaveLength(0)
  instances.instanceMatrix.needsUpdate = true
  expect(frame().members).toHaveLength(0)
  expect(settle().members).toContain(instances)
  branch.visible = true
  expect(settle().native).toEqual([meshes[0]!])
  expect(frame().members.filter((mesh) => mesh === leaf)).toHaveLength(1)
  branch.clear().add(new DirectionalLight())
  expect(settle().native).toEqual([meshes[0]!])
})

test.each([MeshStandardNodeMaterial, MeshPhysicalNodeMaterial])(
  'daylight graphs track nested versions, lights and textures while uniform values replay',
  (MaterialType) => {
    const { meshes, settle, frame, bundles } = fixture()
    const sample = texture(new Texture())
    const tint = uniform(0.7)
    const sun = new DirectionalLight()
    const illumination = lights([sun])
    const material = new MaterialType()
    material.contextNode = context({ getAO: () => tint })
    material.envNode = vec3(0.4)
    material.receivedShadowNode = Fn(() => vec3(1))
    material.lightsNode = illumination
    material.colorNode = sample.mul(tint)
    material.normalNode = vec3(0, 0, 1)
    material.roughnessNode = float(0.7)
    material.metalnessNode = float(0.1)
    material.aoNode = tint
    meshes[0]!.material = material
    expect(settle().native).toHaveLength(0)
    objectGroup.needsUpdate = true
    tint.value = 0.3
    expect(frame().native).toHaveLength(0)
    expect(bundles.stats.replayedGroups).toBe(1)
    for (const change of [
      () => (sample.needsUpdate = true),
      () => (sample.value.needsUpdate = true),
      () => (sample.value = new Texture()),
      () => sample.value.dispose(),
      () => (sun.castShadow = true),
      () => illumination.setLights([new DirectionalLight()]),
      () => (material.envNode = vec3(0.5)),
      () => (material.contextNode!.needsUpdate = true),
      () => (material.receivedShadowNode = Fn(() => vec3(0.9))),
    ]) {
      const group = settle().group!
      const previous = group.version
      change()
      expect(frame().members).toHaveLength(0)
      expect(group.version).toBeGreaterThan(previous)
    }
    const target = new RenderTarget()
    sample.value = target.texture
    expect(settle().native).toEqual([meshes[0]!])
    target.dispose()
  },
)

test('daylight hooks never admit deformation, discard, draw callbacks or water', () => {
  const { floor, geometry, settle } = fixture()
  const target = new RenderTarget()
  const unsafe = [
    new MeshStandardNodeMaterial({ envNode: texture(target.texture) }),
    new MeshPhysicalNodeMaterial({ positionNode: vec3(1) }),
    new MeshStandardNodeMaterial({ vertexNode: vec3(1) }),
    new MeshStandardNodeMaterial({ transparent: true }),
    new MeshStandardNodeMaterial({ userData: { isWaterReflector: true } }),
    new MeshStandardNodeMaterial({ userData: { placeholder: true } }),
    new MeshStandardNodeMaterial(),
  ].map((material) => {
    material.contextNode = context({})
    return new Mesh(geometry, material)
  })
  unsafe.at(-1)!.material.onBeforeRender = () => {}
  floor.add(...unsafe)
  expect(settle().native.map((mesh) => mesh.id)).toEqual(unsafe.map((mesh) => mesh.id))
  target.dispose()
})

test('overlapping instance pages keep native depth order while a neighbouring page compacts', () => {
  const { floor, scene, frame, settle, material, geometry, bundles } = fixture()
  floor.visible = false
  const building = new Group()
  building.userData.kind = 'building'
  scene.add(building)
  const pages = (parent: Group | Scene, x: number) => {
    const group = Array.from({ length: 5 }, () => new InstancedMesh(geometry, material, 2))
    for (const mesh of group) {
      mesh.position.x = x
      mesh.userData[parent === scene ? 'compilerPage' : 'nodeBatch'] = true
      parent.add(mesh)
    }
    return group
  }
  const posts = pages(building, 0)
  const trim = pages(scene, 0)
  const other = pages(scene, 64)
  expect(settle().members).toHaveLength(15)
  posts[0]!.visible = false
  for (let i = 0; i < 2; i++) {
    const result = frame()
    expect(result.native).toEqual([...posts.slice(1), ...trim])
    expect(result.members).toHaveLength(other.length)
    expect(bundles.diagnostics.warming).toBe(9)
  }
  expect(frame().members).toHaveLength(14)
  expect(bundles.stats.replayedGroups).toBe(2)
})

test('frustum subsets replay below the minimum, go fully off screen and return without recording', () => {
  const { meshes, instances, clipped, camera, settle, frame, bundles } = fixture()
  const objects = [...meshes, instances]
  for (const [i, mesh] of objects.entries()) mesh.position.set(i, 0, -5)
  camera.position.x = 5
  camera.updateMatrixWorld()
  const { group } = settle()
  const version = group!.version
  for (const x of [0, 10, 30, 8, 2, 0]) {
    camera.position.x = x
    camera.updateMatrixWorld()
    clipped.clear()
    for (const [i, mesh] of objects.entries()) if (Math.abs(x - i) > 4) clipped.add(mesh)
    const result = frame()
    expect(result.native).toEqual([])
    const visible = objects.length - clipped.size
    expect(bundles.diagnostics).toMatchObject({ totalOpaque: visible, warming: 0, cellTooSmall: 0 })
    expect(bundles.stats).toMatchObject({ bundledDraws: visible, replayedGroups: visible ? 1 : 0 })
    if (visible) expect(result.group).toBe(group)
    expect(group!.version).toBe(version)
  }
})

test('invisible mutations cannot masquerade as clipping, including same-sized replacements', () => {
  for (const edit of [
    'visibility',
    'layer',
    'parent',
    'hover',
    'matrix',
    'upload',
    'material',
    'detach',
    'replace',
  ]) {
    const { meshes, instances, clipped, camera, settle, frame, bundles, floor } = fixture()
    const wrapper = new Group()
    floor.add(wrapper)
    wrapper.add(instances)
    instances.position.set(12, 0, -4)
    for (const mesh of meshes) mesh.position.z = -4
    camera.updateMatrixWorld()
    settle()
    clipped.add(instances)
    expect(frame().native).toHaveLength(0)
    expect(bundles.stats.replayedGroups).toBe(1)
    if (edit === 'visibility') instances.visible = false
    if (edit === 'layer') instances.layers.set(OVERLAY_LAYER)
    if (edit === 'parent') wrapper.visible = false
    if (edit === 'hover') instances.userData.hovered = true
    if (edit === 'matrix') instances.position.x++
    if (edit === 'upload') instances.instanceMatrix.needsUpdate = true
    if (edit === 'material') instances.material = new MeshStandardMaterial()
    if (edit === 'detach' || edit === 'replace') instances.removeFromParent()
    if (edit === 'replace') floor.add(new Mesh(instances.geometry, instances.material))
    expect(frame().native).toHaveLength(edit === 'replace' ? 11 : 10)
    expect(bundles.stats.replayedGroups).toBe(0)
  }
})

test('sparse cells combine only within an owner and storey band', () => {
  const { floor, scene, geometry, material, settle, bundles } = fixture()
  floor.visible = false
  for (const [x, y] of [
    [32, 0],
    [64, 0],
    [96, 0],
    [128, 0],
    [160, 24],
  ] as const) {
    const leaf = new Mesh(geometry, material)
    leaf.position.set(x, y, 0)
    scene.add(leaf)
  }
  expect(settle().members).toHaveLength(4)
  expect(bundles.diagnostics.cellTooSmall).toBe(1)
})

test('a new leaf warms independently while the recorded leaves replay', () => {
  const { floor, geometry, material, settle, frame, bundles } = fixture()
  settle()
  const entry = new Mesh(geometry, material)
  floor.add(entry)
  for (let i = 0; i < 2; i++) {
    expect(frame().native).toEqual([entry])
    expect(bundles.stats).toMatchObject({ bundledDraws: 11, replayedGroups: 1 })
    expect(bundles.diagnostics.warming).toBe(1)
  }
  expect(frame().members).toHaveLength(12)
  expect(bundles.stats.replayedGroups).toBe(0)
})

test('mixed cells sort touching commands across a boundary and absorb isolated neighbours', () => {
  const { floor, material, camera, frame, settle, bundles } = fixture()
  floor.clear()
  const shapes = [new BoxGeometry(), new BoxGeometry(2), new BoxGeometry(3)]
  const neighbour = new Mesh(new BoxGeometry(), material)
  neighbour.position.x = 32
  floor.add(neighbour)
  for (let i = 0; i < 12; i++) {
    for (const x of [-16.1, -15.9]) {
      const mesh = new Mesh(shapes[i % 3], material)
      mesh.position.x = x
      floor.add(mesh)
    }
  }
  expect(frame().native).toHaveLength(25)
  expect(frame().native).toHaveLength(25)
  const warm = settle()
  expect(warm.groups).toHaveLength(1)
  expect(warm.members).toEqual([...floor.children].reverse())
  expect(bundles.diagnostics.cellTooSmall).toBe(0)
  const turned = frame(false, camera, 1)
  expect(turned.group).toBe(warm.group)
  expect(turned.encoded).toEqual(floor.children)
  expect(frame(false, camera, 1).encoded).toHaveLength(0)
  // The key cache must see a changed sphere center even for a fixed matrix.
  neighbour.geometry.computeBoundingSphere()
  neighbour.geometry.boundingSphere!.center.x = 160
  expect(frame().native).toContain(neighbour)
  expect(settle().native).toEqual([neighbour])
})

test('a mixed neighbour cannot strand the rest of a qualifying sparse storey', () => {
  const { floor, geometry, material, settle, bundles } = fixture()
  floor.clear()
  for (const x of [32, 96, 128, 160]) {
    const leaf = new Mesh(geometry, material)
    leaf.position.x = x
    floor.add(leaf)
  }
  for (let i = 0; i < 6; i++) floor.add(new Mesh(new BoxGeometry(), material))
  const warm = settle()
  expect(warm.groups).toHaveLength(2)
  expect(warm.members).toHaveLength(10)
  expect(bundles.diagnostics.cellTooSmall).toBe(0)
})

test('adjacent small cells share a recording and retain independent moving warmup for growth', () => {
  const { floor, material, geometry, camera, frame, settle, bundles } = fixture()
  floor.clear()
  for (const x of [0, 32, 64, 96]) {
    for (let i = 0; i < (x === 32 ? 7 : 4); i++) {
      const mesh = new Mesh(geometry, material)
      mesh.position.x = x
      floor.add(mesh)
    }
  }
  expect(settle().groups).toHaveLength(2)
  const extra = new Mesh(geometry, material)
  extra.position.x = 32
  floor.add(extra)
  for (let i = 0; i < 2; i++) {
    camera.position.x++
    camera.updateMatrixWorld()
    expect(frame().native).toEqual([extra])
    expect(bundles.stats.replayedGroups).toBe(2)
  }
  expect(frame().members).toHaveLength(20)
  expect(bundles.stats.replayedGroups).toBe(1)
})

test('mixed overlapping commands follow native depth changes without losing the recording', () => {
  const { meshes, instances, camera, settle, frame, bundles } = fixture()
  instances.visible = false
  meshes[0]!.material = new MeshStandardMaterial({ color: 0xff0000 })
  const { group } = settle()
  const turned = frame(false, camera, 1)
  expect(turned.group).toBe(group)
  expect(turned.encoded).toEqual(meshes)
  expect(bundles.stats).toEqual({ groups: 1, bundledDraws: 10, replayedGroups: 0 })
  expect(frame(false, camera, 1).encoded).toEqual([])
  expect(bundles.stats.replayedGroups).toBe(1)
  expect(frame().encoded).toEqual([...meshes].reverse())
})

test('a plate across several cells sorts against the surface it touches, even across a band', () => {
  const { floor, instances, meshes, material, camera, settle, frame } = fixture()
  instances.visible = false
  const plate = new Mesh(new BoxGeometry(96, 0.2, 10), material)
  plate.position.y = -0.05
  for (const mesh of meshes) mesh.position.y = 5
  meshes.at(-1)!.position.y = 0.4
  // The plate follows the anchor in traversal but comes before the touching leaf.
  floor.add(plate, meshes.at(-1)!)
  const warm = settle()
  expect(warm.members.at(-1)).toBe(plate)
  const turn = frame(false, camera, 1)
  expect(turn.members[0]).toBe(plate)
  expect(turn.encoded).toEqual([])
})

test('sparse cells on separate physical storeys cannot pool their draw counts', () => {
  const { floor, scene, geometry, material, settle, bundles } = fixture()
  floor.visible = false
  for (const y of [0, 4]) {
    const storey = new Group()
    storey.userData.kind = 'level'
    storey.position.y = y
    scene.add(storey)
    for (const x of [32, 64]) {
      const leaf = new Mesh(geometry, material)
      leaf.position.x = x
      storey.add(leaf)
    }
  }
  expect(settle().native).toHaveLength(4)
  expect(bundles.diagnostics.cellTooSmall).toBe(4)
})

test('the moving recording time budget defers later cells even below the count cap', () => {
  const { floor, geometry, material, frame, camera, bundles } = fixture()
  for (let i = 0; i < 4; i++) {
    const leaf = new Mesh(geometry, material)
    leaf.position.x = 64
    floor.add(leaf)
  }
  frame()
  frame()
  camera.position.x++
  camera.updateMatrixWorld()
  let ms = 0
  const timer = spyOn(performance, 'now').mockImplementation(() => (ms += 4))
  try {
    expect(frame().groups).toHaveLength(1)
    expect(bundles.diagnostics.warming).toBe(11)
  } finally {
    timer.mockRestore()
  }
  expect(frame().native).toHaveLength(0)
  expect(bundles.stats.replayedGroups).toBe(1)
})

test('one repeated shape keeps its sparse trim in the cell with an independent native AO anchor', () => {
  const { floor, geometry, meshes, instances, settle, frame, setMrt, bundles } = fixture()
  instances.visible = false
  setMrt('output')
  const trim = new Mesh(new BoxGeometry(0.25, 1, 1), new MeshStandardMaterial())
  trim.position.x = 4
  geometry.computeBoundingSphere()
  trim.geometry.computeBoundingSphere()
  floor.add(trim)
  const warm = settle()
  expect(warm.native).toEqual([meshes[0]!])
  expect(warm.members).toContain(trim)
  expect(bundles.stats).toEqual({ groups: 1, bundledDraws: 10, replayedGroups: 1 })
  trim.material.transparent = true
  expect(frame().native).toContain(trim)
  expect(settle().members).not.toContain(trim)
})

test('intersecting sparse trim keeps its native depth order', () => {
  const { floor, geometry, meshes, instances, settle, setMrt } = fixture()
  instances.visible = false
  setMrt('output')
  const trim = new Mesh(new BoxGeometry(0.25, 1, 1), new MeshStandardMaterial())
  geometry.computeBoundingSphere()
  trim.geometry.computeBoundingSphere()
  floor.add(trim)
  expect(settle().native).toEqual([meshes[0]!, trim])
})

test('rep-verified fast replay skips non-rep per-object refresh when uniform bytes match and bails out cleanly on shared/none/emitter changes', () => {
  const { scene, camera, meshes, renderer, bundles } = fixture()
  const sharedUniformNode = { isNode: true, type: 'UniformNode', updateType: 'render', value: 1 }
  const noneUniformNode = { isNode: true, type: 'UniformNode', updateType: 'none', value: 5 }
  let sharedSlotUpdate = 0
  let objectRefreshCalls = 0
  const updateBindingCalls: object[] = []
  const refreshTypes: number[] = []
  const bindingsByDraw = new Map<object, { name: string; bindings: any[] }[]>()
  const bufferByDraw = new Map<object, any>()
  const makeDraw = (object: Mesh, builderState: object, bundleGroup: BundleGroup) => {
    const rawBuffer = new Float32Array(4)
    rawBuffer[0] = sharedUniformNode.value
    rawBuffer[1] = noneUniformNode.value
    const buf = {
      isNodeUniformBuffer: true,
      isNodeUniformsGroup: true,
      buffer: rawBuffer,
      updateRanges: [] as unknown[],
      uniforms: [
        {
          nodeUniform: { node: sharedUniformNode },
          offset: 0,
          itemSize: 1,
        },
        {
          nodeUniform: { node: noneUniformNode },
          offset: 1,
          itemSize: 1,
        },
      ],
      updateByType(u: { nodeUniform: { node: { value: number } }; offset: number }) {
        const next = u.nodeUniform.node.value
        if (this.buffer[u.offset] === next) return false
        this.buffer[u.offset] = next
        return true
      },
      clearUpdateRanges() {
        this.updateRanges.length = 0
      },
    }
    const draw = {
      bundle: bundleGroup as BundleGroup | null,
      object,
      material: object.material,
      getBindings: () => bindingsByDraw.get(draw)!,
      getNodeBuilderState: () => builderState,
    }
    const localGroup = { name: 'object', bindings: [buf] }
    const sharedBinding = { isNodeUniformsGroup: true, groupNode: { shared: true }, group: {} }
    bindingsByDraw.set(draw, [localGroup, { name: 'render', bindings: [sharedBinding] }])
    bufferByDraw.set(draw, buf)
    return draw
  }

  const builderState = { updateNodes: [], updateBeforeNodes: [], updateAfterNodes: [] }
  let activeDraws: ReturnType<typeof makeDraw>[] = []
  let activeGroup: BundleGroup | null = null
  const r = renderer as any
  r.drawingPipeline.project = (
    group: BundleGroup,
    cam: typeof camera,
    _order: number,
    list: { bundles: unknown[] },
  ) => {
    expect(group.static).toBe(true)
    list.bundles.push({ bundleGroup: group, camera: cam, renderList: list })
  }
  const backend = r.backend
  const origGet = backend.get
  const bundleHandles = new WeakMap<
    BundleGroup,
    { version: number; bundleGPU: object; renderObjects: any[] }
  >()
  const renderContext = {
    renderBundles: [] as unknown[],
    currentPass: { executeBundles() {} },
  }
  backend.get = (target: any) => {
    if (target === renderContext) return renderContext
    if (target?.bundleGroup && bundleHandles.has(target.bundleGroup))
      return bundleHandles.get(target.bundleGroup)
    if (target?.bindings) return { group: target.bindings[0]?.group ?? {} }
    return origGet(target)
  }
  backend.updateBinding = (binding: object) => {
    updateBindingCalls.push(binding)
  }
  r._currentRenderContext = renderContext
  r._currentRenderBundle = null
  r._bundles = {
    get(group: BundleGroup) {
      return { bundleGroup: group }
    },
  }
  r._bindings = {
    updateSharedForRender() {
      sharedSlotUpdate++
    },
  }
  r._nodes.updateBefore = () => {}
  r._nodes.updateForRender = () => {}
  r._nodes.updateAfter = () => {}
  r._bundleNeedsUpdate = (group: BundleGroup, d: { version: number }) => group.version !== d.version
  r._renderBundle = function (bundle: {
    bundleGroup: BundleGroup
    camera?: any
    renderList?: any
  }) {
    activeGroup = bundle.bundleGroup
    if (bundle.bundleGroup.version !== bundleHandles.get(bundle.bundleGroup)?.version) {
      activeDraws = meshes.map((m) => makeDraw(m, builderState, bundle.bundleGroup))
      bundleHandles.set(bundle.bundleGroup, {
        version: bundle.bundleGroup.version,
        bundleGPU: {},
        renderObjects: activeDraws,
      })
    } else {
      for (const draw of activeDraws) {
        refreshTypes.push(r._nodes.needsRefresh(draw))
        objectRefreshCalls++
        const buf = bufferByDraw.get(draw)!
        for (const u of buf.uniforms) buf.updateByType(u)
      }
    }
    backend.addBundle(this._currentRenderContext, { bundleGroup: bundle.bundleGroup })
  }

  const lightsNode = {}
  scene.updateMatrixWorld(true)
  const submit = () => {
    renderContext.renderBundles.length = 0
    bundles.begin(renderer, scene, camera, false)
    const list = {
      scene,
      camera,
      opaque: meshes.map((object) => ({
        object,
        material: object.material,
        group: null,
        groupOrder: 0,
        z: 0,
        clippingContext: { cacheKey: '' },
      })),
      transparent: [],
      transparentDoublePass: [],
      lightsNode,
      lightsArray: [],
      bundles: [] as { bundleGroup: BundleGroup; camera: typeof camera; renderList: object }[],
    }
    r.drawingPipeline.finishRenderList(list)
    for (const bundle of list.bundles) r._renderBundle(bundle, scene, list.lightsNode)
    bundles.end(true)
  }

  let emitterHandle: EmitterHandle | undefined
  try {
    submit()
    submit()
    submit()
    expect(activeGroup).not.toBeNull()
    expect(bundles.stats.replayedGroups).toBe(0)
    expect(bundles.diagnostics.fastReplayedGroups).toBeUndefined()

    // Frame 4 settles FastPlan sync via one full _renderBundle replay.
    submit()
    expect(bundles.stats.replayedGroups).toBe(1)
    expect(bundles.diagnostics.fastReplayedGroups).toBeUndefined()
    const refreshesAfterSync = objectRefreshCalls

    // Next idle frame replays via fast path (0 per-object refresh calls, 0 updateBinding calls).
    updateBindingCalls.length = 0
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBe(1)
    expect(objectRefreshCalls).toBe(refreshesAfterSync)
    expect(updateBindingCalls).toHaveLength(0)
    expect(sharedSlotUpdate).toBeGreaterThan(0)

    // Mutating the shared uniform invalidates the rep UBO snapshot, uploads rep's buffer,
    // and forces FULL refresh for all draws (even siblings that would otherwise look unchanged).
    sharedUniformNode.value = 2
    updateBindingCalls.length = 0
    refreshTypes.length = 0
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBeUndefined()
    expect(objectRefreshCalls).toBe(refreshesAfterSync + meshes.length)
    expect(updateBindingCalls).toContain(bufferByDraw.get(activeDraws[0]!))
    expect(refreshTypes).toEqual(Array(meshes.length).fill(RenderObjectRefreshType.FULL))
    for (const draw of activeDraws) expect(bufferByDraw.get(draw)!.buffer[0]).toBe(2)

    // Subsequent unchanged frame re-enters fast replay at the updated snapshot.
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBe(1)
    expect(objectRefreshCalls).toBe(refreshesAfterSync + meshes.length)

    // Mutating an updateType:'none' uniform (like daylightRooms/daylightUniforms) also bails out cleanly.
    noneUniformNode.value = 9
    updateBindingCalls.length = 0
    refreshTypes.length = 0
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBeUndefined()
    expect(objectRefreshCalls).toBe(refreshesAfterSync + 2 * meshes.length)
    expect(updateBindingCalls).toContain(bufferByDraw.get(activeDraws[0]!))
    expect(refreshTypes).toEqual(Array(meshes.length).fill(RenderObjectRefreshType.FULL))
    for (const draw of activeDraws) expect(bufferByDraw.get(draw)!.buffer[1]).toBe(9)

    // Re-enter fast replay cleanly.
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBe(1)

    // Per-object emitter table mutation bumps emitterVersion and bails out cleanly.
    emitterHandle = manageEmitter(meshes[3]!, 1)
    updateEmitter(emitterHandle, true, 1)
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBeUndefined()
    expect(objectRefreshCalls).toBe(refreshesAfterSync + 3 * meshes.length)

    // Following unchanged frame re-enters fast replay.
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBe(1)
  } finally {
    if (emitterHandle) releaseEmitter(emitterHandle)
  }
})

test('shared singleton TextureNode across materials and InstancedMesh afterObject keep fast replay working', () => {
  const { scene, camera, floor, meshes, geometry, material, renderer, bundles } = fixture()
  const texA = new Texture()
  const texB = new Texture()
  const matB = new MeshStandardMaterial()
  for (let i = 5; i < meshes.length; i++) meshes[i]!.material = matB
  const inst = new InstancedMesh(geometry, material, 2)
  floor.add(inst)

  const sharedTexNode = texture(texA).onObjectUpdate(({ material: m }) =>
    m === matB ? texB : texA,
  )
  const baseState = { updateNodes: [sharedTexNode], updateBeforeNodes: [], updateAfterNodes: [] }
  const instState = {
    ...baseState,
    updateAfterNodes: [OnAfterObjectUpdate(() => {})],
  }
  const buffers = new Map<object, any>()
  const samplers = new Map<object, { s: any; tex: any }>()
  const bundleHandles = new WeakMap<
    BundleGroup,
    { version: number; bundleGPU: object; renderObjects: any[] }
  >()
  const renderContext = { renderBundles: [] as unknown[], currentPass: { executeBundles() {} } }
  const r = renderer as any
  const origGet = r.backend.get
  r.backend.get = (t: any) =>
    t === renderContext
      ? renderContext
      : t?.bundleGroup && bundleHandles.has(t.bundleGroup)
        ? bundleHandles.get(t.bundleGroup)
        : t?.bindings
          ? { group: t.bindings[0]?.group ?? {} }
          : origGet(t)
  r.backend.updateBinding = () => {}
  r._currentRenderContext = renderContext
  r._currentRenderBundle = null
  r._bundles = { get: (group: BundleGroup) => ({ bundleGroup: group }) }
  r._bindings = { updateSharedForRender() {} }
  r._bundleNeedsUpdate = (g: BundleGroup, d: { version: number }) => g.version !== d.version
  r.drawingPipeline.project = (g: BundleGroup, c: typeof camera, _o: number, list: any) => {
    list.bundles.push({ bundleGroup: g, camera: c, renderList: list })
  }
  r._nodes.updateBefore = () => {}
  r._nodes.updateForRender = (draw: any) => {
    sharedTexNode.value = draw.material === matB ? texB : texA
  }
  r._nodes.updateAfter = () => {}

  let activeDraws: any[] = []
  let objectRefreshes = 0
  const makeDraw = (object: Mesh, bg: BundleGroup) => {
    const tex = object.material === matB ? texB : texA
    const buf = {
      isNodeUniformBuffer: true,
      isNodeUniformsGroup: true,
      buffer: new Float32Array(2),
      updateRanges: [],
      uniforms: [],
      updateByType: () => false,
      clearUpdateRanges() {},
    }
    const s = new NodeSampler('map_s', sharedTexNode as any, objectGroup)
    const st = new NodeSampledTexture('map', sharedTexNode as any, objectGroup)
    s.texture = st.texture = tex
    s.version = st.version = tex.version
    const draw = {
      bundle: bg,
      object,
      material: object.material,
      getBindings: () => [{ name: 'object', bindings: [s, st, buf] }],
      getNodeBuilderState: () => (object instanceof InstancedMesh ? instState : baseState),
    }
    buffers.set(draw, buf)
    samplers.set(draw, { s, tex })
    return draw
  }
  r._renderBundle = (bundle: { bundleGroup: BundleGroup }) => {
    if (bundle.bundleGroup.version !== bundleHandles.get(bundle.bundleGroup)?.version) {
      activeDraws = [...meshes, inst].map((m) => makeDraw(m, bundle.bundleGroup))
      bundleHandles.set(bundle.bundleGroup, {
        version: bundle.bundleGroup.version,
        bundleGPU: {},
        renderObjects: activeDraws,
      })
    } else {
      for (const draw of activeDraws) {
        r._nodes.needsRefresh(draw)
        objectRefreshes++
      }
    }
    r.backend.addBundle(renderContext, { bundleGroup: bundle.bundleGroup })
  }

  const lightsNode = {}
  scene.updateMatrixWorld(true)
  const submit = () => {
    bundles.begin(renderer, scene, camera, false)
    const list: any = {
      scene,
      camera,
      opaque: [...meshes, inst].map((object) => ({
        object,
        material: object.material,
        group: null,
        groupOrder: 0,
        z: 0,
        clippingContext: { cacheKey: '' },
      })),
      transparent: [],
      transparentDoublePass: [],
      lightsNode,
      lightsArray: [],
      bundles: [],
    }
    r.drawingPipeline.finishRenderList(list)
    for (const bundle of list.bundles) r._renderBundle(bundle, scene, lightsNode)
    bundles.end(true)
  }

  // Warmup (frames 1-3 record) + frame 4 sync -> frame 5 fast-replays with 2 materials + InstancedMesh!
  for (let i = 0; i < 4; i++) submit()
  const afterSync = objectRefreshes
  submit()
  expect(bundles.diagnostics.fastReplayedGroups).toBe(1)
  expect(objectRefreshes).toBe(afterSync)

  // instanceMatrix edit invalidates and re-warms cleanly (warm0, warm1, record, sync -> fastReplay on 5th).
  inst.instanceMatrix.needsUpdate = true
  for (let i = 0; i < 4; i++) {
    submit()
    expect(bundles.diagnostics.fastReplayedGroups).toBeUndefined()
  }
  submit()
  expect(bundles.diagnostics.fastReplayedGroups).toBe(1)
})

test('deduplicates FastPlan localRep verification across spatial buckets by Leader and refreshes returning stale buckets', () => {
  const { scene, camera, floor, geometry, material, meshes, renderer, bundles } = fixture()
  const distant = Array.from({ length: 10 }, () => new Mesh(geometry, material))
  for (const m of distant) m.position.x = 64
  floor.add(...distant)

  const sharedUniformNode = { isNode: true, type: 'UniformNode', updateType: 'render', value: 1 }
  let updateForRenderCalls = 0
  const buffers = new Map<object, any>()
  const leavesByGroup = new WeakMap<BundleGroup, Mesh[]>()
  const drawsByGroup = new WeakMap<BundleGroup, any[]>()
  const bundleHandles = new WeakMap<
    BundleGroup,
    { version: number; bundleGPU: object; renderObjects: any[] }
  >()
  const builderState = { updateNodes: [], updateBeforeNodes: [], updateAfterNodes: [] }
  const renderContext = { renderBundles: [] as unknown[], currentPass: { executeBundles() {} } }
  const r = renderer as any
  const origGet = r.backend.get
  r.backend.get = (t: any) =>
    t === renderContext
      ? renderContext
      : t?.bundleGroup && bundleHandles.has(t.bundleGroup)
        ? bundleHandles.get(t.bundleGroup)
        : t?.bindings
          ? { group: t.bindings[0]?.group ?? {} }
          : origGet(t)
  r.backend.updateBinding = () => {}
  r._currentRenderContext = renderContext
  r._currentRenderBundle = null
  r._bundles = { get: (group: BundleGroup) => ({ bundleGroup: group }) }
  r._bindings = { updateSharedForRender() {} }
  r._bundleNeedsUpdate = (g: BundleGroup, d: { version: number }) => g.version !== d.version
  r.drawingPipeline.project = (g: BundleGroup, c: typeof camera, _o: number, list: any) => {
    leavesByGroup.set(g, g.children.slice() as Mesh[])
    list.bundles.push({ bundleGroup: g, camera: c, renderList: list })
  }
  r._nodes.updateBefore = () => {}
  r._nodes.updateForRender = () => {
    updateForRenderCalls++
  }
  r._nodes.updateAfter = () => {}

  const makeDraw = (object: Mesh, bg: BundleGroup) => {
    const rawBuffer = new Float32Array(4)
    rawBuffer[0] = sharedUniformNode.value
    const buf = {
      isNodeUniformBuffer: true,
      isNodeUniformsGroup: true,
      buffer: rawBuffer,
      updateRanges: [],
      uniforms: [{ nodeUniform: { node: sharedUniformNode }, offset: 0, itemSize: 1 }],
      updateByType(u: { nodeUniform: { node: { value: number } }; offset: number }) {
        const next = u.nodeUniform.node.value
        if (this.buffer[u.offset] === next) return false
        this.buffer[u.offset] = next
        return true
      },
      clearUpdateRanges() {},
    }
    const localGroup = { name: 'object', bindings: [buf] }
    const draw = {
      bundle: bg,
      object,
      material: object.material,
      getBindings: () => [localGroup],
      getNodeBuilderState: () => builderState,
    }
    buffers.set(draw, buf)
    return draw
  }

  r._renderBundle = (bundle: { bundleGroup: BundleGroup }) => {
    const bg = bundle.bundleGroup
    const draws =
      bg.version !== bundleHandles.get(bg)?.version ? null : (drawsByGroup.get(bg) ?? null)
    if (!draws) {
      const created = leavesByGroup.get(bg)!.map((m) => makeDraw(m, bg))
      drawsByGroup.set(bg, created)
      bundleHandles.set(bg, { version: bg.version, bundleGPU: {}, renderObjects: created })
    } else {
      for (const draw of draws) {
        r._nodes.needsRefresh(draw)
        const buf = buffers.get(draw)!
        for (const u of buf.uniforms) buf.updateByType(u)
      }
    }
    r.backend.addBundle(renderContext, { bundleGroup: bg })
  }

  const lightsNode = {}
  scene.updateMatrixWorld(true)
  const submit = (visibleMeshes: Mesh[]) => {
    bundles.begin(renderer, scene, camera, false)
    const list: any = {
      scene,
      camera,
      opaque: visibleMeshes.map((object) => ({
        object,
        material: object.material,
        group: null,
        groupOrder: 0,
        z: 0,
        clippingContext: { cacheKey: '' },
      })),
      transparent: [],
      transparentDoublePass: [],
      lightsNode,
      lightsArray: [],
      bundles: [],
    }
    r.drawingPipeline.finishRenderList(list)
    for (const bundle of list.bundles) r._renderBundle(bundle, scene, lightsNode)
    bundles.end(true)
  }

  const both = [...meshes, ...distant]
  for (let i = 0; i < 4; i++) submit(both)

  // Both spatial buckets fast-replay on Frame 5, but updateForRender runs ONCE (shared Leader).
  const beforeDedupe = updateForRenderCalls
  submit(both)
  expect(bundles.diagnostics.fastReplayedGroups).toBe(2)
  expect(updateForRenderCalls).toBe(beforeDedupe + 1)

  // Hide distant bucket, change shared uniform -> near bucket bails & updates; distant misses it.
  sharedUniformNode.value = 2
  submit(meshes)
  expect(bundles.diagnostics.fastReplayedGroups).toBeUndefined()
  submit(meshes)
  expect(bundles.diagnostics.fastReplayedGroups).toBe(1)

  // Bring distant bucket back AFTER near bucket: near fast-replays, distant detects stale leaderVersion & refreshes!
  submit(both)
  expect(bundles.diagnostics.fastReplayedGroups).toBe(1)
  const distantGroup = bundles.stats.groups === 2 ? [...both.slice(10)] : []
  expect(distantGroup).toHaveLength(10)
  for (const m of distant) {
    const draw = [...buffers.keys()].find((d: any) => d.object === m)!
    expect(buffers.get(draw).buffer[0]).toBe(2)
  }

  // Frame after recovery: BOTH buckets fast-replay and share 1 updateForRender!
  const beforeBothAgain = updateForRenderCalls
  submit(both)
  expect(bundles.diagnostics.fastReplayedGroups).toBe(2)
  expect(updateForRenderCalls).toBe(beforeBothAgain + 1)
})
