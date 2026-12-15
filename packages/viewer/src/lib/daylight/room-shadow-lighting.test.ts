import { expect, test } from 'bun:test'
import {
  BackSide,
  BoxGeometry,
  FrontSide,
  Layers,
  LinearSRGBColorSpace,
  Mesh,
  MeshStandardMaterial,
  NoToneMapping,
  PerspectiveCamera,
  Scene,
  SpotLight,
  SRGBColorSpace,
} from 'three'
// @ts-expect-error — internal Three module exported via package exports "./src/*" for NodeManager regression tests
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
// @ts-expect-error — internal Three module exported via package exports "./src/*" for RenderObject regression tests
import RenderObject from 'three/src/renderers/common/RenderObject.js'
import { context, lights, vec3 } from 'three/tsl'
import {
  CubeRenderTarget,
  Lighting,
  MRTNode,
  PassNode,
  RenderTarget,
  WebGPURenderer,
} from 'three/webgpu'
import { IndirectAOScenePass, indirectDiffuseAttachment } from './indirect-ao'
import {
  createBeautyLightingPrewarmer,
  deferDuringBeautyCompile,
  getRoomShadowSpots,
  hasVisibleRoomShadowSpots,
  installBindingsDisposeGuard,
  installGeometriesDisposeGuard,
  registerRoomShadowSpots,
  restoreRoomShadowSpotsVisible,
  setRoomShadowSpotsVisible,
  subscribeRoomShadowSpots,
} from './room-shadow-lighting'

test('room shadow spot registry tracks visibility, notifies listeners, and cleans up safely', () => {
  const scene = new Scene()
  const spots = [new SpotLight(), new SpotLight(), new SpotLight()]
  for (const spot of spots) {
    spot.visible = false
    spot.castShadow = true
  }

  let notifications = 0
  const unsub = subscribeRoomShadowSpots(scene, () => {
    notifications++
  })
  const unregister = registerRoomShadowSpots(scene, spots)
  try {
    expect(notifications).toBe(1)
    expect(getRoomShadowSpots(scene)).toEqual(spots)
    expect(hasVisibleRoomShadowSpots(scene)).toBe(false)

    spots[0]!.visible = true
    expect(hasVisibleRoomShadowSpots(scene)).toBe(true)

    const prev = setRoomShadowSpotsVisible(scene, false)
    expect(prev).toEqual([true, false, false])
    expect(hasVisibleRoomShadowSpots(scene)).toBe(false)

    restoreRoomShadowSpotsVisible(scene, prev)
    expect(spots.map((s) => s.visible)).toEqual([true, false, false])

    // Newer registration is not cleared by an older unregister callback.
    const nextSpots = [new SpotLight()]
    const unregisterNext = registerRoomShadowSpots(scene, nextSpots)
    unregister()
    expect(getRoomShadowSpots(scene)).toEqual(nextSpots)
    unregisterNext()
    expect(getRoomShadowSpots(scene)).toEqual([])
  } finally {
    unsub()
    unregister()
  }
})

test('IndirectAOScenePass retains two concrete Lighting instances, captures live state, and disposes once each', () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const spots = [new SpotLight(), new SpotLight(), new SpotLight()]
  for (const spot of spots) {
    spot.visible = false
    spot.castShadow = true
  }
  const unregister = registerRoomShadowSpots(scene, spots)

  const pass = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass)
  pass.enableRetainedRoomLighting()

  const exterior = pass.getLightingProfile('exterior')!
  const indoor = pass.getLightingProfile('indoor')!
  expect(exterior).toBeTruthy()
  expect(indoor).toBeTruthy()
  expect(indoor).not.toBe(exterior)
  expect(indoor.constructor).toBe(exterior.constructor)

  let exteriorDisposes = 0
  let indoorDisposes = 0
  const origExtDispose = exterior.dispose.bind(exterior)
  const origInDispose = indoor.dispose.bind(indoor)
  exterior.dispose = () => {
    exteriorDisposes++
    origExtDispose()
  }
  indoor.dispose = () => {
    indoorDisposes++
    origInDispose()
  }

  let firstLiveCalls = 0
  pass.setOnFirstLiveFrame(() => {
    firstLiveCalls++
  })

  const observedLightings: unknown[] = []
  let activeRT: RenderTarget | null = null
  let activeMRT: MRTNode | null = null
  const mockRenderer = {
    _callDepth: 0,
    toneMapping: NoToneMapping,
    outputColorSpace: LinearSRGBColorSpace,
    lighting: null as Lighting | null,
    contextNode: context({}),
    getOutputRenderTarget: () => null,
    getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(320, 240),
    getRenderTarget: () => activeRT,
    setRenderTarget: (rt: RenderTarget | null) => {
      activeRT = rt
    },
    getMRT: () => activeMRT,
    setMRT: (mrt: MRTNode | null) => {
      activeMRT = mrt
    },
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    transparent: true,
    opaque: true,
    render: () => {
      observedLightings.push(mockRenderer.lighting)
    },
  }
  const frame = { renderer: mockRenderer } as unknown as Parameters<typeof pass.updateBefore>[0]

  try {
    pass.updateBefore(frame)
    expect(observedLightings[0]).toBe(exterior)
    expect(firstLiveCalls).toBe(1)
    expect(pass.getLiveRenderState()).toEqual({
      rendered: true,
      callDepth: 1,
      toneMapping: NoToneMapping,
      outputColorSpace: LinearSRGBColorSpace,
    })

    spots[0]!.visible = true
    pass.updateBefore(frame)
    expect(observedLightings[1]).toBe(indoor)
    expect(firstLiveCalls).toBe(1)
  } finally {
    pass.dispose()
    unregister()
  }

  expect(exteriorDisposes).toBe(1)
  expect(indoorDisposes).toBe(1)
})

