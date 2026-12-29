import { expect, test } from 'bun:test'
import {
  AmbientLight,
  BackSide,
  Box3,
  BoxGeometry,
  HalfFloatType,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhongMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
  Texture,
} from 'three'
import type GTAONode from 'three/addons/tsl/display/GTAONode.js'
import { context, float, vec3 } from 'three/tsl'
import {
  LightsNode,
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  PassNode,
  WebGPURenderer,
  WGSLNodeBuilder,
} from 'three/webgpu'
import { isActiveBeautyRenderHook, projectedBeautyTracker } from '../beauty-pass-hook'
import { countSkippedDraw } from '../deferred-programs'
import { setExpAbFlagsForTests } from './exp-ab-flags'
import { historyState, invalidateHistory, projectionChanged, readAOHistory } from './frame-history'
import {
  blueHourGain,
  cameraKey,
  DrawSignature,
  HalfResolutionNormalPass,
  IndirectAOScenePass,
  isCameraCut,
  SHADOW_CEILING,
} from './indirect-ao'

test('civil twilight fades continuously between daylight and a bounded night lift', () => {
  expect(blueHourGain()).toBe(0)
  expect(blueHourGain(Number.NaN)).toBe(0)
  expect(blueHourGain(50)).toBe(0)
  expect(blueHourGain(0)).toBe(0)
  expect(blueHourGain(-3)).toBeCloseTo(0.05)
  expect(blueHourGain(-6)).toBe(blueHourGain(-90))
  // The maximum of v * (1 - v/ceiling) is ceiling/4, halfway up the toe.
  expect((255 * blueHourGain(-90) * SHADOW_CEILING) / 4).toBeLessThan(1.15)
})

test('the forward hook preserves authored AO on glazing and combines it on opaque receivers', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  const roomGI = () => null
  pass.contextNode = context({ getGI: roomGI })
  pass.enableIndirectAO()
  expect((pass.contextNode.value as { getGI: unknown }).getGI).toBe(roomGI)
  const { getAO } = pass.contextNode!.value as {
    getAO: (input: unknown, builder: unknown) => unknown
  }
  const authored = float(0.8)
  expect(getAO(authored, { material: { transparent: true } })).toBe(authored)
  expect(getAO(null, { material: { transmission: 0.8 } })).toBe(null)
  expect(getAO(null, { material: {} })).toBeTruthy()
  expect(getAO(authored, { material: {} })).not.toBe(authored)
  pass.dispose()
})

test('daylight reuses the scalar contact sample for indirect diffuse only, skipping glass', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const camera = new PerspectiveCamera()
  const scene = new Scene()
  const pass = new IndirectAOScenePass('color', scene, camera)
  pass.contextNode = context({ getSkyEnclosure: () => float(1) })
  pass.enableIndirectAO(undefined, { frameHistory: true })
  renderer.contextNode = pass.contextNode!
  const geometry = new BoxGeometry()
  const material = new MeshStandardNodeMaterial()
  material.aoNode = float(0.75)
  const lights = [new AmbientLight()]
  let uniforms: unknown[] = []
  const shader = (lightsNode = pass.lighting!.createNode(lights)) => {
    const builder = new WGSLNodeBuilder(
      new Mesh(geometry, material),
      renderer,
    ) as WGSLNodeBuilder & {
      build(): void
      fragmentShader: string
      uniforms: { fragment: { node: unknown }[] }
    }
    Object.assign(builder, { scene, camera, lightsNode })
    builder.build()
    uniforms = builder.uniforms.fragment.map(({ node }) => node)
    return builder.fragmentShader
  }
  try {
    const opaque = shader()
    expect(opaque.match(/textureSampleLevel\(/g)).toHaveLength(1)
    const scalar = shader(new LightsNode().setLights(lights))
    const bindings = /: (?:sampler|texture_\w+)/g
    expect(opaque.match(bindings)).toEqual(scalar.match(bindings))
    expect(scalar).not.toContain('0.014, 0.084')
    expect(opaque).toContain('0.75 * contactVisibility')
    expect(opaque).toContain('indirectDiffuse * vec3<f32>( 0.0, 0.014, 0.084 )')
    // No sky lights the creases of a room its lamps light.
    expect(opaque).toMatch(/0\.084 \) \) \* vec3<f32>\( \( 1\.0 - render\.\w+ \) \)/)
    expect(opaque).toContain('1.0 - contactVisibility')
    expect(opaque.match(/Roughness \* -16\.0/g)).toHaveLength(1)
    material.transparent = true
    const glass = shader()
    expect(glass).not.toContain('contactVisibility')
    expect(glass).not.toContain('textureSampleLevel')
  } finally {
    geometry.dispose()
    material.dispose()
    pass.dispose()
  }
})

