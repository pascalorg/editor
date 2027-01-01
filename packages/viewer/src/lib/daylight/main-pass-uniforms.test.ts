import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  DirectionalLight,
  InstancedMesh,
  Mesh,
  PCFShadowMap,
  PerspectiveCamera,
  Scene,
  Texture,
} from 'three'
import {
  context,
  normalView,
  output,
  renderGroup,
  uniform,
  velocity as velocityNode,
} from 'three/tsl'
import {
  type ContextNode,
  LightsNode,
  MeshLambertNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
  RenderTarget,
  type UniformNode,
  WebGPURenderer,
} from 'three/webgpu'
import {
  getMainBeautyRenderTarget,
  getRenderImmutabilityEpoch,
  RenderImmutabilityController,
  setMainBeautyRenderTarget,
} from '../../engine/static-render-immutability'
import { applyPomFinish } from '../pbr-pom'
import { sceneLightingMask, scenePassMrt } from '../scene-pass-mrt'
import { cityLight } from './city-facade'
import { IndirectAOScenePass } from './indirect-ao'
import {
  getMainPassUniformTwins,
  installMainPass,
  withMainPassUniformOverrides,
} from './main-pass-uniforms'
import { installDaylightMaterialHooks } from './material-hooks'
import { daylightRoomContext } from './room-context'
import { roomProbeBindings } from './room-pmrem'
import { daylightRooms } from './rooms'
import { daylightUniforms, setDaylightRenderer } from './runtime'
import { contactShadowFilter, uShadowJitterPhase, uShadowMotion } from './shadow-pcss'
import { windowSky } from './sky'
import { attachUltraCsm } from './ultra-csm'
import { windowAdaptation, windowGlare, windowInView } from './window-radiance'

type AnyUniform = UniformNode<string, any> & { updateType: string }
type Loose = Record<string, any>

const EASED: Record<string, unknown> = {
  cameraY: daylightRooms.cameraY,
  lampView: daylightRooms.lampView,
  glowComp: daylightUniforms.glowComp,
  emitterExpInv: daylightUniforms.emitterExpInv,
  cameraOutside: daylightUniforms.cameraOutside,
  shadowMotion: uShadowMotion,
  shadowJitter: uShadowJitterPhase,
  roomFill: daylightUniforms.ultraRoomFill,
  fillFloor: daylightUniforms.ultraFillFloor,
  lampMood: daylightUniforms.ultraLampMood,
  giBlend: (daylightRooms.gi as unknown as Loose).blend,
  windowInView,
  windowGlare,
  skyPane: windowSky.pane,
}

function stubRenderer(): WebGPURenderer & Loose {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  // Real r187 WGSL in Bun: only the absent device and extension queries are replaced.
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, {
    renderer,
    extensions: { has: () => false, get: () => null },
    device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
  })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  return renderer
}

// Three looks for one behind each texture that another test file has built for WebGL. Bun has none.
globalThis.ImageBitmap ??= class {} as unknown as typeof ImageBitmap

const twinOf = (node: unknown, renderer?: object) =>
  getMainPassUniformTwins(renderer).get(node as Node)!() as AnyUniform

const hooksOf = (value: Loose) => Object.keys(value).filter((key) => key !== 'overrideNodes')

afterEach(() => setMainBeautyRenderTarget(null))

test('every twin is a stable uniform of the render group with the type of its base', () => {
  const twins = getMainPassUniformTwins(stubRenderer())
  for (const node of Object.values(EASED)) expect(twins.has(node as Node)).toBe(true)
  for (const [node, get] of twins) {
    const base = node as unknown as AnyUniform & Loose
    const twin = get() as AnyUniform
    expect(base.isUniformNode).toBe(true)
    expect(base.isTextureNode || base.isBufferNode).toBeFalsy()
    expect(twin).not.toBe(base)
    expect(twin.groupNode).toBe(renderGroup)
    expect(twin.nodeType).toBe(base.nodeType)
    expect(twin.updateType).toBe('render')
    expect(get()).toBe(twin)
  }
})

test('a twin copies the current value of its base on each render', () => {
  for (const node of getMainPassUniformTwins().keys()) {
    const base = node as unknown as AnyUniform
    const twin = twinOf(base)
    const before = base.value
    const next = typeof before === 'number' ? before + 0.375 : before.clone().addScalar(0.375)
    base.value = next
    try {
      twin.update({} as never)
      // Those with a callback of their own take its value, not the one written here.
      expect(twin.value).toEqual(base.value)
      if (base.updateType === 'none') expect(twin.value).toEqual(next)
    } finally {
      base.value = before
      twin.update({} as never)
    }
  }
})