test('createBeautyLightingPrewarmer preserves live render state around async compile yields and skips unchanged meshes', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)

  const matA = new MeshStandardMaterial()
  const matB = new MeshStandardMaterial()
  const meshes: Mesh[] = []
  for (let i = 0; i < 14; i++) {
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), i === 0 ? matA : matB)
    mesh.layers.set(0)
    mesh.frustumCulled = true
    scene.add(mesh)
    meshes.push(mesh)
  }

  const spots = [new SpotLight(), new SpotLight(), new SpotLight()]
  for (const spot of spots) {
    spot.visible = false
    spot.castShadow = true
    scene.add(spot)
  }
  const unregister = registerRoomShadowSpots(scene, spots)

  const outerRT = new RenderTarget(16, 16)
  const beautyRT = new RenderTarget(320, 240)
  const beautyMRT = new MRTNode({})
  const outerContextNode = context({ outer: true })
  const passContextNode = context({ pass: true })
  const outerLighting = new Lighting()
  const exteriorLighting = new Lighting()
  const indoorLighting = new Lighting()

  let currentRT: RenderTarget | null = outerRT
  let currentMRT: MRTNode | null = null

  const recorded: Array<{
    targetObject: unknown
    lighting: unknown
    renderTarget: unknown
    mrt: unknown
    contextNode: unknown
    callDepthBeforeBegin: number
    callDepth: number
    toneMapping: number
    outputColorSpace: string
    spotsVisible: boolean[]
    allUnculled: boolean
    layerMask: number
  }> = []

  const yieldSnapshots: Array<{ duringPre: unknown; afterFinish: unknown }> = []

  const mockRenderer = {
    lighting: outerLighting,
    contextNode: outerContextNode,
    toneMapping: 4,
    outputColorSpace: SRGBColorSpace,
    _callDepth: -1,
    getRenderTarget: () => currentRT,
    setRenderTarget: (rt: RenderTarget | null) => {
      currentRT = rt
    },
    getMRT: () => currentMRT,
    setMRT: (mrt: MRTNode | null) => {
      currentMRT = mrt
    },
    _beginPreCompile(state: { renderTarget?: RenderTarget | null; mrt?: MRTNode | null }) {
      this._callDepth = (this._callDepth ?? -1) + 1
      if (state.mrt !== undefined) this.setMRT(state.mrt)
    },
    _finishPreCompile() {
      this._callDepth = (this._callDepth ?? 0) - 1
    },
    compileAsync(targetObject: unknown) {
      const state = { renderTarget: currentRT, mrt: currentMRT }
      const callDepthBeforeBegin = mockRenderer._callDepth
      mockRenderer._beginPreCompile(state)
      recorded.push({
        targetObject,
        lighting: mockRenderer.lighting,
        renderTarget: currentRT,
        mrt: currentMRT,
        contextNode: mockRenderer.contextNode,
        callDepthBeforeBegin,
        callDepth: mockRenderer._callDepth,
        toneMapping: mockRenderer.toneMapping,
        outputColorSpace: mockRenderer.outputColorSpace,
        spotsVisible: spots.map((s) => s.visible),
        allUnculled: meshes.every((m) => m.frustumCulled === false),
        layerMask: camera.layers.mask,
      })
      mockRenderer._finishPreCompile()

      return (async () => {
        await Promise.resolve()
        mockRenderer._beginPreCompile(state)
        yieldSnapshots.push({
          duringPre: {
            lighting: mockRenderer.lighting,
            contextNode: mockRenderer.contextNode,
            renderTarget: currentRT,
            toneMapping: mockRenderer.toneMapping,
            outputColorSpace: mockRenderer.outputColorSpace,
          },
          afterFinish: null,
        })
        mockRenderer._finishPreCompile()
        yieldSnapshots[yieldSnapshots.length - 1]!.afterFinish = {
          lighting: mockRenderer.lighting,
          contextNode: mockRenderer.contextNode,
          renderTarget: currentRT,
          mrt: currentMRT,
          toneMapping: mockRenderer.toneMapping,
          outputColorSpace: mockRenderer.outputColorSpace,
        }
      })()
    },
  } as unknown as WebGPURenderer & { _callDepth: number }

  let invalidations = 0
  const prewarmer = createBeautyLightingPrewarmer({
    renderer: mockRenderer,
    scene,
    camera,
    layers,
    invalidate: () => {
      invalidations++
    },
    scenePass: {
      renderTarget: beautyRT,
      getMRT: () => beautyMRT,
      lighting: exteriorLighting,
      hasDualRoomLighting: () => true,
      getLightingProfile: (profile) => (profile === 'indoor' ? indoorLighting : exteriorLighting),
      getPassContextNode: () => passContextNode,
      getLiveRenderState: () => ({
        rendered: true,
        callDepth: 1,
        toneMapping: NoToneMapping,
        outputColorSpace: LinearSRGBColorSpace,
      }),
    },
  })

  try {
    const compiled = await prewarmer.warmNow()
    expect(compiled).toBe(28)
    expect(invalidations).toBe(1)
    expect(recorded).toHaveLength(2)

    expect(recorded[0]).toMatchObject({
      targetObject: scene,
      lighting: exteriorLighting,
      renderTarget: beautyRT,
      mrt: beautyMRT,
      contextNode: passContextNode,
      callDepthBeforeBegin: 0,
      callDepth: 1,
      toneMapping: NoToneMapping,
      outputColorSpace: LinearSRGBColorSpace,
      spotsVisible: [false, false, false],
      allUnculled: true,
      layerMask: layers.mask,
    })
    expect(recorded[1]).toMatchObject({
      targetObject: scene,
      lighting: indoorLighting,
      renderTarget: beautyRT,
      mrt: beautyMRT,
      contextNode: passContextNode,
      callDepthBeforeBegin: 0,
      callDepth: 1,
      toneMapping: NoToneMapping,
      outputColorSpace: LinearSRGBColorSpace,
      spotsVisible: [true, true, true],
      allUnculled: true,
      layerMask: layers.mask,
    })

    // Sync restore guarantees live state is uncorrupted between async yields.
    expect(yieldSnapshots).toHaveLength(2)
    for (const snap of yieldSnapshots) {
      expect(snap.afterFinish).toEqual({
        lighting: outerLighting,
        contextNode: outerContextNode,
        renderTarget: outerRT,
        mrt: null,
        toneMapping: 4,
        outputColorSpace: SRGBColorSpace,
      })
    }
    expect(yieldSnapshots[1]!.duringPre).toEqual({
      lighting: indoorLighting,
      contextNode: passContextNode,
      renderTarget: beautyRT,
      toneMapping: NoToneMapping,
      outputColorSpace: LinearSRGBColorSpace,
    })

    expect(spots.map((s) => s.visible)).toEqual([false, false, false])
    expect(meshes.every((m) => m.frustumCulled)).toBe(true)
    expect(currentRT).toBe(outerRT)
    expect(currentMRT).toBeNull()
    expect((mockRenderer as unknown as { lighting: unknown }).lighting).toBe(outerLighting)
    expect((mockRenderer as unknown as { contextNode: unknown }).contextNode).toBe(outerContextNode)
    expect(mockRenderer._callDepth).toBe(-1)

    // Repeat call with no scene changes does zero compiles and zero invalidations.
    expect(await prewarmer.warmNow()).toBe(0)
    expect(recorded).toHaveLength(2)
    expect(invalidations).toBe(1)

    // Mutating one material version incrementally compiles only that mesh per profile.
    matA.version++
    expect(await prewarmer.warmNow()).toBe(2)
    expect(recorded).toHaveLength(4)
    expect(recorded[2]!.targetObject).toBe(meshes[0])
    expect(recorded[3]!.targetObject).toBe(meshes[0])
    expect(invalidations).toBe(2)

    prewarmer.dispose()
    matB.version++
    expect(await prewarmer.warmNow()).toBe(0)
  } finally {
    prewarmer.dispose()
    unregister()
    outerRT.dispose()
    beautyRT.dispose()
    matA.dispose()
    matB.dispose()
    for (const mesh of meshes) mesh.geometry.dispose()
  }
})