test('normal pass shares opaque materials by side and forwards authored cutouts', () => {
  const mesh = new Mesh(new BoxGeometry())
  const pass = new HalfResolutionNormalPass(
    new PassNode('color', new Scene(), new PerspectiveCamera()),
  )
  let drawn: unknown
  const render = (material: Material) => {
    pass['activeRenderer'] = {
      renderObject: (...args) => {
        drawn = args[4]
      },
    }
    pass['renderPrepassObject'](
      mesh,
      pass.scene,
      pass.camera,
      mesh.geometry,
      material,
      null,
      null,
      null,
    )
    return drawn
  }
  const opaque = new MeshStandardMaterial()
  const physical = new MeshPhysicalNodeMaterial()
  const lambert = new MeshLambertNodeMaterial()
  const basic = new MeshBasicMaterial()
  const shared = render(opaque)
  expect(shared).not.toBe(opaque)
  expect(render(physical)).toBe(shared)
  expect(render(lambert)).toBe(shared)
  expect(render(basic)).toBe(shared)
  const cutoutBasic = new MeshBasicMaterial({ alphaTest: 0.2, map: new Texture() })
  expect(render(cutoutBasic)).toBe(cutoutBasic)
  const transparentLambert = new MeshLambertNodeMaterial({ transparent: true, opacity: 0.4 })
  expect(render(transparentLambert)).toBe(transparentLambert)
  physical.side = BackSide
  expect(render(physical)).not.toBe(shared)
  physical.userData.skipPrepassDetail = true
  physical.alphaTest = 0.1
  physical.map = new Texture()
  expect(render(physical)).toBe(physical)
  physical.map = null
  physical.alphaTest = 0
  physical.alphaHash = true
  expect(render(physical)).toBe(physical)
  pass.setSize(1280, 800)
  expect([pass.renderTarget.width, pass.renderTarget.height]).toEqual([640, 400])
  pass.dispose()
})

test('normal/bump/node-normal surfaces never collapse to the plain shared prepass material', () => {
  const mesh = new Mesh(new BoxGeometry())
  const pass = new HalfResolutionNormalPass(
    new PassNode('color', new Scene(), new PerspectiveCamera()),
  )
  let drawn: unknown
  const render = (material: unknown) => {
    pass['activeRenderer'] = {
      renderObject: (...args) => {
        drawn = args[4]
      },
    }
    pass['renderPrepassObject'](
      mesh,
      pass.scene,
      pass.camera,
      mesh.geometry,
      material,
      null,
      null,
      null,
    )
    return drawn
  }
  const shared = render(new MeshStandardMaterial())
  expect((shared as { name: string }).name).toBe('IndirectAO.OpaqueNormals')

  // Astra repro: a normal-mapped Phong material drew as the plain shared material, so the
  // packed prepass normal (and GTAO) lost its normal-map detail.
  const phong = new MeshPhongMaterial({ normalMap: new Texture() })
  expect(render(phong)).toBe(phong)
  const bumped = new MeshStandardMaterial({ bumpMap: new Texture() })
  expect(render(bumped)).toBe(bumped)
  const nodeNormal = new MeshStandardNodeMaterial()
  nodeNormal.normalNode = vec3(0, 0, 1)
  expect(render(nodeNormal)).toBe(nodeNormal)
  const displaced = new MeshStandardMaterial({ displacementMap: new Texture() })
  expect(render(displaced)).toBe(displaced)
  const cutout = new MeshStandardNodeMaterial({ alphaTest: 0.5 })
  expect(render(cutout)).not.toBe(shared)
  const deformed = new MeshStandardNodeMaterial()
  deformed.positionNode = vec3(0)
  expect(render(deformed)).not.toBe(shared)

  // Opting out of prepass detail draws a per-source fast material, still never the shared one.
  const skipDetail = new MeshPhongMaterial({ normalMap: new Texture() })
  skipDetail.userData.skipPrepassDetail = true
  const fast = render(skipDetail) as { name: string }
  expect(fast).not.toBe(shared)
  expect(fast).not.toBe(skipDetail)
  expect(fast.name).toBe('IndirectAO.PrepassFast')
  pass.dispose()
})