test('the table layout twins repack the table first, as their base did', () => {
  const renderer = stubRenderer()
  const lut = daylightRooms.map.lut.forRenderer(renderer) as unknown as Loose
  const sync = spyOn(lut as { sync(): void }, 'sync').mockImplementation(() => {
    lut.width.value = 777
  })
  const width = twinOf(lut.width, renderer)
  width.update({} as never)
  expect(sync).toHaveBeenCalled()
  expect(width.value).toBe(777)
  for (const offset of Object.values(lut.offsets)) {
    sync.mockClear()
    twinOf(offset, renderer).update({} as never)
    expect(sync).toHaveBeenCalled()
  }
  const probes = roomProbeBindings(renderer)
  expect(getMainPassUniformTwins(renderer).has(probes.roomCount as unknown as Node)).toBe(true)
  // Another renderer has another table: its nodes must not be replaced by these.
  expect(getMainPassUniformTwins(stubRenderer()).has(lut.width)).toBe(false)
  sync.mockRestore()
})

test('the overrides join the context flat and leave the original alone', () => {
  const own = uniform(1)
  const replacement = () => uniform(2) as unknown as Node
  const getIndirect = () => null
  const base = context({
    getIndirect,
    overrideNodes: new Map([[own as unknown as Node, replacement]]),
  } as never) as unknown as ContextNode<Loose>
  const merged = withMainPassUniformOverrides(base).value as Loose
  expect(merged.getIndirect).toBe(getIndirect)
  expect(merged.overrideNodes.get(own)).toBe(replacement)
  expect(merged.overrideNodes.size).toBe(1 + getMainPassUniformTwins().size)
  expect((base.value as Loose).overrideNodes.size).toBe(1)
  expect(hooksOf(withMainPassUniformOverrides(null).value as Loose)).toEqual([])
})

test('the room context of captures and snapshots never carries the twins', () => {
  const room = daylightRoomContext() as unknown as ContextNode<Loose>
  withMainPassUniformOverrides(room, stubRenderer())
  expect(room.value as Loose).not.toHaveProperty('overrideNodes')
  expect(daylightRoomContext().value as Loose).not.toHaveProperty('overrideNodes')
})

test('installing the beauty pass keeps the room hooks through the ambient occlusion context', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  const epoch = getRenderImmutabilityEpoch()
  const room = daylightRoomContext() as unknown as ContextNode<Loose>
  installMainPass(pass, stubRenderer(), room)
  expect(getMainBeautyRenderTarget()).toBe(pass.renderTarget)
  expect(getRenderImmutabilityEpoch()).toBe(epoch + 1)
  pass.enableIndirectAO(undefined, { frameHistory: true })
  const value = pass.contextNode!.value as Loose
  for (const hook of hooksOf(room.value as Loose)) expect(value).toHaveProperty(hook)
  expect(value.overrideNodes.has(daylightRooms.cameraY)).toBe(true)

  const installed = getRenderImmutabilityEpoch()
  pass.setSize(64, 32)
  expect(getRenderImmutabilityEpoch()).toBeGreaterThan(installed)
  const resized = getRenderImmutabilityEpoch()
  pass.setSize(64, 32)
  expect(getRenderImmutabilityEpoch()).toBe(resized)
  pass.dispose()
})

test('a pass that was replaced refreshes nothing when it is resized or released', () => {
  const [old, next] = [0, 1].map(
    () => new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera()),
  ) as [IndirectAOScenePass, IndirectAOScenePass]
  for (const pass of [old, next]) installMainPass(pass, stubRenderer(), null)
  const epoch = getRenderImmutabilityEpoch()
  old.setSize(64, 32)
  old.dispose()
  expect(getRenderImmutabilityEpoch()).toBe(epoch)
  next.setSize(64, 32)
  expect(getRenderImmutabilityEpoch()).toBeGreaterThan(epoch)
  next.dispose()
})

test('without rooms the pass keeps no context, so its programs survive a pipeline rebuild', () => {
  const pass = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
  installMainPass(pass, stubRenderer(), null)
  expect(pass.contextNode).toBe(null)
  expect(getMainBeautyRenderTarget()).toBe(pass.renderTarget)
  pass.dispose()
})

type Surface = 'textured' | 'lamp' | 'glass' | 'frosted' | 'city'
const HOUSE = ['textured', 'lamp', 'glass', 'frosted'] as const

/** The skyline around the site: a Lambert mesh, told by the attribute of its facades. */
function geometryOf(surface: Surface) {
  const geometry = new BoxGeometry()
  if (surface !== 'city') return geometry
  for (const name of ['color', 'aFacade'])
    geometry.setAttribute(name, new BufferAttribute(new Float32Array(72), 3))
  return geometry
}