test('mid-yield disposal aborts remaining compileAsync items, returns settle promise, and defers geometry disposal', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat = new MeshStandardMaterial()
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat)
  mesh.layers.set(0)
  scene.add(mesh)

  const beautyRT = new RenderTarget(320, 240)
  const beautyMRT = new MRTNode({})
  let currentRT: RenderTarget | null = null
  let currentMRT: MRTNode | null = null
  let releaseYield!: () => void
  let resumedAfterDispose = false

  const mockGeometries = {
    deleteNodeAttributesCalled: 0,
    deleteNodeAttributes(_ro: unknown) {
      this.deleteNodeAttributesCalled++
    },
  }

  const mockRenderer = {
    lighting: new Lighting(),
    contextNode: context({}),
    toneMapping: NoToneMapping,
    outputColorSpace: SRGBColorSpace,
    _callDepth: -1,
    _geometries: mockGeometries,
    getRenderTarget: () => currentRT,
    setRenderTarget: (rt: RenderTarget | null) => {
      currentRT = rt
    },
    getMRT: () => currentMRT,
    setMRT: (mrt: MRTNode | null) => {
      currentMRT = mrt
    },
    _beginPreCompile(state: { renderTarget?: RenderTarget | null; mrt?: MRTNode | null }) {
      this._callDepth = (this._callDepth ?? -1) + 1
      if (state.mrt !== undefined) this.setMRT(state.mrt)
    },
    _finishPreCompile() {
      this._callDepth = (this._callDepth ?? 0) - 1
    },
    compileAsync() {
      const state = { renderTarget: currentRT, mrt: currentMRT }
      mockRenderer._beginPreCompile(state)
      mockRenderer._finishPreCompile()
      return (async () => {
        await new Promise<void>((resolve) => {
          releaseYield = resolve
        })
        mockRenderer._beginPreCompile(state)
        resumedAfterDispose = true
        mockRenderer._finishPreCompile()
      })()
    },
  } as unknown as WebGPURenderer & { _callDepth: number }

  let deferredDisposes = 0
  deferDuringBeautyCompile(() => {
    deferredDisposes++
  })
  expect(deferredDisposes).toBe(1)

  const pass = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass)
  const frame = {
    renderer: Object.assign(mockRenderer, {
      getOutputRenderTarget: () => null,
      getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(320, 240),
      autoClear: true,
      autoClearColor: true,
      autoClearDepth: true,
      autoClearStencil: true,
      transparent: true,
      opaque: true,
      render: () => {},
    }),
  } as unknown as Parameters<typeof pass.updateBefore>[0]
  pass.updateBefore(frame)

  const prewarmer = createBeautyLightingPrewarmer({
    renderer: mockRenderer,
    scene,
    camera,
    layers,
    invalidate: () => {},
    scenePass: Object.assign(pass, {
      renderTarget: beautyRT,
      getMRT: () => beautyMRT,
    }),
  })

  try {
    const warmPromise = prewarmer.warmNow()
    await Promise.resolve()

    deferDuringBeautyCompile(() => {
      deferredDisposes++
    })
    expect(deferredDisposes).toBe(1)

    // Guard skips unbuilt RenderObjects whose geometry is disposed mid-yield.
    installGeometriesDisposeGuard(mockGeometries)
    mockGeometries.deleteNodeAttributes({ _nodeBuilderState: null, attributes: null })
    expect(mockGeometries.deleteNodeAttributesCalled).toBe(0)
    mockGeometries.deleteNodeAttributes({ _nodeBuilderState: {}, attributes: null })
    expect(mockGeometries.deleteNodeAttributesCalled).toBe(1)

    const pending = prewarmer.dispose()
    expect(pending).not.toBeNull()
    expect(pass.isDisposed()).toBe(false)

    releaseYield()
    await pending
    await warmPromise

    expect(resumedAfterDispose).toBe(false)
    expect(deferredDisposes).toBe(2)
    expect(mockRenderer._callDepth).toBe(-1)
    expect(currentRT).toBeNull()
    expect(currentMRT).toBeNull()
  } finally {
    pass.dispose()
    expect(pass.isDisposed()).toBe(true)
    beautyRT.dispose()
    mat.dispose()
    mesh.geometry.dispose()
  }
})