test('Ultra viewport AO reads frame history (no prepass); snapshots and experiments keep it', () => {
  const stageNames = (pass: IndirectAOScenePass) =>
    (pass['producers']!.stages as object[]).map((stage) => stage.constructor.name)

  const viewport = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  viewport.enableIndirectAO(float(1), { frameHistory: true })
  expect(viewport.usesFrameHistory).toBe(true)
  expect(stageNames(viewport)).toEqual(['GTAONode', 'GTAONode', 'CombinedAOPass'])
  viewport.dispose()

  const snapshot = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  snapshot.enableIndirectAO()
  expect(snapshot.usesFrameHistory).toBe(false)
  expect(stageNames(snapshot)[0]).toBe('HalfResolutionNormalPass')
  snapshot.dispose()

  setExpAbFlagsForTests({ bentNormal: true })
  try {
    const bent = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
    bent.enableIndirectAO(float(1), { frameHistory: true })
    expect(bent.usesFrameHistory).toBe(false)
    expect(stageNames(bent)[0]).toBe('HalfResolutionNormalPass')
    bent.dispose()
  } finally {
    setExpAbFlagsForTests(null)
  }
})

type FakeObject = { mesh: Mesh; material: MeshStandardMaterial }

/**
 * Drives `IndirectAOScenePass.updateBefore` without a GPU: the beauty render is replaced by a
 * stub that submits `draws` through the renderer's render-object hook, and every AO producer
 * stage is replaced by a counter that records the projection it ran with.
 */
function harness(pass: IndirectAOScenePass, draws: FakeObject[]) {
  const size = { width: 64, height: 32 }
  const runs: number[] = []
  for (const stage of pass['producers']!.stages as Array<{ updateBefore: unknown }>) {
    stage.updateBefore = () => runs.push(pass.camera.projectionMatrix.elements[0]!)
  }
  let renderObjectFn: ((...args: unknown[]) => void) | null = null
  const renderer = {
    getRenderObjectFunction: () => renderObjectFn,
    setRenderObjectFunction: (fn: ((...args: unknown[]) => void) | null) => {
      renderObjectFn = fn
    },
    renderObject: () => {},
    getDrawingBufferSize: (out: { set: (w: number, h: number) => unknown }) =>
      out.set(size.width, size.height),
  }
  const originalUpdateBefore = PassNode.prototype.updateBefore
  const frame = () => {
    PassNode.prototype.updateBefore = function (this: PassNode) {
      this.renderTarget.setSize(size.width, size.height)
      for (const { mesh, material } of draws) {
        mesh.updateMatrixWorld()
        renderObjectFn?.(mesh, null, null, mesh.geometry, material, null, null, null)
      }
    } as typeof PassNode.prototype.updateBefore
    try {
      pass.updateBefore({ renderer } as never)
    } finally {
      PassNode.prototype.updateBefore = originalUpdateBefore
    }
  }
  return { runs, frame, size }
}

test('nested beauty passes restore the active callback and target even when a draw throws', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const outer = new IndirectAOScenePass('color', scene, camera)
  outer.trackBeautyDraws()
  outer.renderAO = false
  const inner = new IndirectAOScenePass('color', scene, camera)
  const guard = () => {}
  let hook: object | null = guard
  const renderer = {
    getDrawingBufferSize: (out: { set(w: number, h: number): void }) => out.set(64, 32),
    getRenderObjectFunction: () => hook,
    setRenderObjectFunction: (next: object | null) => {
      hook = next
    },
    renderObject() {},
  }
  const frame = { renderer } as never
  const active = (pass: IndirectAOScenePass) =>
    isActiveBeautyRenderHook(hook, scene, camera, pass.renderTarget, guard)
  const update = PassNode.prototype.updateBefore
  PassNode.prototype.updateBefore = function (this: PassNode) {
    if (this === inner) {
      expect(hook).toBeNull()
      expect(active(inner)).toBe(true)
      expect(active(outer)).toBe(false)
      expect(projectedBeautyTracker()).toBeUndefined()
      throw new Error('nested draw')
    }
    expect(hook).toBe(outer['renderBeautyObject'])
    expect(active(outer)).toBe(true)
    expect(isActiveBeautyRenderHook(hook, scene, camera, outer.renderTarget, () => {})).toBe(false)
    expect(
      isActiveBeautyRenderHook(hook, scene, new PerspectiveCamera(), outer.renderTarget, guard),
    ).toBe(false)
    const previous = hook
    hook = null
    expect(() => inner.updateBefore(frame)).toThrow('nested draw')
    hook = previous
    expect(active(outer)).toBe(true)
    throw new Error('outer draw')
  }
  try {
    expect(() => outer.updateBefore(frame)).toThrow('outer draw')
    expect(hook).toBe(guard)
    expect(active(outer)).toBe(false)
    expect(projectedBeautyTracker()).toBeUndefined()
  } finally {
    PassNode.prototype.updateBefore = update
    outer.dispose()
    inner.dispose()
  }
})

