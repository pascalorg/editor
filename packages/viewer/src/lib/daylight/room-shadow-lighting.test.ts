import { expect, test } from 'bun:test'
import {
  BoxGeometry,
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
import { context } from 'three/tsl'
import { Lighting, MRTNode, PassNode, RenderTarget, type WebGPURenderer } from 'three/webgpu'
import { IndirectAOScenePass, indirectDiffuseAttachment } from './indirect-ao'
import {
  createBeautyLightingPrewarmer,
  getRoomShadowSpots,
  hasVisibleRoomShadowSpots,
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