test('restores _beginPreCompile, _finishPreCompile, and activeBeautyCompileCount when disposed before compileAsync or on synchronous throw', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat = new MeshStandardMaterial()
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat)
  mesh.layers.set(0)
  scene.add(mesh)

  const beautyRT = new RenderTarget(320, 240)
  const beautyMRT = new MRTNode({})
  let compileCalls = 0
  let shouldThrow = false
  const origBegin = () => {}
  const origFinish = () => {}

  const makeMockRenderer = () =>
    ({
      lighting: null,
      contextNode: null,
      toneMapping: 0,
      outputColorSpace: 'srgb',
      _callDepth: -1,
      getRenderTarget: () => null,
      setRenderTarget: () => {},
      getMRT: () => null,
      setMRT: () => {},
      _beginPreCompile: origBegin,
      _finishPreCompile: origFinish,
      compileAsync: () => {
        compileCalls++
        if (shouldThrow) throw new Error('sync compile boom')
        return Promise.resolve()
      },
      getOutputRenderTarget: () => null,
      getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(320, 240),
      autoClear: true,
      autoClearColor: true,
      autoClearDepth: true,
      autoClearStencil: true,
      transparent: true,
      opaque: true,
      render: () => {},
    }) as unknown as Parameters<typeof createBeautyLightingPrewarmer>[0]['renderer'] & {
      _beginPreCompile: () => void
      _finishPreCompile: () => void
    }

  const r1 = makeMockRenderer()
  const pass1 = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass1)
  pass1.updateBefore({ renderer: r1 } as unknown as Parameters<typeof pass1.updateBefore>[0])
  const origGetPassContext = pass1.getPassContextNode.bind(pass1)
  const prewarmer1 = createBeautyLightingPrewarmer({
    renderer: r1,
    scene,
    camera,
    layers,
    invalidate: () => {},
    scenePass: Object.assign(pass1, {
      renderTarget: beautyRT,
      getMRT: () => beautyMRT,
      getPassContextNode: (renderer: typeof r1) => {
        const ctx = origGetPassContext(renderer)
        pass1.dispose()
        return ctx
      },
    }),
  })

  const r2 = makeMockRenderer()
  const pass2 = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass2)
  pass2.updateBefore({ renderer: r2 } as unknown as Parameters<typeof pass2.updateBefore>[0])
  const prewarmer2 = createBeautyLightingPrewarmer({
    renderer: r2,
    scene,
    camera,
    layers,
    invalidate: () => {},
    scenePass: Object.assign(pass2, {
      renderTarget: beautyRT,
      getMRT: () => beautyMRT,
    }),
  })

  try {
    await prewarmer1.warmNow()
    expect(compileCalls).toBe(0)
    expect(r1._beginPreCompile).toBe(origBegin)
    expect(r1._finishPreCompile).toBe(origFinish)

    shouldThrow = true
    expect(await prewarmer2.warmNow()).toBe(0)
    expect(compileCalls).toBe(1)
    expect(r2._beginPreCompile).toBe(origBegin)
    expect(r2._finishPreCompile).toBe(origFinish)

    let immediateRan = false
    deferDuringBeautyCompile(() => {
      immediateRan = true
    })
    expect(immediateRan).toBe(true)
  } finally {
    pass1.dispose()
    pass2.dispose()
    beautyRT.dispose()
    mat.dispose()
    mesh.geometry.dispose()
  }
})

test('preserves _callDepth and beauty RT/MRT across r187 synchronous item-0 precompile over repeated runs', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat = new MeshStandardMaterial()
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat)
  mesh.layers.set(0)
  scene.add(mesh)

  const beautyRT = new RenderTarget(320, 240)
  const beautyMRT = new MRTNode({})
  let currentRT: RenderTarget | null = null
  let currentMRT: MRTNode | null = null
  const observations: Array<{ rt: RenderTarget | null; mrt: MRTNode | null; depth: number }> = []

  const r = {
    lighting: null as Lighting | null,
    contextNode: context({}),
    toneMapping: NoToneMapping,
    outputColorSpace: SRGBColorSpace,
    _callDepth: -1,
    _currentRenderContext: null as unknown,
    _precompilationState: null as Record<string, unknown> | null,
    getRenderTarget: () => currentRT,
    setRenderTarget: (rt: RenderTarget | null) => {
      currentRT = rt
    },
    getMRT: () => currentMRT,
    setMRT: (mrt: MRTNode | null) => {
      currentMRT = mrt
    },
    _beginPreCompile(state: Record<string, unknown>) {
      if (state.useFrameBufferTarget)
        this.setRenderTarget(state.renderTarget as RenderTarget | null)
      this.setMRT((state.mrt as MRTNode | null) ?? null)
      this._callDepth += 1
      state.previousRenderContext = this._currentRenderContext
      this._currentRenderContext = state.renderContext ?? null
      this._precompilationState = state
    },
    _finishPreCompile() {
      const st = this._precompilationState!
      if (st.useFrameBufferTarget) {
        this.setRenderTarget((st.outputRenderTarget as RenderTarget | null) ?? null)
      }
      this.setMRT((st.outputMRT as MRTNode | null) ?? null)
      this._currentRenderContext = st.previousRenderContext ?? null
      this._callDepth -= 1
      this._precompilationState = null
    },
    compileAsync() {
      // r187 begins projection pass, finishes it, then synchronously begins item 0 before awaiting.
      this._beginPreCompile({
        useFrameBufferTarget: true,
        renderTarget: beautyRT,
        outputRenderTarget: null,
        mrt: beautyMRT,
        outputMRT: null,
        renderContext: { tag: 'beauty' },
        item: null,
      })
      this._finishPreCompile()
      this._beginPreCompile({
        useFrameBufferTarget: true,
        renderTarget: beautyRT,
        outputRenderTarget: null,
        mrt: beautyMRT,
        outputMRT: null,
        renderContext: { tag: 'beauty' },
        item: { object: mesh, material: mat },
      })
      return (async () => {
        await Promise.resolve()
        observations.push({ rt: currentRT, mrt: currentMRT, depth: this._callDepth })
        this._finishPreCompile()
      })()
    },
    getOutputRenderTarget: () => null,
    getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(320, 240),
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    transparent: true,
    opaque: true,
    render: () => {},
  } as unknown as WebGPURenderer & { _callDepth: number; _precompilationState: unknown }

  const pass = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass)
  pass.updateBefore({ renderer: r } as unknown as Parameters<typeof pass.updateBefore>[0])

  const prewarmer = createBeautyLightingPrewarmer({
    renderer: r,
    scene,
    camera,
    layers,
    invalidate: () => {},
    scenePass: Object.assign(pass, { renderTarget: beautyRT, getMRT: () => beautyMRT }),
  })

  try {
    for (let i = 0; i < 3; i++) {
      mat.roughness = 0.1 * (i + 1)
      mat.needsUpdate = true
      expect(await prewarmer.warmNow()).toBe(1)
      expect(r._callDepth).toBe(-1)
      expect(currentRT).toBeNull()
      expect(currentMRT).toBeNull()
    }
    expect(observations).toEqual([
      { rt: beautyRT, mrt: beautyMRT, depth: 0 },
      { rt: beautyRT, mrt: beautyMRT, depth: 0 },
      { rt: beautyRT, mrt: beautyMRT, depth: 0 },
    ])
  } finally {
    pass.dispose()
    beautyRT.dispose()
    mat.dispose()
    mesh.geometry.dispose()
  }
})