test('recording and replay hash the same projected meshes and notice a changed depth source', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  pass.trackBeautyDraws()
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  let hook: (typeof pass)['renderBeautyObject'] | null = null
  const renderer = {
    getDrawingBufferSize: (out: { set(w: number, h: number): void }) => out.set(64, 32),
    getRenderObjectFunction: () => hook,
    setRenderObjectFunction: (next: typeof hook) => {
      hook = next
    },
    renderObject() {},
  }
  const update = PassNode.prototype.updateBefore
  let recording = true
  PassNode.prototype.updateBefore = (() => {
    projectedBeautyTracker()!(mesh)
    if (recording)
      hook!(mesh, pass.scene, pass.camera, mesh.geometry, mesh.material, null, null, null)
  }) as typeof update
  const draw = () => {
    pass.updateBefore({ renderer } as never)
    return pass.contentKey
  }
  try {
    const key = draw()
    expect(Number.isFinite(key)).toBe(true)
    recording = false
    expect(draw()).toBe(key)
    mesh.geometry.attributes.position!.needsUpdate = true
    expect(draw()).not.toBe(key)
  } finally {
    PassNode.prototype.updateBefore = update
    mesh.geometry.dispose()
    mesh.material.dispose()
    pass.dispose()
  }
})

test('history AO skips producers while camera + draws are idle and re-runs on any change', () => {
  const camera = new PerspectiveCamera(50, 2, 0.1, 100)
  camera.position.set(0, 2, 6)
  camera.updateMatrixWorld()
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true })
  const history = pass['producers']!.history!
  const wall: FakeObject = {
    mesh: new Mesh(new BoxGeometry()),
    material: new MeshStandardMaterial(),
  }
  const { runs, frame } = harness(pass, [wall])

  frame() // first frame: no beauty depth yet
  expect(runs.length).toBe(0)
  expect(history.valid.value).toBe(0)
  frame() // AO from frame 1's depth
  expect(runs.length).toBe(3)
  expect(history.valid.value).toBe(1)
  frame()
  frame()
  expect(runs.length).toBe(3)
  expect(pass.aoSkippedFrames).toBe(2)

  // A moved object changes the draw hash: the next frame recomputes from the new depth.
  wall.mesh.position.x = 0.5
  frame()
  expect(runs.length).toBe(3)
  frame()
  expect(runs.length).toBe(6)

  // Zoom twice between frames: producers must reconstruct with the projection the depth was
  // RENDERED with, not the camera's current one.
  camera.fov = 40
  camera.updateProjectionMatrix()
  const renderedP0 = camera.projectionMatrix.elements[0]!
  frame() // beauty renders with fov 40 (producers still match the previous depth)
  camera.fov = 30
  camera.updateProjectionMatrix()
  frame()
  expect(runs.slice(-3)).toEqual([renderedP0, renderedP0, renderedP0])
  expect(camera.projectionMatrix.elements[0]).not.toBe(renderedP0)

  // A camera cut (10 m) invalidates the reprojected history for one frame.
  camera.position.x += 10
  camera.updateMatrixWorld()
  frame()
  expect(history.valid.value).toBe(0)
  frame()
  expect(history.valid.value).toBe(1)
  expect(history.view.value.equals(camera.matrixWorldInverse)).toBe(true)

  // Toggling AO off and on rebuilds every texture.
  const before = runs.length
  pass.renderAO = false
  frame()
  pass.renderAO = true
  frame()
  expect(runs.length).toBe(before + 3)
  pass.dispose()
})