function materialOf(surface: Surface) {
  if (surface === 'city') return new MeshLambertNodeMaterial({ vertexColors: true })
  const material = new MeshStandardNodeMaterial({ map: new Texture(), normalMap: new Texture() })
  if (surface === 'textured') applyPomFinish(material, new Texture(), 0.045)
  if (surface === 'lamp') material.emissive.set(0xffcc88)
  if (surface === 'glass') {
    Object.assign(material, { map: null, normalMap: null, transparent: true, roughness: 0.1 })
    material.color.set(0x87ceeb)
    material.userData.isOpeningGlass = true
  }
  if (surface === 'frosted') {
    Object.assign(material, { map: null, normalMap: null, transparent: true, roughness: 0.6 })
    material.userData.isOpeningGlass = true
  }
  return material
}

type Build = {
  twins?: boolean
  surface?: Surface
  velocity?: boolean
  instances?: number
  /** Ultra's cascades in place of the sun's single map. */
  cascades?: boolean
}

/** Builds the real shader of a sunlit surface, in the beauty pass or as a capture draws it. */
function buildBeauty({
  twins = true,
  surface = 'textured',
  velocity = false,
  instances,
  cascades = false,
}: Build) {
  installDaylightMaterialHooks()
  const renderer = stubRenderer()
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const pass = new IndirectAOScenePass('color', scene, camera)
  const material = materialOf(surface)
  const mesh = instances
    ? new InstancedMesh(geometryOf(surface), material, instances)
    : new Mesh(geometryOf(surface), material)
  mesh.receiveShadow = true
  const sun = new DirectionalLight()
  sun.castShadow = true
  Object.assign(sun.shadow, { filterNode: contactShadowFilter })
  scene.add(mesh, sun)
  if (cascades) attachUltraCsm(sun, camera)
  setDaylightRenderer(renderer, true)
  try {
    const room = daylightRoomContext(true)
    const names = ['output', 'normal', 'lighting', 'bloomMask', ...(velocity ? ['velocity'] : [])]
    const target = new RenderTarget(8, 8, { count: names.length })
    for (const [i, name] of names.entries()) target.textures[i]!.name = name
    if (twins) installMainPass(pass, renderer, room as unknown as ContextNode<unknown>)
    else pass.contextNode = room as never
    pass.enableIndirectAO(undefined, { frameHistory: true })
    renderer.contextNode = pass.contextNode!
    renderer.setRenderTarget(target)
    renderer.setMRT(
      scenePassMrt({
        output,
        normal: normalView,
        lighting: sceneLightingMask(),
        bloomMask: sceneLightingMask(),
        ...(velocity && { velocity: velocityNode as unknown as Node }),
      }),
    )
    const builder = (renderer.backend as Loose).createNodeBuilder(mesh, renderer)
    builder.scene = scene
    builder.camera = camera
    builder.lightsNode = new LightsNode().setLights([sun])
    builder.build()
    const bound = new Set<unknown>()
    for (const { bindings } of builder.getBindings())
      for (const { uniforms } of bindings)
        for (const { nodeUniform } of uniforms ?? []) bound.add(nodeUniform.node)
    return { renderer, scene, camera, mesh, material, builder, bound, velocity }
  } finally {
    setDaylightRenderer(renderer, false)
  }
}

test('the built beauty shaders read the twins and none of their originals', () => {
  const reached = new Set<unknown>()
  for (const surface of HOUSE) {
    // The control: a capture of the same mesh reads the original nodes.
    const capture = buildBeauty({ surface, twins: false })
    const main = buildBeauty({ surface })
    const twins = getMainPassUniformTwins(main.renderer)
    // Booleans, not nodes: a failure would otherwise print the whole graph.
    for (const [node, twin] of twins) {
      expect(main.bound.has(node)).toBe(false)
      expect(main.builder.updateNodes.includes(node)).toBe(false)
      if (!capture.bound.has(node)) continue
      reached.add(node)
      expect(main.bound.has(twin())).toBe(true)
    }
  }
  const missed = Object.keys(EASED).filter((name) => !reached.has(EASED[name]))
  expect(missed).toEqual([])
})