test('unwinds active precompile state on async updateBefore rejection and restores live renderer', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat = new MeshStandardMaterial({ side: FrontSide })
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat)
  mesh.layers.set(0)
  scene.add(mesh)

  const beautyRT = new RenderTarget(320, 240)
  const beautyMRT = new MRTNode({})
  let currentRT: RenderTarget | null = null
  let currentMRT: MRTNode | null = null
  const outerCtx = { tag: 'outer' }
  const origBegin = function (this: Record<string, unknown>, state: Record<string, unknown>) {
    if (state.useFrameBufferTarget) currentRT = state.renderTarget as RenderTarget | null
    currentMRT = (state.mrt as MRTNode | null) ?? null
    const item = state.item as { material: MeshStandardMaterial; side: number } | null
    if (item) {
      state.materialSide = item.material.side
      item.material.side = item.side as typeof FrontSide
    }
    this._callDepth = (this._callDepth as number) + 1
    state.previousRenderContext = this._currentRenderContext
    this._currentRenderContext = state.renderContext
    this._precompilationState = state
  }
  const origFinish = function (this: Record<string, unknown>) {
    const st = this._precompilationState as Record<string, unknown>
    if (st.useFrameBufferTarget) currentRT = (st.outputRenderTarget as RenderTarget | null) ?? null
    currentMRT = (st.outputMRT as MRTNode | null) ?? null
    const item = st.item as { material: MeshStandardMaterial } | null
    if (item) item.material.side = st.materialSide as typeof FrontSide
    this._currentRenderContext = st.previousRenderContext
    this._callDepth = (this._callDepth as number) - 1
    this._precompilationState = null
  }

  const r = {
    lighting: null as Lighting | null,
    contextNode: context({}),
    toneMapping: NoToneMapping,
    outputColorSpace: SRGBColorSpace,
    _callDepth: -1,
    _currentRenderContext: outerCtx,
    _precompilationState: null as Record<string, unknown> | null,
    getRenderTarget: () => currentRT,
    setRenderTarget: (rt: RenderTarget | null) => {
      currentRT = rt
    },
    getMRT: () => currentMRT,
    setMRT: (mrt: MRTNode | null) => {
      currentMRT = mrt
    },
    _beginPreCompile: origBegin,
    _finishPreCompile: origFinish,
    compileAsync() {
      return (async () => {
        await Promise.resolve()
        this._beginPreCompile({
          useFrameBufferTarget: true,
          renderTarget: beautyRT,
          outputRenderTarget: null,
          mrt: beautyMRT,
          outputMRT: null,
          renderContext: { tag: 'item-2' },
          item: { object: mesh, material: mat, side: BackSide },
        })
        await Promise.resolve()
        throw new Error('async updateBefore failure')
      })()
    },
    getOutputRenderTarget: () => null,
    getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(320, 240),
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    transparent: true,
    opaque: true,
    render: () => {},
  } as unknown as WebGPURenderer & Record<string, unknown>

  const pass = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass)
  pass.updateBefore({ renderer: r } as unknown as Parameters<typeof pass.updateBefore>[0])

  const prewarmer = createBeautyLightingPrewarmer({
    renderer: r,
    scene,
    camera,
    layers,
    invalidate: () => {},
    scenePass: Object.assign(pass, { renderTarget: beautyRT, getMRT: () => beautyMRT }),
  })

  try {
    expect(await prewarmer.warmNow()).toBe(0)
    expect(currentRT).toBeNull()
    expect(currentMRT).toBeNull()
    expect(r._precompilationState).toBeNull()
    expect(r._currentRenderContext).toBe(outerCtx)
    expect(r._callDepth).toBe(-1)
    expect(mat.side).toBe(FrontSide)
    expect(r._beginPreCompile).toBe(origBegin)
    expect(r._finishPreCompile).toBe(origFinish)
  } finally {
    pass.dispose()
    beautyRT.dispose()
    mat.dispose()
    mesh.geometry.dispose()
  }
})