test('AO that lacks a program is drawn again, and rests once it has them all', () => {
  const camera = new PerspectiveCamera(50, 2, 0.1, 100)
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true })
  const { runs, frame } = harness(pass, [
    { mesh: new Mesh(new BoxGeometry()), material: new MeshStandardMaterial() },
  ])
  frame()
  const [stage] = pass['producers']!.stages
  const { updateBefore } = stage!
  stage!.updateBefore = (nodeFrame) => {
    countSkippedDraw()
    return updateBefore.call(stage, nodeFrame)
  }
  for (const count of [3, 6, 9]) {
    frame()
    expect(runs.length).toBe(count)
  }
  stage!.updateBefore = updateBefore
  frame()
  frame()
  expect(runs.length).toBe(12)
  pass.dispose()
})

test('a still-running prepass (experiments) is cached while camera + draws are idle', () => {
  setExpAbFlagsForTests({ bentNormal: true })
  try {
    const camera = new PerspectiveCamera()
    camera.position.set(0, 1, 4)
    camera.updateMatrixWorld()
    const pass = new IndirectAOScenePass('color', new Scene(), camera)
    pass.enableIndirectAO(float(1), { frameHistory: true })
    const draws: FakeObject[] = [
      { mesh: new Mesh(new BoxGeometry()), material: new MeshStandardMaterial() },
    ]
    const { runs, frame } = harness(pass, draws)
    frame()
    frame()
    expect(runs.length).toBe(8)
    frame()
    frame()
    expect(runs.length).toBe(8)
    camera.position.z += 0.01
    camera.updateMatrixWorld()
    frame()
    expect(runs.length).toBe(12)
    // Material edits bump `version` and redraw the prepass (one frame late, as documented).
    draws[0]!.material.needsUpdate = true
    frame()
    frame()
    expect(runs.length).toBe(16)
    pass.dispose()

    // Snapshots (no frame history) redraw the exact same-frame prepass every capture.
    const snapshot = new IndirectAOScenePass('color', new Scene(), camera)
    snapshot.enableIndirectAO()
    const snap = harness(snapshot, draws)
    snap.frame()
    snap.frame()
    snap.frame()
    expect(snap.runs.length).toBe(12)
    snapshot.dispose()
  } finally {
    setExpAbFlagsForTests(null)
  }
})

test('draw signatures ignore TRAA jitter but flag deforming meshes as never idle', () => {
  const camera = new PerspectiveCamera()
  const key = cameraKey(camera, 64, 32)
  camera.projectionMatrix.elements[8] = 0.001
  camera.projectionMatrix.elements[9] = -0.001
  expect(cameraKey(camera, 64, 32)).toBe(key)
  expect(cameraKey(camera, 65, 32)).not.toBe(key)

  const signature = new DrawSignature()
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  signature.begin()
  signature.add(mesh, mesh.geometry, mesh.material)
  const first = signature.end()
  signature.begin()
  signature.add(mesh, mesh.geometry, mesh.material)
  expect(signature.end()).toBe(first)
  mesh.morphTargetInfluences = [0.5]
  signature.begin()
  signature.add(mesh, mesh.geometry, mesh.material)
  expect(signature.end()).toBeNaN()
})

test('the active indirect prefix and depth/normal inputs drive reuse independently of upload churn', () => {
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  const ids = new Uint32Array([0, 2, 1])
  const batch = Object.assign(mesh, {
    _indirectTexture: { version: 0, image: { data: ids } },
    _multiDrawCount: 2,
    getGeometryIdAt: (id: number) => id,
  })
  const hash = () => {
    const signature = new DrawSignature()
    signature.begin()
    signature.add(batch, batch.geometry, batch.material)
    return signature.end()
  }
  const first = hash()
  batch._indirectTexture.version++
  ids[2] = 5
  expect(hash()).toBe(first)
  ids[1] = 1
  const prefix = hash()
  expect(prefix).not.toBe(first)
  batch.geometry.attributes.normal!.needsUpdate = true
  const normal = hash()
  expect(normal).not.toBe(prefix)
  batch.material.normalMap = new Texture()
  const map = hash()
  expect(map).not.toBe(normal)
  batch.material.normalMap.needsUpdate = true
  expect(hash()).not.toBe(map)
})