test('no daylight input of an Ultra surface is uploaded once per draw', () => {
  const eye = { windowAdaptation, windowInView, windowGlare }
  const shadow = { uShadowMotion, uShadowJitterPhase }
  const inputs = { ...daylightUniforms, ...windowSky, ...eye, ...shadow, ...cityLight }
  const names = new Map(Object.entries(inputs).map(([name, node]) => [node as unknown, name]))
  for (const [name, node] of Object.entries(daylightRooms))
    if ((node as Loose | null)?.isUniformNode) names.set(node, name)
  for (const surface of [...HOUSE, 'city'] as const) {
    const { bound } = buildBeauty({ surface, cascades: true })
    const perDraw = [...bound].filter(
      (node) => names.has(node) && !(node as Loose).groupNode.shared,
    )
    expect(perDraw.map((node) => names.get(node))).toEqual([])
  }
})

/** Runs the controller over two draws of a really built program, one render per call. */
function drive({
  renderer,
  scene,
  camera,
  mesh,
  builder,
  velocity,
}: ReturnType<typeof buildBeauty>) {
  const target = getMainBeautyRenderTarget()!
  const frame: Loose = { renderer, scene, camera, renderId: 1, frameId: 1, time: 0, deltaTime: 0 }
  Object.assign(frame, { updateNode() {}, updateBeforeNode() {} })
  const nodes: Loose = {
    nodeFrame: frame,
    needsRefresh: () => 2,
    getNodeFrameForRender: (draw: Loose) => Object.assign(frame, draw.frame),
  }
  const state = {
    bindings: builder.getBindings(),
    updateNodes: builder.updateNodes,
    updateBeforeNodes: builder.updateBeforeNodes,
    updateAfterNodes: builder.updateAfterNodes,
  }
  const drawOf = (object: Mesh): Loose => ({
    object,
    material: object.material,
    camera,
    scene,
    geometry: object.geometry,
    context: { renderTarget: target, width: 8, height: 8 },
    frame: { object, material: object.material },
    _geometries: { attributes: { disposeVersion: 0 } },
    getNodeBuilderState: () => state,
    getVertexBuffers: () => [
      object.geometry.attributes.position,
      ...(object instanceof InstancedMesh ? [object.instanceMatrix] : []),
    ],
    getIndex: () => object.geometry.index,
  })
  const draws = [drawOf(mesh), drawOf(mesh.clone())]
  const controller = new RenderImmutabilityController()
  const getMRT = () => (velocity ? { has: (name: string) => name === 'velocity' } : null)
  const fake = { _nodes: nodes, getMRT } as unknown as WebGPURenderer
  return () => {
    frame.renderId++
    controller.begin(fake)
    const out = draws.map((draw) => nodes.needsRefresh(draw))
    controller.end()
    return { out, reasons: controller.stats.reasons }
  }
}

const idle = { out: [1, 0], reasons: {} }

test('real beauty programs are eligible: full once, then shared, then nothing', () => {
  for (const surface of ['textured', 'lamp', 'glass'] as const) {
    const built = buildBeauty({ surface })
    const render = drive(built)
    expect(render().reasons).toEqual({ 'first draw': 2 })
    expect(render()).toEqual(idle)
    // The camera only moves uniforms of the render group.
    const cameraY = daylightRooms.cameraY as unknown as AnyUniform
    cameraY.value += 1
    daylightUniforms.glowComp.value *= 1.1
    expect(render()).toEqual(idle)
    cameraY.value -= 1
    daylightUniforms.glowComp.value /= 1.1
    built.material.roughness = 0.123
    expect(render().reasons).toEqual({ material: 2 })
  }
})

test('a walk through an Ultra house redraws no surface in full', () => {
  const { ultraRoomFill, ultraFillFloor, ultraLampMood, ultraNightGlow } = daylightUniforms
  const eased = [uShadowJitterPhase, ultraFillFloor, ultraLampMood, ultraNightGlow, windowInView]
  const before = eased.map((node) => node.value)
  const fill = ultraRoomFill.value.clone()
  try {
    for (const surface of HOUSE) {
      const render = drive(buildBeauty({ surface, cascades: true }))
      expect(render().reasons).toEqual({ 'first draw': 2 })
      for (let step = 1; step <= 3; step++) {
        for (const node of eased) node.value = step / 7
        ultraRoomFill.value.addScalar(0.1)
        expect(render()).toEqual(idle)
      }
    }
  } finally {
    for (const [i, node] of eased.entries()) node.value = before[i]!
    ultraRoomFill.value.copy(fill)
  }
})

test('motion vectors and static instances stay eligible', () => {
  for (const build of [{ velocity: true }, { instances: 4 }, { velocity: true, instances: 4 }]) {
    const render = drive(buildBeauty(build))
    expect(render().reasons).toEqual({ 'first draw': 2 })
    if (build.velocity) expect(render().reasons).toEqual({ settle: 2 })
    expect(render()).toEqual(idle)
  }
})