test('guards unbuilt binding disposal and aborts stale precompile items on mid-yield disposal', async () => {
  const mockBindings = {
    origDeleteCalls: 0,
    deletedKeys: [] as unknown[],
    delete(ro: unknown) {
      this.deletedKeys.push(ro)
    },
    deleteForRender(ro: { getBindings(): unknown[] }) {
      this.origDeleteCalls++
      ro.getBindings()
      this.delete(ro)
    },
  }
  let unbuiltGetBindingsCalls = 0
  const unbuiltRO = {
    _nodeBuilderState: null,
    _bindings: null,
    getBindings() {
      unbuiltGetBindingsCalls++
      return []
    },
  }
  const builtRO = {
    _nodeBuilderState: {},
    _bindings: [],
    getBindings() {
      return []
    },
  }

  installBindingsDisposeGuard(mockBindings)
  mockBindings.deleteForRender(unbuiltRO)
  expect(unbuiltGetBindingsCalls).toBe(0)
  expect(mockBindings.origDeleteCalls).toBe(0)
  expect(mockBindings.deletedKeys).toContain(unbuiltRO)

  mockBindings.deleteForRender(builtRO)
  expect(mockBindings.origDeleteCalls).toBe(1)
  expect(mockBindings.deletedKeys).toContain(builtRO)

  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat1 = new MeshStandardMaterial()
  const mesh1 = new Mesh(new BoxGeometry(1, 1, 1), mat1)
  mesh1.layers.set(0)
  scene.add(mesh1)

  const beautyRT = new RenderTarget(320, 240)
  const beautyMRT = new MRTNode({})
  let releaseYield!: () => void
  let beganDisposedItem = false

  const r = {
    lighting: null as Lighting | null,
    contextNode: context({}),
    toneMapping: NoToneMapping,
    outputColorSpace: SRGBColorSpace,
    _callDepth: -1,
    _geometries: { deleteNodeAttributes: () => {} },
    _bindings: mockBindings,
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    getMRT: () => null,
    setMRT: () => {},
    _beginPreCompile() {
      this._callDepth += 1
    },
    _finishPreCompile() {
      this._callDepth -= 1
    },
    compileAsync() {
      return (async () => {
        await new Promise<void>((resolve) => {
          releaseYield = resolve
        })
        this._beginPreCompile({ item: { object: mesh1, material: mat1 } } as never)
        beganDisposedItem = true
        this._finishPreCompile()
      })()
    },
    getOutputRenderTarget: () => null,
    getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(320, 240),
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    transparent: true,
    opaque: true,
    render: () => {},
  } as unknown as WebGPURenderer & { _callDepth: number }

  const pass = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass)
  pass.updateBefore({ renderer: r } as unknown as Parameters<typeof pass.updateBefore>[0])

  const prewarmer = createBeautyLightingPrewarmer({
    renderer: r,
    scene,
    camera,
    layers,
    invalidate: () => {},
    scenePass: Object.assign(pass, { renderTarget: beautyRT, getMRT: () => beautyMRT }),
  })

  try {
    const p = prewarmer.warmNow()
    await Promise.resolve()
    mesh1.removeFromParent()
    mesh1.geometry.dispose()
    mat1.dispose()
    releaseYield()
    expect(await p).toBe(0)
    expect(beganDisposedItem).toBe(false)
    expect(r._callDepth).toBe(-1)
  } finally {
    pass.dispose()
    beautyRT.dispose()
    mesh1.geometry.dispose()
    mat1.dispose()
  }
})

function createNodeManagerPrewarmHarness(options: {
  scene: Scene
  camera: PerspectiveCamera
  layers: Layers
  onYield: (context: {
    renderObject: RenderObject
    mesh: Mesh
    prewarmer: ReturnType<typeof createBeautyLightingPrewarmer>
  }) => Promise<void> | void
}) {
  const { scene, camera, layers, onYield } = options
  const beautyRT = new RenderTarget(320, 240)
  const beautyMRT = new MRTNode({})
  let currentRT: RenderTarget | null = null
  let currentMRT: MRTNode | null = null
  const updatedGeometries: Array<{ object: unknown; geometry: unknown }> = []
  const createdBuilders: Array<{ object: unknown; materialType: string }> = []
  const reportedErrors: unknown[] = []

  const backend = {
    isWebGPUBackend: true,
    createNodeBuilder(object: unknown) {
      return {
        scene: null,
        material: null as { type?: string } | null,
        camera: null,
        context: { material: null },
        lightsNode: null,
        environmentNode: null,
        fogNode: null,
        clippingContext: null,
        objectSpecific: false,
        vertexShader: 'vs',
        fragmentShader: 'fs',
        computeShader: null,
        updateNodes: [],
        updateBeforeNodes: [],
        updateAfterNodes: [],
        observer: null,
        hardwareClipping: false,
        transforms: [],
        getAttributesArray: () => [],
        getBindings: () => [],
        async buildAsync(yieldFn?: () => Promise<void>) {
          createdBuilders.push({ object, materialType: this.material?.type ?? 'unknown' })
          if (yieldFn) await yieldFn()
        },
        build() {
          createdBuilders.push({ object, materialType: this.material?.type ?? 'unknown' })
        },
      }
    },
  }

  let prewarmer!: ReturnType<typeof createBeautyLightingPrewarmer>
  const lightsNode = lights([])

  const r = {
    backend,
    debug: { onNodeBuilderCreated: null },
    info: { calls: 0 },
    shadowMap: { enabled: false, type: 0 },
    _currentSourceMaterial: null,
    lighting: { enabled: false } as unknown as Lighting,
    contextNode: context({}),
    toneMapping: NoToneMapping,
    outputColorSpace: SRGBColorSpace,
    _callDepth: -1,
    _currentRenderContext: null as unknown,
    _precompilationState: null as Record<string, unknown> | null,
    _geometries: {
      deleteNodeAttributes: () => {},
      deleteVertexState: () => {},
      updateForRender: (ro: { object: unknown; geometry: unknown }) => {
        updatedGeometries.push({ object: ro.object, geometry: ro.geometry })
      },
    },
    _bindings: { deleteForRender: () => {}, updateForRender: () => {} },
    _nodes: null as unknown,
    getOutputRenderTarget: () => null,
    getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(320, 240),
    getRenderTarget: () => currentRT,
    setRenderTarget: (rt: RenderTarget | null) => {
      currentRT = rt
    },
    getMRT: () => currentMRT,
    setMRT: (mrt: MRTNode | null) => {
      currentMRT = mrt
    },
    _beginPreCompile(state: Record<string, unknown>) {
      if (state.useFrameBufferTarget) {
        this.setRenderTarget((state.renderTarget as RenderTarget | null) ?? null)
      }
      this.setMRT((state.mrt as MRTNode | null) ?? null)
      this._callDepth += 1
      state.previousRenderContext = this._currentRenderContext
      this._currentRenderContext = state.renderContext ?? null
      this._precompilationState = state
    },
    _finishPreCompile() {
      const st = this._precompilationState!
      if (st.useFrameBufferTarget) {
        this.setRenderTarget((st.outputRenderTarget as RenderTarget | null) ?? null)
      }
      this.setMRT((st.outputMRT as MRTNode | null) ?? null)
      this._currentRenderContext = st.previousRenderContext ?? null
      this._callDepth -= 1
      this._precompilationState = null
    },
    async compileAsync(targetObject: Mesh | Scene, cam: PerspectiveCamera, sc: Scene) {
      const meshes: Mesh[] = []
      targetObject.traverseVisible((obj) => {
        const mesh = obj as Mesh
        if (mesh.isMesh && mesh.layers.test(cam.layers)) meshes.push(mesh)
      })
      const items = meshes.map((mesh) => ({
        object: mesh,
        material: mesh.material as MeshStandardMaterial,
        lightsNode,
        scene: sc,
        camera: cam,
        renderContext: { stateKey: 'beauty' },
        clippingContext: null,
        state: {
          useFrameBufferTarget: true,
          renderTarget: beautyRT,
          outputRenderTarget: null,
          mrt: beautyMRT,
          outputMRT: null,
          renderContext: { stateKey: 'beauty' },
          item: null as unknown,
        },
      }))
      for (const item of items) {
        item.state.item = item
        this._beginPreCompile(item.state)
        const ro = new RenderObject(
          nodes,
          this._geometries,
          this,
          item.object,
          item.material,
          sc,
          cam,
          item.lightsNode,
          item.renderContext,
          null,
        )
        ro.onDispose = () => {}
        const yieldPreCompile = async () => {
          const active = this._precompilationState!
          this._finishPreCompile()
          await onYield({ renderObject: ro, mesh: item.object, prewarmer })
          this._beginPreCompile(active)
        }
        await nodes.getForRenderAsync(ro, yieldPreCompile)
        this._geometries.updateForRender(ro)
        this._finishPreCompile()
      }
    },
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    transparent: true,
    opaque: true,
    render: () => {},
  } as unknown as WebGPURenderer & {
    _callDepth: number
    _precompilationState: unknown
  }

  const nodes = new NodeManager(r, backend)
  nodes.getCustomProgramCacheKey = () => '0'
  nodes._reportBuildError = (e: unknown) => {
    reportedErrors.push(e)
  }
  ;(r as unknown as { _nodes: NodeManager })._nodes = nodes

  const pass = new IndirectAOScenePass(PassNode.COLOR, scene, camera, { samples: 0 })
  indirectDiffuseAttachment(pass)
  pass.updateBefore({ renderer: r } as unknown as Parameters<typeof pass.updateBefore>[0])

  prewarmer = createBeautyLightingPrewarmer({
    renderer: r,
    scene,
    camera,
    layers,
    invalidate: () => {},
    scenePass: Object.assign(pass, { renderTarget: beautyRT, getMRT: () => beautyMRT }),
  })

  return {
    r,
    nodes,
    pass,
    beautyRT,
    prewarmer,
    updatedGeometries,
    createdBuilders,
    reportedErrors,
    getCurrentRT: () => currentRT,
    getCurrentMRT: () => currentMRT,
  }
}