test('history ownership, resize and clipping discard stale depth while lighting alone retains AO', () => {
  const camera = new PerspectiveCamera()
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true })
  const history = pass['producers']!.history!
  const { frame, size, runs } = harness(pass, [])
  frame()
  frame()
  expect(history.valid.value).toBe(1)
  invalidateHistory(camera, 'lighting')
  frame()
  expect(history.valid.value).toBe(1)
  expect(runs).toHaveLength(3)
  const bounds = new Box3().setFromObject(new Mesh(new BoxGeometry()))
  invalidateHistory(camera, 'clip', bounds)
  bounds.makeEmpty()
  expect(historyState(camera)?.bounds?.isEmpty()).toBe(false)
  expect(historyState(new PerspectiveCamera())).toBeUndefined()
  frame()
  expect(history.valid.value).toBe(0)
  frame()
  expect(history.valid.value).toBe(1)
  size.width *= 2
  frame()
  expect(history.valid.value).toBe(0)
  frame()
  expect(history.valid.value).toBe(1)
  const replacement = harness(pass, [])
  replacement.size.width = size.width
  replacement.frame()
  expect(history.valid.value).toBe(0)
  replacement.frame()
  expect(history.valid.value).toBe(1)
  pass.dispose()
})

test('orthographic jitter is stable, while a lens change or a quarter turn invalidates the source', () => {
  const camera = new OrthographicCamera()
  const key = cameraKey(camera, 128, 64)
  camera.projectionMatrix.elements[12] = 0.002
  camera.projectionMatrix.elements[13] = -0.004
  expect(cameraKey(camera, 128, 64)).toBe(key)
  camera.zoom = 1.5
  camera.updateProjectionMatrix()
  expect(cameraKey(camera, 128, 64)).not.toBe(key)
  expect(isCameraCut(new Matrix4(), new Matrix4().makeRotationZ(Math.PI / 2))).toBe(true)
})

test('120 stationary Ultra frames retain contacts through room publishing and TRAA jitter', () => {
  const camera = new PerspectiveCamera()
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true, primeHistory: true })
  const { frame, runs } = harness(pass, [
    { mesh: new Mesh(new BoxGeometry(0.03, 1, 0.03)), material: new MeshStandardMaterial() },
  ])
  frame()
  const history = pass['producers']!.history!
  expect(history.valid.value).toBe(2)
  expect(pass.aoRejectionNode).not.toBeNull()
  const generation = pass.generation
  for (let i = 0; i < 120; i++) {
    camera.projectionMatrix.elements[8] = Math.sin(i) / 1000
    camera.projectionMatrix.elements[9] = Math.cos(i) / 1000
    if (i % 20 === 0) invalidateHistory(camera, 'rooms')
    if (i % 15 === 0) invalidateHistory(camera, 'lighting')
    frame()
    expect(history.valid.value).toBe(1)
  }
  expect(pass.generation).toBe(generation)
  expect(pass.aoSkippedFrames).toBe(120)
  expect(runs).toHaveLength(3)
  expect(readAOHistory(camera)).toMatchObject({ aoInvalidations: 0, aoPrimes: 1, aoRejections: {} })
  camera.position.x = 0.1
  camera.updateMatrixWorld()
  frame()
  expect(history.valid.value).toBe(1)
  camera.position.x = 10
  camera.updateMatrixWorld()
  frame()
  expect(history.valid.value).toBe(2)
  expect(history.view.value.equals(camera.matrixWorldInverse)).toBe(true)
  frame()
  expect(history.valid.value).toBe(1)
  invalidateHistory(camera, 'clip')
  invalidateHistory(camera, 'lighting')
  frame()
  expect(history.valid.value).toBe(2)
  expect(readAOHistory(camera)).toMatchObject({
    aoInvalidations: 2,
    aoPrimes: 3,
    aoInvalidationReasons: { cut: 1, clip: 1 },
  })
  pass.dispose()
})

test('projection revisions retain sub-float noise and detect a real lens shift', () => {
  const start = new PerspectiveCamera().projectionMatrix
  const next = start.clone()
  next.elements[0]! += 1e-12
  expect(projectionChanged(start, next)).toBe(false)
  next.elements[8] = 0.01
  expect(projectionChanged(start, next)).toBe(true)
})