test('NodeManager path aborts before compilation when attached mesh swaps and disposes geometry mid-yield', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat = new MeshStandardMaterial()
  const geoA = new BoxGeometry(1, 1, 1)
  const geoB = new BoxGeometry(2, 2, 2)
  const mesh = new Mesh(geoA, mat)
  mesh.layers.set(0)
  scene.add(mesh)

  let firstRenderObject: RenderObject | null = null
  let didSwap = false
  const harness = createNodeManagerPrewarmHarness({
    scene,
    camera,
    layers,
    onYield: ({ renderObject, mesh: itemMesh }) => {
      if (!didSwap && itemMesh === mesh) {
        didSwap = true
        firstRenderObject = renderObject
        itemMesh.geometry = geoB
        geoA.dispose()
      }
    },
  })

  try {
    expect(await harness.prewarmer.warmNow()).toBe(0)
    expect(harness.updatedGeometries).toEqual([])
    expect(harness.createdBuilders.some((b) => b.materialType === 'NodeMaterial')).toBe(false)
    expect(harness.reportedErrors).toEqual([])
    expect(harness.nodes.get(firstRenderObject!).nodeBuilderState).toBeUndefined()
    expect(harness.r._callDepth).toBe(-1)
    expect(harness.getCurrentRT()).toBeNull()
    expect(harness.getCurrentMRT()).toBeNull()

    expect(await harness.prewarmer.warmNow()).toBe(1)
    expect(harness.updatedGeometries).toEqual([{ object: mesh, geometry: geoB }])
  } finally {
    harness.pass.dispose()
    harness.beautyRT.dispose()
    geoA.dispose()
    geoB.dispose()
    mat.dispose()
  }
})

test('full-scene prewarm sweep watches previously warmed meshes and rejects stale geometry swaps', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat0 = new MeshStandardMaterial()
  const mat1 = new MeshStandardMaterial({ side: BackSide })
  const geo0Old = new BoxGeometry(1, 1, 1)
  const geo0New = new BoxGeometry(1.5, 1.5, 1.5)
  const mesh0 = new Mesh(geo0Old, mat0)
  mesh0.layers.set(0)
  scene.add(mesh0)

  let swapOnSweep = false
  let triggerMesh: Mesh | null = null
  const extraMeshes: Mesh[] = []
  const harness = createNodeManagerPrewarmHarness({
    scene,
    camera,
    layers,
    onYield: ({ mesh: itemMesh }) => {
      if (swapOnSweep && itemMesh === triggerMesh) {
        swapOnSweep = false
        mesh0.geometry = geo0New
        geo0Old.dispose()
      }
    },
  })

  try {
    expect(await harness.prewarmer.warmNow()).toBe(1)
    harness.updatedGeometries.length = 0

    // Place extra meshes before mesh0 so a subsequent full-scene sweep yields before reaching mesh0,
    // which is already warmed and therefore absent from the unwarmed candidate list.
    mesh0.removeFromParent()
    for (let i = 0; i < 14; i++) {
      const m = new Mesh(new BoxGeometry(1, 1, 1), mat1)
      m.layers.set(0)
      scene.add(m)
      extraMeshes.push(m)
    }
    scene.add(mesh0)
    triggerMesh = extraMeshes[0]!

    swapOnSweep = true
    expect(await harness.prewarmer.warmNow()).toBe(0)
    expect(swapOnSweep).toBe(false)
    expect(harness.updatedGeometries.some((entry) => entry.object === mesh0)).toBe(false)
    expect(harness.createdBuilders.some((b) => b.materialType === 'NodeMaterial')).toBe(false)
    expect(harness.reportedErrors).toEqual([])
  } finally {
    harness.pass.dispose()
    harness.beautyRT.dispose()
    geo0Old.dispose()
    geo0New.dispose()
    for (const m of extraMeshes) m.geometry.dispose()
    mat0.dispose()
    mat1.dispose()
  }
})