test('contact experiments keep history AO without a depth binding on constrained viewports', () => {
  setExpAbFlagsForTests({ contactShadows: true })
  try {
    for (const units of [16, 32]) {
      const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
      const renderer = { backend: { capabilities: { maxTextures: units } } }
      pass.enableIndirectAO(float(1), { frameHistory: true, renderer: renderer as never })
      expect(pass.usesFrameHistory).toBe(units === 16)
      expect('getSunContact' in (pass.contextNode!.value as object)).toBe(units > 16)
      pass.dispose()
    }
  } finally {
    setExpAbFlagsForTests(null)
  }
})

test('Ultra reprojects only the broad radius on alternate moving frames and settles once', () => {
  const camera = new PerspectiveCamera(55, 2, 0.1, 100)
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true, primeHistory: true })
  const { frame } = harness(pass, [])
  const { stages, history } = pass['producers']!
  const builder = {
    renderer: { samples: 0, getOutputBufferType: () => HalfFloatType },
    getSharedContext: () => ({}),
  }
  pass.setup(builder as never)
  const calls: number[] = []
  const gtao = stages.slice(0, 2) as GTAONode[]
  const shaderState = () =>
    gtao.map((stage) => [
      stage.samples.value,
      (stage as unknown as { _material: { version: number } })._material.version,
    ])
  const initial = shaderState()
  expect(gtao.map((stage) => [stage.radius.value, stage.samples.value])).toEqual([
    [0.24, 9],
    [1.15, 6],
  ])
  stages.forEach((stage, index) => {
    stage.updateBefore = () => {
      // Changing samples even temporarily would rebuild r187's shader in updateBefore.
      expect(shaderState()).toEqual(initial)
      calls.push(index)
    }
  })
  const draw = (dx = 0, capture = false) => {
    calls.length = 0
    camera.position.x += dx
    camera.updateMatrixWorld()
    pass.setViewportMotion(dx !== 0, capture)
    frame()
    return calls
  }
  try {
    const full = [0, 1, 2]
    const paced = [0, 2]
    expect(draw()).toEqual(full)
    const sourceProjection = camera.projectionMatrix.clone()
    camera.projectionMatrix.elements[8] = 0.001
    expect(draw(0.1)).toEqual([]) // Last depth is already cached at full quality.
    const sourceWorld = camera.matrixWorld.clone()
    expect(draw(0.1)).toEqual(paced)
    expect(history!.broadClip.value.equals(sourceProjection.multiply(sourceWorld))).toBe(true)
    expect(draw(0.1)).toEqual(full)
    expect(draw(0.1)).toEqual(paced)
    expect(draw()).toEqual(full)
    for (let i = 0; i < 120; i++) {
      camera.projectionMatrix.elements[8] = Math.sin(i) / 1000
      expect(draw()).toEqual([])
    }
    expect(readAOHistory(camera)).toMatchObject({ aoInvalidations: 0, aoPrimes: 1 })
    expect(draw(0.1)).toEqual([])
    expect(draw(0.1)).toEqual(paced)
    for (let i = 0; i < 4; i++) expect(draw(0.1, true)).toEqual(full)
    expect(draw(0.1)).toEqual(paced)
    expect(draw(10)).toEqual(full) // Cut: no stale broad source.
    expect(draw(0.1)).toEqual([])
    pass.renderAO = false
    expect(draw(0.1)).toEqual([])
    pass.renderAO = true
    expect(draw(0.1)).toEqual(full)
    pass.setup(builder as never)
    expect(shaderState()).toEqual(initial)
  } finally {
    pass.dispose()
  }
})

test('a paced frame cannot enter the idle cache when a tiny movement keeps the same depth key', () => {
  const camera = new PerspectiveCamera()
  camera.position.x = 1024
  camera.updateMatrixWorld()
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true, primeHistory: true })
  const { frame, runs } = harness(pass, [])
  try {
    frame()
    pass.setViewportMotion(true, false)
    camera.position.x += 0.125
    camera.updateMatrixWorld()
    frame()
    const depthKey = pass.contentKey
    // Above the viewport motion threshold but less than one float32 ULP at this origin.
    camera.position.x += 0.00002
    camera.updateMatrixWorld()
    frame()
    expect(pass.contentKey).toBe(depthKey)
    expect(runs).toHaveLength(5)
    pass.setViewportMotion(false, false)
    frame()
    expect(runs).toHaveLength(8)
    frame()
    expect(runs).toHaveLength(8)
    expect(readAOHistory(camera).aoInvalidations).toBe(0)
  } finally {
    pass.dispose()
  }
})