test('mid-build dispose cancels NodeManager.getForRenderAsync without fallback NodeMaterial or symbol coercion', async () => {
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.1, 100)
  const layers = new Layers()
  layers.set(0)
  const mat = new MeshStandardMaterial()
  const geo = new BoxGeometry(1, 1, 1)
  const mesh = new Mesh(geo, mat)
  mesh.layers.set(0)
  scene.add(mesh)

  let capturedRO: RenderObject | null = null
  const harness = createNodeManagerPrewarmHarness({
    scene,
    camera,
    layers,
    onYield: ({ renderObject, prewarmer }) => {
      capturedRO = renderObject
      prewarmer.dispose()
    },
  })

  try {
    expect(await harness.prewarmer.warmNow()).toBe(0)
    expect(harness.updatedGeometries).toEqual([])
    expect(harness.createdBuilders.some((b) => b.materialType === 'NodeMaterial')).toBe(false)
    expect(harness.reportedErrors).toEqual([])
    expect(harness.nodes.get(capturedRO!).nodeBuilderState).toBeUndefined()
    expect(harness.r._callDepth).toBe(-1)
    expect(harness.getCurrentRT()).toBeNull()
    expect(harness.getCurrentMRT()).toBeNull()
  } finally {
    harness.pass.dispose()
    harness.beautyRT.dispose()
    geo.dispose()
    mat.dispose()
  }
})

// Keep r187's actual projection, background insertion, compile queue and render-tree
// mutations. Stub only GPU initialization, shader builds and resource uploads.
test('r187 prewarm handles an unparented background, material visibility and failed render hooks', async () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  const r = renderer as any
  r.backend.init = async () => {
    r.backend.renderer = renderer
  }
  await renderer.init()
  r._animation.setContext(null)
  const compiled: string[] = []
  r._textures.updateRenderTarget = () => {}
  r._nodes.getForRenderAsync = async () => {}
  r._nodes.updateBefore = r._nodes.updateForRender = r._nodes.updateAfter = () => {}
  r._geometries.updateForRender = r._bindings.updateForRender = () => {}
  r._pipelines.getForRender = ({ object }: { object: Mesh }) => compiled.push(object.name)

  const scene = new Scene()
  scene.backgroundNode = vec3(0.1, 0.2, 0.3)
  const materials = [new MeshStandardMaterial(), new MeshStandardMaterial()]
  for (const material of materials) material.visible = false
  const mesh = new Mesh(new BoxGeometry(), materials)
  mesh.name = 'receiver'
  mesh.position.z = -3
  scene.add(mesh)
  const cube = new CubeRenderTarget(32)
  const mrt = new MRTNode({})
  renderer.setRenderTarget(cube, 4, 2)
  renderer.setMRT(mrt)
  const beauty = new RenderTarget(16, 16)
  const lighting = new Lighting()
  const prewarmer = createBeautyLightingPrewarmer({
    renderer,
    scene,
    camera: new PerspectiveCamera(),
    layers: new Layers(),
    invalidate: () => {},
    scenePass: {
      renderTarget: beauty,
      getMRT: () => null,
      lighting,
      hasDualRoomLighting: () => false,
      getLightingProfile: () => lighting,
      getPassContextNode: () => null,
      getLiveRenderState: () => ({
        rendered: true,
        callDepth: 0,
        toneMapping: null,
        outputColorSpace: null,
      }),
    },
  })
  const renderState = () => [
    r._compilationPromises,
    r._handleObjectFunction,
    r._currentRenderObjectFunction,
    r._currentRenderContext,
    r._callDepth,
    r._precompilationState,
    r._nodes.nodeFrame.renderId,
    r._beginPreCompile,
    r._finishPreCompile,
    r._nodes.getForRenderAsync,
    r._nodes._createNodeBuilder,
    renderer.getRenderTarget(),
    renderer.getActiveCubeFace(),
    renderer.getActiveMipmapLevel(),
    renderer.getMRT(),
  ]
  const original = renderState()
  const checkRestored = () => {
    for (const [i, value] of renderState().entries()) expect(value).toBe(original[i])
    expect(mesh.frustumCulled).toBe(true)
  }
  try {
    expect(await prewarmer.warmNow()).toBe(0)
    expect(compiled).toEqual([])
    materials[0]!.visible = true
    expect(await prewarmer.warmNow()).toBe(1)
    expect(compiled).toEqual(['Background.mesh', 'receiver'])
    expect(await prewarmer.warmNow()).toBe(0)
    checkRestored()

    materials[1]!.visible = true
    const beforeRender = mesh.onBeforeRender
    let throws = 0
    mesh.onBeforeRender = () => {
      throws++
      throw new Error('injected onBeforeRender failure')
    }
    expect(await prewarmer.warmNow()).toBe(0)
    expect(throws).toBe(1)
    checkRestored()
    mesh.onBeforeRender = beforeRender
    compiled.length = 0
    expect(await prewarmer.warmNow()).toBe(1)
    expect(compiled).toEqual(['Background.mesh', 'receiver', 'receiver'])
    checkRestored()
  } finally {
    await prewarmer.dispose()
    scene.backgroundNode.dispose()
    mesh.geometry.dispose()
    for (const material of materials) material.dispose()
    cube.dispose()
    beauty.dispose()
    lighting.dispose()
    await renderer.dispose()
  }
})