test('one-off snapshots always draw the full same-frame prepass and both GTAO radii', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  pass.enableIndirectAO()
  const { frame, runs } = harness(pass, [])
  try {
    pass.setViewportMotion(true, false)
    frame()
    frame()
    expect(runs).toHaveLength(8)
  } finally {
    pass.dispose()
  }
})

test('Ultra caps both Retina traces, preserves aspect and reuses stationary depth after resize', () => {
  const camera = new PerspectiveCamera()
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true, primeHistory: true })
  const { frame, size, runs } = harness(pass, [])
  const traces = pass['producers']!.stages.slice(0, 2) as GTAONode[]
  try {
    for (const [width, height] of [
      [2560, 1600],
      [3024, 1964],
      [1964, 3024],
      [3840, 2160],
      [1920, 1200],
      [1280, 800],
      [1, 1],
    ] as const) {
      size.width = width
      size.height = height
      frame()
      expect([pass.renderTarget.width, pass.renderTarget.height]).toEqual([width, height])
      for (const stage of traces) {
        stage.setSize(width, height)
        const texture = stage.getTextureNode().value
        expect(texture.width * texture.height).toBeLessThanOrEqual(960 * 600)
        expect(texture.width).toBeLessThanOrEqual(Math.round(width / 2))
        expect(texture.height).toBeLessThanOrEqual(Math.round(height / 2))
        const scale = Math.min(0.5, Math.sqrt(576000 / (width * height)))
        expect(Math.abs(texture.width - width * scale)).toBeLessThanOrEqual(2)
        expect(Math.abs(texture.height - height * scale)).toBeLessThanOrEqual(2)
        if (width === 2560) expect([texture.width, texture.height]).toEqual([960, 600])
        if (width === 1280) expect([texture.width, texture.height]).toEqual([640, 400])
        if (width === 1) expect([texture.width, texture.height]).toEqual([1, 1])
      }
      const invalidations = readAOHistory(camera).aoInvalidations
      const draws = runs.length
      for (let i = 0; i < 10; i++) frame()
      expect(runs).toHaveLength(draws)
      expect(readAOHistory(camera).aoInvalidations).toBe(invalidations)
    }
  } finally {
    pass.dispose()
  }
})

test('unchanged asset publications and non-depth overlays keep history until the visible geometry changes', () => {
  const camera = new PerspectiveCamera()
  const pass = new IndirectAOScenePass('color', new Scene(), camera)
  pass.enableIndirectAO(float(1), { frameHistory: true, primeHistory: true })
  const wall = { mesh: new Mesh(new BoxGeometry()), material: new MeshStandardMaterial() }
  const overlay = {
    mesh: new Mesh(new BoxGeometry()),
    material: new MeshStandardMaterial({ depthWrite: false, transparent: true }),
  }
  const { frame, runs } = harness(pass, [wall, overlay])
  frame()
  const generation = pass.generation
  for (let i = 0; i < 120; i++) {
    overlay.mesh.position.x += 0.1
    overlay.material.needsUpdate = true
    invalidateHistory(camera, 'content')
    frame()
  }
  expect(readAOHistory(camera)).toMatchObject({ aoInvalidations: 0, aoPrimes: 1 })
  expect(pass.generation).toBe(generation)
  expect(pass.aoSkippedFrames).toBe(120)
  expect(runs).toHaveLength(3)
  wall.mesh.geometry.attributes.position!.needsUpdate = true
  invalidateHistory(camera, 'content')
  frame()
  expect(pass.generation).toBe(generation + 1)
  expect(pass['producers']!.history!.valid.value).toBe(2)
  expect(runs).toHaveLength(6)
  expect(readAOHistory(camera)).toMatchObject({
    aoInvalidationReasons: { content: 1 },
    aoPrimes: 2,
  })
  invalidateHistory(camera, 'clip')
  invalidateHistory(camera, 'content')
  frame()
  expect(pass.generation).toBe(generation + 2)
  expect(readAOHistory(camera).aoPrimes).toBe(3)
  pass.dispose()
})
