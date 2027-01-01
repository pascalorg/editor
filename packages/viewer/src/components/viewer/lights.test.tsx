import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DoorNode,
  type SitePresentation,
  sceneRegistry,
  useScene,
  WindowNode,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import type { ReactNode } from 'react'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  Color,
  type DirectionalLight,
  Group,
  InstancedMesh,
  LOD,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  type Scene,
  SpotLight,
  type Texture,
  Vector3,
} from 'three'
import { vec3 } from 'three/tsl'
import { LightsNode, type WebGPURenderer } from 'three/webgpu'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { RenderBundles } from '../../engine/render-bundles'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import type { DaylightAtmosphereSource } from '../../lib/daylight/look'
import { GatedSpotLightNode } from '../../lib/daylight/room-spot-gate'
import { daylightRooms } from '../../lib/daylight/rooms'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { contactShadowFilter } from '../../lib/daylight/shadow-pcss'
import { setKeyLightDirectionOverride } from '../../lib/key-light-override'
import { LayerPassIndex } from '../../lib/layer-pass'
import { SHADOW_ONLY_LAYER } from '../../lib/layers'
import { perfPendingWork } from '../../lib/perf-pending-work'
import { renderWithSceneMatrices } from '../../lib/scene-matrices'
import {
  advanceShadowFrame,
  markCachedShadows,
  readShadowCacheStats,
  resetShadowCacheStatsForTests,
} from '../../lib/shadow-cache'
import { setInteriorHold } from '../../lib/shadow-only'
import useViewer from '../../store/use-viewer'
import { updateDoorMesh } from '../../systems/door/door-system'
import * as roofSystem from '../../systems/roof/roof-system'
import { updateWindowMesh } from '../../systems/window/window-system'
import { Lights } from './lights'
import { SceneAtmosphere, type SceneAtmosphereSource } from './scene-atmosphere'

const authored: SitePresentation = {
  shadows: true,
  lighting: {
    lights: [
      {
        position: [-18, 35, 20],
        target: [0, 0, 0],
        color: '#fff4df',
        intensity: 2.7,
        castShadow: true,
        shadow: {
          intensity: 1,
          mapSize: 4096,
          bias: -0.0002,
          normalBias: 0.015,
          radius: 1,
          camera: { left: -26, right: 26, top: 26, bottom: -26, near: 0.5, far: 500 },
        },
      },
    ],
  },
}
let previous: ReturnType<typeof useViewer.getState>
let previousSceneState: ReturnType<typeof useScene.getState>
let context: Mesh

beforeEach(() => {
  previous = useViewer.getState()
  previousSceneState = useScene.getState()
  useScene.setState({ nodes: {}, dirtyNodes: new Set() })
  context = new Mesh(new BoxGeometry(300, 0.1, 300))
  sceneRegistry.nodes.set('item_shadow-test-context', context)
  useViewer.getState().setProjectId('project_shadow-test')
  useViewer.getState().setProjectPresentation(authored)
})

afterEach(() => {
  sceneRegistry.nodes.delete('item_shadow-test-context')
  context.geometry.dispose()
  useViewer.setState(previous, true)
  useScene.setState(previousSceneState, true)
  setKeyLightDirectionOverride(null)
})

test('authored shadow coverage survives distant ground, then returns to automatic fitting with the project look', async () => {
  const renderer = await create(<Lights />)
  try {
    await renderer.advanceFrames(1, 0.016)
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    expect(light.position.toArray()).toEqual([-18, 35, 20])
    expect(light.target.position.toArray()).toEqual([0, 0, 0])
    expect(light.shadow.camera).toMatchObject({
      left: -26,
      right: 26,
      top: 26,
      bottom: -26,
      near: 0.5,
      far: 500,
    })
    expect(light.shadow.mapSize.toArray()).toEqual([4096, 4096])
    expect(light.shadow).toMatchObject({
      intensity: 1,
      bias: -0.0002,
      normalBias: 0.015,
      radius: 1,
    })
    expect(light.shadow.autoUpdate).toBe(false)
    await act(async () => {
      useViewer.getState().setProjectPresentation({
        shadows: true,
        lighting: {
          lights: [{ position: [10, 10, 10], color: '#ffffff', intensity: 4, castShadow: true }],
        },
      })
    })
    await renderer.advanceFrames(1, 0.016)
    expect(light.shadow.camera.right).toBeGreaterThan(100)
    expect(light.shadow.mapSize.toArray()).toEqual([2048, 2048])
    expect(light.shadow).toMatchObject({ autoUpdate: false, filterNode: contactShadowFilter })
    light.shadow.needsUpdate = false
    await renderer.advanceFrames(2, 0.016)
    expect(light.shadow.needsUpdate).toBe(false)
    setKeyLightDirectionOverride([0, 1, 0])
    await renderer.advanceFrames(1, 0.016)
    expect(light.shadow.needsUpdate).toBe(true)
    expect(light.shadow.normalBias).not.toBe(0.015)
    expect(light.shadow.bias).not.toBe(-0.0002)
  } finally {
    await renderer.unmount()
  }
})

test('a cached non-daylight map refreshes for instance edits and vertex-buffer revisions', async () => {
  const mesh = new InstancedMesh(context.geometry, undefined, 1)
  const renderer = await create(
    <>
      <Lights />
      <primitive object={mesh} castShadow />
    </>,
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    for (const edit of [
      () => {
        mesh.instanceMatrix.needsUpdate = true
      },
      () => {
        mesh.geometry.attributes.position!.needsUpdate = true
      },
      () => {
        mesh.visible = false
      },
    ]) {
      light.shadow.needsUpdate = false
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(false)
      edit()
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(true)
    }
  } finally {
    await renderer.unmount()
  }
})

test('a capture can temporarily aim an authored light without losing its saved pose or frustum', async () => {
  const renderer = await create(<Lights />)
  try {
    setKeyLightDirectionOverride([1, 0, 0])
    await renderer.advanceFrames(1, 0.016)
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    expect(light.position.x).toBeCloseTo(Math.hypot(-18, 35, 20))
    expect(light.position.y).toBe(0)
    expect(light.position.z).toBe(0)
    expect(light.shadow.camera.right).toBe(26)
    setKeyLightDirectionOverride(null)
    await renderer.advanceFrames(1, 0.016)
    expect(light.position.toArray()).toEqual([-18, 35, 20])
  } finally {
    await renderer.unmount()
  }
})

test('an atmosphere owns the light while mounted and releases back to the authored shadow', async () => {
  const source: SceneAtmosphereSource = {
    skyRadiance: () => vec3(1),
    reflectionRadiance: () => vec3(1),
    fogRadiance: () => vec3(1),
    environmentNode: vec3(1),
    sunDirection: new Vector3(1, 1, 1).normalize(),
    sunColor: new Color('#ffffff'),
    sunIntensity: 2,
    moonDirection: new Vector3(-1, -1, -1).normalize(),
    moonColor: new Color('#ffffff'),
    moonIntensity: 0,
    skyColor: new Color('#ffffff'),
    groundColor: new Color('#ffffff'),
    hemisphereIntensity: 1,
    ambientIntensity: 0,
    exposure: 1,
    fogStart: 50,
    fogEnd: 100,
  }
  const renderer = await create(
    <>
      <SceneAtmosphere source={source} />
      <Lights />
    </>,
  )
  try {
    await renderer.advanceFrames(1, 0.016)
    const light = renderer.scene.findAllByType('DirectionalLight')[0]!.instance as DirectionalLight
    expect(light.shadow.camera.right).toBeGreaterThan(100)
    expect(light.shadow.mapSize.toArray()).toEqual([2048, 2048])
    await renderer.update(<Lights />)
    await renderer.advanceFrames(1, 0.016)
    const restored = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    expect(restored.shadow.camera.right).toBe(26)
    expect(restored.shadow.mapSize.toArray()).toEqual([4096, 4096])
    expect(restored.position.toArray()).toEqual([-18, 35, 20])
  } finally {
    await renderer.unmount()
  }
})

test.each(['full', 'cut'] as const)(
  'daylight %s shadows coalesce clipped changes and reuse the whole-building map',
  async (mode) => {
    useViewer.getState().setSectionShadows(mode)
    const source = {
      skyRadiance: () => vec3(1),
      reflectionRadiance: () => vec3(1),
      fogRadiance: () => vec3(1),
      environmentNode: vec3(1),
      sunDirection: new Vector3(0, 1, 0),
      sunColor: new Color('#ffffff'),
      sunIntensity: 2,
      moonDirection: new Vector3(0, -1, 0),
      moonColor: new Color('#ffffff'),
      moonIntensity: 0,
      skyColor: new Color('#ffffff'),
      groundColor: new Color('#ffffff'),
      hemisphereIntensity: 1,
      ambientIntensity: 0,
      exposure: 1,
      fogStart: 50,
      fogEnd: 100,
      whiteBalance: new Vector3(1, 1, 1),
      elevation: 90,
      shadow: { mapSize: 1024, bias: -0.0005, normalBias: 0.08, radius: 2 },
    }
    const renderer = await create(
      <>
        <SceneAtmosphere source={source} />
        <Lights />
      </>,
    )
    try {
      await renderer.advanceFrames(3, 0.016)
      const light = renderer.scene.findAllByType('DirectionalLight')[0]!
        .instance as DirectionalLight
      light.shadow.needsUpdate = false
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(false)
      for (const change of [
        () => useViewer.getState().setSectionEnabled(true),
        () => useViewer.getState().setSectionAxis('x'),
        () => useViewer.getState().setSectionPosition(3),
        () => useViewer.getState().setSectionFlipped(true),
        () => useViewer.getState().setWalkthroughMode(true),
        () => useViewer.getState().setWalkthroughMode(false),
      ]) {
        change()
        expect(light.shadow.needsUpdate).toBe(false)
        await renderer.advanceFrames(1, 0.016)
        expect(light.shadow.needsUpdate).toBe(mode === 'cut')
        light.shadow.needsUpdate = false
        await renderer.advanceFrames(1, 0.016)
        expect(light.shadow.needsUpdate).toBe(false)
      }
      for (let i = 0; i < 20; i++) useViewer.getState().setSectionPosition(i)
      expect(light.shadow.needsUpdate).toBe(false)
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(mode === 'cut')
    } finally {
      await renderer.unmount()
    }
  },
)

test('daylight never mounts a shadowless underground fill headlamp when below grade', async () => {
  useViewer.setState({
    hasLevelBelowGrade: true,
    belowGrade: true,
    gradeStanding: 'below-grade',
    ambianceActive: true,
  })
  const source = {
    skyRadiance: () => vec3(1),
    reflectionRadiance: () => vec3(1),
    fogRadiance: () => vec3(1),
    environmentNode: vec3(1),
    sunDirection: new Vector3(0, 1, 0),
    sunColor: new Color('#ffffff'),
    sunIntensity: 2,
    moonDirection: new Vector3(0, -1, 0),
    moonColor: new Color('#ffffff'),
    moonIntensity: 0,
    skyColor: new Color('#ffffff'),
    groundColor: new Color('#ffffff'),
    hemisphereIntensity: 0,
    ambientIntensity: 0,
    exposure: 1,
    fogStart: 50,
    fogEnd: 100,
    whiteBalance: new Vector3(1, 1, 1),
    elevation: 60,
    shadow: { mapSize: 1024, bias: -0.0005, normalBias: 0.08, radius: 2 },
  }
  const renderer = await create(
    <>
      <SceneAtmosphere source={source} />
      <Lights />
    </>,
  )
  try {
    await renderer.advanceFrames(3, 0.05)
    const dirLights = renderer.scene
      .findAllByType('DirectionalLight')
      .map((node) => node.instance as DirectionalLight)
    expect(dirLights).toHaveLength(1)
    expect(dirLights[0]!.castShadow).toBe(true)
    const shadowless = dirLights.filter((l) => !l.castShadow)
    expect(shadowless).toHaveLength(0)
  } finally {
    await renderer.unmount()
  }
})

const roomLightSource: DaylightAtmosphereSource = {
  skyRadiance: () => vec3(1),
  reflectionRadiance: () => vec3(1),
  fogRadiance: () => vec3(1),
  environmentNode: vec3(1),
  sunDirection: new Vector3(0, 1, 0),
  sunColor: new Color('#ffffff'),
  sunIntensity: 2,
  moonDirection: new Vector3(0, -1, 0),
  moonColor: new Color('#ffffff'),
  moonIntensity: 0,
  skyColor: new Color('#ffffff'),
  groundColor: new Color('#ffffff'),
  hemisphereIntensity: 0,
  ambientIntensity: 0,
  exposure: 1,
  fogStart: 50,
  fogEnd: 100,
  whiteBalance: new Vector3(1, 1, 1),
  elevation: 60,
  shadow: { mapSize: 1024, bias: -0.0005, normalBias: 0.08, radius: 2 },
}

const daylightSource = () => roomLightSource

const wideDevice = {
  gl: {
    backend: {
      isWebGPUBackend: true,
      device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
    },
  },
} as Parameters<typeof create>[1]

test('16-unit WebGL keeps three active spots and moves the remaining lamp into the shadow slot', async () => {
  const fixtures = [30, 20, 10].map((intensity, x) => ({
    position: new Vector3(x, 3, 0),
    color: new Color('#ffd9a0'),
    range: 9,
    intensity,
    on: true,
  }))
  const originalRooms = daylightRooms.rooms
  const enclosed = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: 0, inside: true })
  daylightRooms.rooms = [{ levelIndex: 0, lamps: fixtures }] as typeof originalRooms
  const renderer = await create(
    <>
      <SceneAtmosphere source={roomLightSource} />
      <Lights />
    </>,
    { gl: { backend: { isWebGLBackend: true, state: { maxTextures: 16 } } } } as Parameters<
      typeof create
    >[1],
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    const spots = renderer.scene
      .findAllByType('SpotLight')
      .map((light) => light.instance as SpotLight)
    expect(spots.map((light) => light.castShadow)).toEqual([true, false, false])
    expect(spots.map((light) => light.intensity)).toEqual([7, 7, 7])
    const baseline = new LightsNode().setLights(spots).getCacheKey(true)
    fixtures[0]!.on = fixtures[1]!.on = false
    await renderer.advanceFrames(1, 0.016)
    expect(spots[0]!.position.x).toBe(2)
    expect(spots.map((light) => light.intensity)).toEqual([7, 0, 0])
    expect(new LightsNode().setLights(spots).getCacheKey(true)).toBe(baseline)
  } finally {
    enclosed.mockRestore()
    daylightRooms.rooms = originalRooms
    await renderer.unmount()
  }
})

function roomLightingOptions(maxSampledTexturesPerShaderStage = 32) {
  return {
    gl: {
      antialias: false,
      backend: {
        isWebGPUBackend: true,
        device: { limits: { maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage: 16 } },
      },
    },
  } as Parameters<typeof create>[1]
}

test.each(['high', 'ultra'] as const)(
  'daylight %s skips room spots on 16-texture devices',
  async (renderQuality) => {
    useViewer.setState({ renderQuality })
    const renderer = await create(
      <>
        <SceneAtmosphere source={roomLightSource} />
        <Lights />
      </>,
      roomLightingOptions(16),
    )
    try {
      await renderer.advanceFrames(2, 0.016)
      expect(renderer.scene.findAllByType('SpotLight')).toHaveLength(0)
      expect(renderer.scene.findAllByType('DirectionalLight')).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  },
)

test('daylight high keeps room spots when no WebGPU device is present', async () => {
  useViewer.setState({ renderQuality: 'high' })
  const renderer = await create(
    <>
      <SceneAtmosphere source={daylightSource()} />
      <Lights />
    </>,
    { gl: { antialias: false, backend: {} } },
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    expect(renderer.scene.findAllByType('SpotLight')).toHaveLength(3)
  } finally {
    await renderer.unmount()
  }
})

test('Ultra gives no shadow spot to a lamp on a wall, whose cone would cut an arc on it', async () => {
  const { isEnclosedAt, rooms, wallShare } = daylightRooms
  const { ultraCloseLight } = daylightUniforms
  const lamp = (x: number, intensity: number) => ({
    itemId: String(x),
    position: new Vector3(x, 2, 2),
    color: new Color(1, 1, 1),
    range: 6,
    intensity,
    on: true,
  })
  const [sconce, pendant] = [lamp(1, 6), lamp(3, 4)]
  Object.assign(daylightRooms, {
    isEnclosedAt: () => ({ room: 0, inside: true }),
    rooms: [{ levelIndex: 0, lamps: [sconce, pendant] }],
    wallShare: (of: unknown) => Number(of === sconce),
  })
  const renderer = await create(
    <>
      <SceneAtmosphere source={roomLightSource} />
      <Lights />
    </>,
    wideDevice,
  )
  try {
    const lit = async (closeLight: number) => {
      ultraCloseLight.value = closeLight
      await renderer.advanceFrames(2, 0.016)
      return renderer.scene
        .findAllByType('SpotLight')
        .map((light) => light.instance as SpotLight)
        .filter((light) => light.intensity > 0)
        .map((light) => light.position.x)
        .sort()
    }
    expect(await lit(0)).toEqual([1, 3])
    expect(await lit(1)).toEqual([3])
  } finally {
    await renderer.unmount()
    ultraCloseLight.value = 0
    Object.assign(daylightRooms, { isEnclosedAt, rooms })
    Reflect.deleteProperty(daylightRooms, 'wallShare')
    expect(daylightRooms.wallShare).toBe(wallShare)
  }
})

test('daylight room shadow pool keeps castShadow constant across room transitions (no LightsNode cache invalidation)', async () => {
  const source = roomLightSource
  const origIsEnclosedAt = daylightRooms.isEnclosedAt
  const originalRooms = daylightRooms.rooms
  let simulatedRoom = 0
  ;(daylightRooms as any).isEnclosedAt = () => ({
    room: simulatedRoom,
    inside: simulatedRoom > 0,
  })
  const fixture = (x: number, strength: number) => ({
    position: new Vector3(x, 3, 2),
    color: new Color('#ffd9a0'),
    range: 9,
    intensity: strength,
    on: true,
  })
  const fixtures = [
    fixture(4, 30),
    fixture(2, 6),
    { ...fixture(1, 3), candela: 0.5, range: 3 },
    fixture(5, 0.1),
  ]
  daylightRooms.rooms = [
    undefined,
    { levelIndex: 0, lamps: fixtures },
    { levelIndex: 0, lamps: [fixture(-6, 8)] },
  ] as typeof originalRooms

  const renderer = await create(
    <>
      <SceneAtmosphere source={source} />
      <Lights />
    </>,
    wideDevice,
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    const spots = renderer.scene
      .findAllByType('SpotLight')
      .map((light) => light.instance as SpotLight)
    expect(spots).toHaveLength(3)
    for (const light of spots)
      expect(light.shadow).toMatchObject({ filterNode: contactShadowFilter })
    const spot = spots[0]!

    expect(spot).toBeInstanceOf(SpotLight)
    const lightsNode = new LightsNode()
    const lightsKey = () =>
      lightsNode.setLights(spots.filter((light) => light.visible)).getCacheKey(true)
    const outdoorKey = lightsKey()

    // Outdoors the 3 spots stay in the set of lights, gated by their own light: one program per
    // surface on both sides of a wall. Their target is set up non-degenerate.
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(
      spots.every(
        (light) =>
          (light as SpotLight & { _lightNode?: unknown })._lightNode === GatedSpotLightNode,
      ),
    ).toBe(true)
    expect(spots.every((light) => light.target.position.y === -1)).toBe(true)
    expect(spot.castShadow).toBe(true)
    expect(spot.intensity).toBe(0)
    expect(spot.shadow.intensity).toBe(0)
    expect(spots.every((light) => !light.shadow.needsUpdate)).toBe(true)
    expect(lightsKey()).toBe(outdoorKey)

    // Enter lit room 1 -> the spots light up and the LightsNode cache key does not move
    simulatedRoom = 1
    await renderer.advanceFrames(1, 0.016)
    const indoorKey = lightsKey()
    expect(indoorKey).toBe(outdoorKey)
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(spot.castShadow).toBe(true)
    expect(spot.intensity).toBe(7)
    expect(spot.shadow.intensity).toBe(1)
    expect(spots.map((light) => light.position.x)).toEqual([4, 2, 1])
    expect(spots.map((light) => light.intensity)).toEqual([7, 6, 0.5])
    expect(spots.map((light) => light.distance)).toEqual([9, 9, 3])
    expect(spots.every((light) => !light.shadow.autoUpdate)).toBe(true)
    for (const light of spots) light.shadow.needsUpdate = false
    fixtures[2]!.intensity = 0.25
    await renderer.advanceFrames(1, 0.016)
    expect(spots.every((light) => !light.shadow.needsUpdate)).toBe(true)
    expect(spots[2]!.intensity).toBe(0.25)
    fixtures[0]!.on = false
    await renderer.advanceFrames(1, 0.016)
    expect(spots.map((light) => light.position.x)).toEqual([5, 2, 1])
    expect(spots.map((light) => light.shadow.needsUpdate)).toEqual([true, false, false])
    for (const light of spots) light.shadow.needsUpdate = false
    useViewer.getState().bumpGeometryRevision()
    await renderer.advanceFrames(1, 0.016)
    expect(spots.every((light) => light.shadow.needsUpdate)).toBe(true)
    for (const light of spots) light.shadow.needsUpdate = false
    expect(lightsKey()).toBe(indoorKey)

    // Turning ALL fixtures off inside room 1 -> visible stays true so toggling 0<->1 lamps never recompiles,
    // and unlit slots suppress shadow.needsUpdate so entering dark rooms runs 0 empty shadow passes.
    for (const f of fixtures) f.on = false
    await renderer.advanceFrames(1, 0.016)
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(spots.every((light) => light.intensity === 0)).toBe(true)
    expect(spots.every((light) => light.shadow.intensity === 0)).toBe(true)
    expect(spots.every((light) => !light.shadow.needsUpdate)).toBe(true)
    expect(lightsKey()).toBe(indoorKey)

    // Turning a fixture back ON inside room 1 -> instant uniform flip, still 0 LightsNode invalidation
    fixtures[0]!.on = true
    await renderer.advanceFrames(1, 0.016)
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(spot.intensity).toBe(7)
    expect(spot.shadow.intensity).toBe(1)
    expect(lightsKey()).toBe(indoorKey)
    for (const light of spots) light.shadow.needsUpdate = false

    // Cross briefly outdoors (< 2 s hysteresis) -> spots stay visible (intensity 0), avoiding doorway thrash
    simulatedRoom = 0
    await renderer.advanceFrames(1, 0.016)
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(spot.castShadow).toBe(true)
    expect(spot.intensity).toBe(0)
    expect(spot.shadow.intensity).toBe(0)
    expect(spot.shadow.needsUpdate).toBe(false)
    expect(lightsKey()).toBe(indoorKey)

    // Enter lit room 2 -> moves light cleanly, visible & cache key still identical
    simulatedRoom = 2
    await renderer.advanceFrames(1, 0.016)
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(spot.castShadow).toBe(true)
    expect(spot.intensity).toBe(7)
    expect(spot.shadow.intensity).toBe(1)
    expect(spot.position.x).toBe(-6)
    expect(spot.shadow.needsUpdate).toBe(true)
    expect(lightsKey()).toBe(indoorKey)

    // Leave outdoors for >= 2 s -> hysteresis expires, the spots give no light and draw no shadow
    simulatedRoom = 0
    await renderer.advanceFrames(3, 1.0)
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(spots.every((light) => light.intensity === 0)).toBe(true)
    expect(spots.every((light) => !light.shadow.needsUpdate)).toBe(true)
    expect(lightsKey()).toBe(outdoorKey)

    // Enter a dark room where all fixtures start OFF -> zero empty shadow draws until a lamp is switched ON
    for (const f of fixtures) f.on = false
    simulatedRoom = 1
    await renderer.advanceFrames(1, 0.016)
    expect(spots.every((light) => light.visible)).toBe(true)
    expect(spots.every((light) => light.intensity === 0)).toBe(true)
    expect(spots.every((light) => !light.shadow.needsUpdate)).toBe(true)
    fixtures[0]!.on = true
    await renderer.advanceFrames(1, 0.016)
    expect(spot.intensity).toBe(7)
    expect(spot.shadow.needsUpdate).toBe(true)
  } finally {
    ;(daylightRooms as any).isEnclosedAt = origIsEnclosedAt
    daylightRooms.rooms = originalRooms
    await renderer.unmount()
  }
})

// The r187 upload fields exercised by the standalone caster signature are internal to Three.
type UploadBatch = BatchedMesh & {
  _matricesTexture: Texture
  _indirectTexture: Texture
  _visibilityChanged: boolean
}

test('fixed batches becoming visible and internal batch revisions invalidate the cached sun map', async () => {
  const mesh = new BatchedMesh(1, 24, 36) as UploadBatch
  mesh.userData.nodeBatch = true
  mesh.visible = false
  const renderer = await create(
    <>
      <Lights />
      <primitive object={mesh} castShadow />
    </>,
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    for (const change of [
      () => {
        mesh.visible = true
      },
      () => {
        mesh.userData.batchVersion = 2
      },
      () => {
        mesh._matricesTexture.needsUpdate = true
      },
      () => {
        mesh._indirectTexture.needsUpdate = true
      },
      () => {
        mesh._visibilityChanged = !mesh._visibilityChanged
      },
      () => {
        mesh.visible = false
      },
    ]) {
      light.shadow.needsUpdate = false
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(false)
      change()
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(true)
    }
  } finally {
    await renderer.unmount()
    mesh.dispose()
  }
})

test('compilerPage and linkedBatchedProxy BatchedMesh ignore per-camera _indirectTexture bumps while still invalidating on real geometry, matrix, or visibility changes', async () => {
  for (const userDataKey of ['compilerPage', 'linkedBatchedProxy'] as const) {
    const box = new BoxGeometry(1, 1, 1)
    const mesh = new BatchedMesh(1, 24, 36) as UploadBatch
    const geoId = mesh.addGeometry(box)
    mesh.addInstance(geoId)
    mesh.userData[userDataKey] = true
    mesh.visible = false
    const renderer = await create(
      <>
        <Lights />
        <primitive object={mesh} castShadow />
      </>,
    )
    try {
      await renderer.advanceFrames(2, 0.016)
      const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight

      light.shadow.needsUpdate = false
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(false)

      // Per-camera frustum culling bumps _indirectTexture.version every pass: must NOT invalidate shadows.
      mesh._indirectTexture.needsUpdate = true
      await renderer.advanceFrames(1, 0.016)
      expect(light.shadow.needsUpdate).toBe(false)

      for (const realChange of [
        () => {
          mesh.visible = true
        },
        () => {
          mesh._matricesTexture.needsUpdate = true
        },
        () => {
          mesh.geometry.index!.needsUpdate = true
        },
        () => {
          mesh.visible = false
        },
      ]) {
        light.shadow.needsUpdate = false
        await renderer.advanceFrames(1, 0.016)
        expect(light.shadow.needsUpdate).toBe(false)
        realChange()
        await renderer.advanceFrames(1, 0.016)
        expect(light.shadow.needsUpdate).toBe(true)
      }
    } finally {
      await renderer.unmount()
      mesh.dispose()
      box.dispose()
    }
  }
})

test('LOD switching with SHADOW_ONLY_LAYER shadow siblings causes zero sun or room-spot invalidations, while room-scoped caster moves invalidate only overlapping spots', async () => {
  const source = daylightSource()
  const origIsEnclosedAt = daylightRooms.isEnclosedAt
  const originalRooms = daylightRooms.rooms
  ;(daylightRooms as any).isEnclosedAt = () => ({ room: 1, inside: true })
  daylightRooms.rooms = [
    undefined,
    {
      levelIndex: 0,
      lamps: [
        {
          position: new Vector3(0, 3, 0),
          color: new Color('#ffd9a0'),
          range: 8,
          intensity: 10,
          on: true,
        },
      ],
    },
  ] as typeof originalRooms

  const lodGroup = new Group()
  const lod = new LOD()
  const sharedGeo = new BoxGeometry(1, 2, 1)
  const near = new Mesh(sharedGeo, new MeshStandardMaterial())
  const far = new Mesh(sharedGeo, new MeshStandardMaterial())
  near.castShadow = false
  far.castShadow = false
  lod.addLevel(near, 0)
  lod.addLevel(far, 10)
  const staticShadow = new Mesh(sharedGeo, far.material)
  staticShadow.castShadow = true
  staticShadow.layers.set(SHADOW_ONLY_LAYER)
  staticShadow.static = true
  lodGroup.position.set(100, 0, 100)
  lodGroup.add(lod, staticShadow)

  const nearCaster = new Mesh(sharedGeo, new MeshStandardMaterial())
  nearCaster.castShadow = true
  nearCaster.position.set(1, 1, 0)

  const farCaster = new Mesh(sharedGeo, new MeshStandardMaterial())
  farCaster.castShadow = true
  farCaster.position.set(60, 1, 60)

  lodGroup.updateMatrixWorld(true)
  nearCaster.updateMatrixWorld()
  farCaster.updateMatrixWorld()

  const renderer = await create(
    <>
      <SceneAtmosphere source={source} />
      <Lights />
      <primitive object={lodGroup} />
      <primitive object={nearCaster} />
      <primitive object={farCaster} />
    </>,
    roomLightingOptions(),
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    const sun = renderer.scene.findAllByType('DirectionalLight')[0]!.instance as DirectionalLight
    const spots = renderer.scene
      .findAllByType('SpotLight')
      .map((node) => node.instance as SpotLight)
    const spot = spots[0]!
    expect(spot.shadow.camera.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)

    sun.shadow.needsUpdate = false
    spot.shadow.needsUpdate = false

    // Simulated LOD visibility flip across shadow/main cameras must not invalidate cached shadow maps.
    near.visible = false
    far.visible = true
    await renderer.advanceFrames(1, 0.016)
    near.visible = true
    far.visible = false
    await renderer.advanceFrames(1, 0.016)
    expect(sun.shadow.needsUpdate).toBe(false)
    expect(spot.shadow.needsUpdate).toBe(false)

    // Moving a caster far outside the room spotlight's range updates the sun, NOT the room spot.
    farCaster.position.x = 62
    farCaster.updateMatrixWorld()
    await renderer.advanceFrames(1, 0.016)
    expect(sun.shadow.needsUpdate).toBe(true)
    expect(spot.shadow.needsUpdate).toBe(false)

    // Moving the static LOD parent or a caster inside the room spot invalidates immediately.
    sun.shadow.needsUpdate = false
    spot.shadow.needsUpdate = false
    lodGroup.position.x = 104
    lodGroup.updateMatrixWorld(true)
    await renderer.advanceFrames(1, 0.016)
    expect(sun.shadow.needsUpdate).toBe(true)
    expect(spot.shadow.needsUpdate).toBe(false)

    sun.shadow.needsUpdate = false
    spot.shadow.needsUpdate = false
    nearCaster.position.x = 1.5
    nearCaster.updateMatrixWorld()
    await renderer.advanceFrames(1, 0.016)
    expect(sun.shadow.needsUpdate).toBe(true)
    expect(spot.shadow.needsUpdate).toBe(true)
  } finally {
    ;(daylightRooms as any).isEnclosedAt = origIsEnclosedAt
    daylightRooms.rooms = originalRooms
    await renderer.unmount()
    sharedGeo.dispose()
  }
})

test('room spots refit instance bounds after matrix, count and geometry changes', async () => {
  const originalRooms = daylightRooms.rooms
  const enclosed = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: 1, inside: true })
  daylightRooms.rooms = [
    undefined,
    {
      levelIndex: 0,
      lamps: [
        { position: new Vector3(0, 3, 0), color: new Color(), range: 8, intensity: 10, on: true },
      ],
    },
  ] as typeof originalRooms

  const geometry = new BoxGeometry()
  const wider = new BoxGeometry(10, 1, 1)
  const caster = new InstancedMesh(geometry, new MeshStandardMaterial(), 2)
  caster.castShadow = true
  const move = (x: number) => {
    caster.setMatrixAt(0, new Matrix4().makeTranslation(x, 1, 0))
    caster.instanceMatrix.needsUpdate = true
    caster.computeBoundingSphere()
  }
  caster.setMatrixAt(1, new Matrix4().makeTranslation(2, 1, 0))
  caster.count = 1
  move(60)
  const renderer = await create(
    <>
      <SceneAtmosphere source={daylightSource()} />
      <Lights />
      <primitive object={caster} />
    </>,
    roomLightingOptions(),
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    const spot = renderer.scene.findAllByType('SpotLight')[0]!.instance as SpotLight
    const expectRefresh = async (changed: boolean) => {
      spot.shadow.needsUpdate = false
      await renderer.advanceFrames(1, 0.016)
      expect(spot.shadow.needsUpdate).toBe(changed)
    }
    move(61)
    await expectRefresh(false)
    move(1)
    await expectRefresh(true)
    move(12)
    await expectRefresh(true)
    caster.count = 2
    await expectRefresh(true)
    caster.count = 1
    await expectRefresh(true)
    caster.geometry = wider
    await expectRefresh(true)
    await expectRefresh(false)
  } finally {
    enclosed.mockRestore()
    daylightRooms.rooms = originalRooms
    await renderer.unmount()
    caster.dispose()
    geometry.dispose()
    wider.dispose()
    caster.material.dispose()
  }
})

async function castingLights(...children: ReactNode[]) {
  useViewer.getState().setProjectPresentation({
    shadows: true,
    lighting: {
      lights: [{ position: [10, 10, 10], color: '#fff', intensity: 2, castShadow: true }],
    },
  })
  const renderer = await create(
    <>
      {children}
      <Lights />
    </>,
  )
  await renderer.advanceFrames(1, 0.016)
  const light = renderer.scene.findAllByType('DirectionalLight')[0]!.instance as DirectionalLight
  return { renderer, light }
}

test('batch swaps do not delay shadow fitting or change source bounds', async () => {
  const root = new Group()
  root.add(context)
  sceneRegistry.nodes.set('level_shadow-test', root)
  const batch = new Mesh(new BoxGeometry(1000, 1, 1000))
  batch.userData.shadowBoundsSource = false
  root.add(batch)
  const { renderer, light } = await castingLights()
  const releaseWall = perfPendingWork.begin('wall-batches')
  const releaseNode = perfPendingWork.begin('node-batches')
  try {
    const before = light.shadow.camera.right
    batch.position.x = -1000
    context.position.x = 40
    useScene.setState({ nodes: { item_shadow: { type: 'item', position: [40, 0, 0] } } as never })
    await renderer.advanceFrames(2, 0.016)
    expect(light.target.position.x).toBeCloseTo(40)
    expect(light.shadow.camera.right).toBe(before)
    expect(perfPendingWork.sources()).toContain('wall-batches')
    expect(perfPendingWork.sources()).toContain('node-batches')
  } finally {
    releaseWall()
    releaseNode()
    sceneRegistry.nodes.delete('level_shadow-test')
    root.remove(context)
    batch.geometry.dispose()
    await renderer.unmount()
  }
})

test('perf mode also fits while batch work is pending', () => {
  const directory = mkdtempSync(join(tmpdir(), 'shadow-settle-'))
  try {
    const preload = join(directory, 'preload.ts')
    writeFileSync(
      preload,
      `import { mock } from 'bun:test';
      mock.module(${JSON.stringify(resolve(import.meta.dir, '../../lib/gpu-perf.ts'))}, () => ({ PERF_OVERLAY_ENABLED: true }));`,
    )
    const result = Bun.spawnSync(
      [
        process.execPath,
        'test',
        '--preload',
        preload,
        import.meta.path,
        '--test-name-pattern',
        '^batch swaps',
      ],
      { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe' },
    )
    expect({
      code: result.exitCode,
      errors: result.exitCode ? result.stderr.toString() : '',
    }).toEqual({ code: 0, errors: '' })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test.each(['initial', 'edit'] as const)(
  'a permanently dirty item cannot freeze the %s shadow fit',
  async (phase) => {
    if (phase === 'initial') useScene.setState({ dirtyNodes: new Set(['item_stuck' as never]) })
    let now = 0
    function Clock() {
      useFrame((state, dt) => {
        state.clock.elapsedTime = now += dt
      }, -2)
      return null
    }
    const { renderer, light } = await castingLights(<Clock key="clock" />)
    try {
      if (phase === 'edit')
        useScene.setState({
          nodes: { item_shadow: { type: 'item', position: [40, 0, 0] } } as never,
          dirtyNodes: new Set(['item_stuck' as never]),
        })
      context.position.x = 40
      context.updateWorldMatrix(true, true)
      await renderer.advanceFrames(18, 0.1)
      expect(light.target.position.x).toBe(0)
      // The periodic fallback fits even while the unrelated item remains dirty.
      await renderer.advanceFrames(3, 0.1)
      expect(light.target.position.x).toBeCloseTo(40)
      expect(light.shadow.camera.right).toBeGreaterThan(100)
      // Finishing the producer gets an immediate catch-up fit, before the interval.
      context.position.x = 90
      useScene.setState({ dirtyNodes: new Set() })
      await renderer.advanceFrames(1, 0.016)
      expect(light.target.position.x).toBeCloseTo(90)
    } finally {
      await renderer.unmount()
    }
  },
)

test.each(['wall', 'roof'] as const)(
  'an edit refits and redraws when its %s producer drains',
  async (producer) => {
    let pending = 0
    const unregister = registerCompiledFrameSync({
      sync() {},
      settle: async () => {},
      pending: () => pending,
    })
    const roofPending = spyOn(roofSystem, 'hasPendingRoofMerges').mockReturnValue(false)
    let finish = false
    function Producer() {
      useFrame(() => {
        if (!finish) return
        context.position.x = 40
        pending = 0
        roofPending.mockReturnValue(false)
        finish = false
      }, 5)
      return null
    }
    const { renderer, light } = await castingLights(<Producer key="producer" />)
    try {
      const before = light.target.position.x
      useScene.setState({
        nodes: { item_moved: { type: 'item', position: [40, 0, 0] } } as never,
      })
      if (producer === 'wall') pending = 1
      else roofPending.mockReturnValue(true)
      for (let frame = 0; frame < 5; frame++) await renderer.advanceFrames(1, 0.016)
      expect(light.target.position.x).toBe(before)
      markCachedShadows([light], false)
      light.shadow.needsUpdate = false
      finish = true
      await renderer.advanceFrames(1, 0.016)
      expect(light.target.position.x - before).toBeCloseTo(40)
      markCachedShadows([light], false)
      expect(light.shadow.needsUpdate).toBe(true)
    } finally {
      unregister()
      roofPending.mockRestore()
      await renderer.unmount()
    }
  },
)

test.each([
  'material',
  'wallFinish',
  'floorFinish',
  'ceilingFinish',
  'wallOverrides',
  'floorStepOverrides',
  'surfaceScript',
  'children',
  'metadata',
])('%s does not refit or redraw shadows', async (field) => {
  useScene.setState({ nodes: { item_shadow: { type: 'item', [field]: 'old' } } as never })
  const { renderer, light } = await castingLights()
  try {
    const before = light.target.position.clone()
    for (let i = 0; i < 4; i++) advanceShadowFrame([light])
    markCachedShadows([light], false)
    light.shadow.needsUpdate = false
    context.position.x = 40
    useScene.setState({ nodes: { item_shadow: { type: 'item', [field]: 'new' } } as never })
    await renderer.advanceFrames(1, 0.016)
    expect(light.target.position.toArray()).toEqual(before.toArray())
    markCachedShadows([light], false)
    expect(light.shadow.needsUpdate).toBe(false)
  } finally {
    await renderer.unmount()
  }
})

test('daylight atmosphere keeps shadow-fitted key light target around elevated geometry across priority 0 probe captures', async () => {
  context.position.set(10, 36, 5)
  context.updateWorldMatrix(true, true)
  const source = {
    skyRadiance: () => vec3(1),
    reflectionRadiance: () => vec3(1),
    fogRadiance: () => vec3(1),
    environmentNode: vec3(1),
    sunDirection: new Vector3(0.3, 0.9, 0.2).normalize(),
    sunColor: new Color('#ffffff'),
    sunIntensity: 2,
    moonDirection: new Vector3(0, -1, 0),
    moonColor: new Color('#ffffff'),
    moonIntensity: 0,
    skyColor: new Color('#ffffff'),
    groundColor: new Color('#ffffff'),
    hemisphereIntensity: 0,
    ambientIntensity: 0,
    exposure: 1,
    fogStart: 50,
    fogEnd: 100,
    whiteBalance: new Vector3(1, 1, 1),
    elevation: 65,
    shadow: { mapSize: 1024, bias: -0.0005, normalBias: 0.08, radius: 2 },
  }
  const observedTargets: number[] = []
  let lightRef: DirectionalLight | null = null
  function Priority0Observer() {
    useFrame(() => {
      if (lightRef) observedTargets.push(lightRef.target.position.y)
    }, 0)
    return null
  }
  const renderer = await create(
    <>
      <SceneAtmosphere source={source} />
      <Lights />
      <Priority0Observer />
    </>,
  )
  try {
    lightRef = renderer.scene.findAllByType('DirectionalLight')[0]!.instance as DirectionalLight
    // Frame 1 fits shadowFocus to the elevated context at y = 36 in priority 6.
    await renderer.advanceFrames(1, 0.016)
    expect(lightRef.target.position.y).toBeCloseTo(36, 0)
    // Frame 2 must NOT reset target back to (0, 0, 0) in priority -1 before priority 0 runs.
    observedTargets.length = 0
    await renderer.advanceFrames(1, 0.016)
    expect(observedTargets[0]).toBeCloseTo(36, 0)
    expect(lightRef.target.position.y).toBeCloseTo(36, 0)
  } finally {
    await renderer.unmount()
  }
})

test('the same fitted sun produces one shadow receipt across repeated frames', async () => {
  useViewer.getState().setProjectPresentation({ shadows: true })
  context.geometry.boundingBox = new Box3(
    new Vector3(-250.27065927134103, -6.300000190734863, -122.64999961853027),
    new Vector3(248.76044980538057, 320.9999999563903, 379.85591822804275),
  )
  setKeyLightDirectionOverride([-269.02126599167053, 307.62728677063876, 214.6321475905677])
  const renderer = await create(<Lights />)
  try {
    const sun = renderer.scene.findAllByType('DirectionalLight')[0]!.instance as DirectionalLight
    const frame = async () => {
      await renderer.advanceFrames(1, 0.016)
      sun.shadow.needsUpdate = false
      advanceShadowFrame([sun])
    }
    await frame()
    const projection = sun.shadow.camera.projectionMatrix.clone()
    const before = readShadowCacheStats()
    for (let i = 0; i < 12; i++) await frame()
    expect(sun.shadow.camera.projectionMatrix.equals(projection)).toBe(true)
    expect(readShadowCacheStats().renders).toBe(before.renders)
    expect(readShadowCacheStats().invalidations).toBe(before.invalidations)
  } finally {
    await renderer.unmount()
  }
})

test('automatic shadow fitting covers elevated compiled storeys without creating source meshes', async () => {
  sceneRegistry.nodes.delete('item_shadow-test-context')
  useViewer.getState().setProjectPresentation({
    shadows: true,
    lighting: {
      lights: [{ position: [10, 20, 10], color: '#ffffff', intensity: 2, castShadow: true }],
    },
  })
  const root = new Group(),
    geometry = new BoxGeometry(),
    material = new MeshStandardMaterial()
  root.position.y = 100
  const compiler = new RenderCompiler(root)
  compiler.connectRegistry(sceneRegistry)
  const revision = { epoch: 'shadow-fit', sequence: 0 }
  compiler.expectRevision(revision)
  compiler.apply({
    revision,
    upsert: [
      {
        key: 'element_shadow',
        address: 'element_shadow',
        nodeId: 'element_shadow',
        storeyId: 'level_shadow',
        geometryHash: 'box',
        material,
        matrix: new Matrix4(),
        part: {
          partId: 'body',
          materialSlot: 'body',
          positions: geometry.attributes.position!.array as Float32Array,
          normals: geometry.attributes.normal!.array as Float32Array,
          indices: geometry.index!.array as Uint16Array,
          bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
        },
      },
    ],
  })
  compiler.storeys.get('level_shadow')!.position.y = 20
  const renderer = await create(<Lights />)
  try {
    await renderer.advanceFrames(1, 0.016)
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    expect(light.target.position.y).toBeCloseTo(120)
    expect(compiler.standIns.get('element_shadow')!.children).toHaveLength(0)
  } finally {
    await renderer.unmount()
    compiler.clear()
    geometry.dispose()
    material.dispose()
  }
})

test('shadowNeutral compilerPage meshes skip Lights caster signature tracking across buffer mutations and page replacements while bumpGeometryRevision still invalidates shadows', async () => {
  const boxA = new BoxGeometry(1, 1, 1)
  const boxB = new BoxGeometry(1, 1, 1)
  const holder = new Group()
  const pageA = new Mesh(boxA, new MeshStandardMaterial())
  pageA.castShadow = true
  pageA.userData = { compilerPage: true, shadowNeutral: true }
  const pageB = new Mesh(boxB, new MeshStandardMaterial())
  pageB.castShadow = true
  pageB.userData = { compilerPage: true, shadowNeutral: true }
  holder.add(pageA)

  const renderer = await create(
    <>
      <Lights />
      <primitive object={holder} />
    </>,
  )
  try {
    await renderer.advanceFrames(2, 0.016)
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    light.shadow.needsUpdate = false
    await renderer.advanceFrames(1, 0.016)
    expect(light.shadow.needsUpdate).toBe(false)

    // In-place geometry/index mutations on a shadowNeutral compilerPage must NOT invalidate shadows.
    pageA.geometry.attributes.position!.needsUpdate = true
    pageA.geometry.index!.needsUpdate = true
    await renderer.advanceFrames(1, 0.016)
    expect(light.shadow.needsUpdate).toBe(false)

    // Replacing a shadowNeutral compilerPage across the bounds refresh interval must NOT invalidate shadows.
    holder.remove(pageA)
    holder.add(pageB)
    await renderer.advanceFrames(30, 0.02)
    expect(light.shadow.needsUpdate).toBe(false)

    // Explicit semantic geometryRevision invalidation still marks shadows dirty.
    useViewer.getState().bumpGeometryRevision()
    await renderer.advanceFrames(1, 0.016)
    expect(light.shadow.needsUpdate).toBe(true)
  } finally {
    await renderer.unmount()
    boxA.dispose()
    boxB.dispose()
    ;(pageA.material as MeshStandardMaterial).dispose()
    ;(pageB.material as MeshStandardMaterial).dispose()
  }
})

test('ActiveRoomShadowLamps hysteresis prevents ping-pong near equidistant fixtures while swapping for decisively stronger lamps', async () => {
  const source: DaylightAtmosphereSource = {
    skyRadiance: () => vec3(1),
    reflectionRadiance: () => vec3(1),
    fogRadiance: () => vec3(1),
    environmentNode: vec3(1),
    sunDirection: new Vector3(0.4, 0.8, 0.4),
    sunColor: new Color('#ffffff'),
    sunIntensity: 2,
    moonDirection: new Vector3(0, -1, 0),
    moonColor: new Color('#ffffff'),
    moonIntensity: 0,
    skyColor: new Color('#ffffff'),
    groundColor: new Color('#ffffff'),
    hemisphereIntensity: 0,
    ambientIntensity: 0,
    exposure: 1,
    fogStart: 50,
    fogEnd: 100,
    whiteBalance: new Vector3(1, 1, 1),
    elevation: 60,
    shadow: { mapSize: 1024, bias: -0.0005, normalBias: 0.08, radius: 2 },
  }
  const origIsEnclosedAt = daylightRooms.isEnclosedAt
  const originalRooms = daylightRooms.rooms
  const lamp = (x: number, intensity = 10) => ({
    position: new Vector3(x, 3, 0),
    color: new Color('#ffd9a0'),
    range: 9,
    intensity,
    on: true,
  })
  const fixtures = [lamp(0, 10), lamp(5, 10), lamp(10, 10), lamp(15, 10)]
  ;(daylightRooms as any).isEnclosedAt = () => ({ room: 1, inside: true })
  daylightRooms.rooms = [undefined, { levelIndex: 0, lamps: fixtures }] as typeof originalRooms

  let activeCamera: { position: Vector3; updateMatrixWorld: () => void } | null = null
  function CaptureCamera() {
    const cam = useThree((s) => s.camera)
    activeCamera = cam
    return null
  }
  const renderer = await create(
    <>
      <CaptureCamera />
      <SceneAtmosphere source={source} />
      <Lights />
    </>,
    wideDevice,
  )
  try {
    activeCamera!.position.set(0, 1.5, 0)
    activeCamera!.updateMatrixWorld()
    await renderer.advanceFrames(2, 0.016)
    const spots = renderer.scene
      .findAllByType('SpotLight')
      .map((light) => light.instance as SpotLight)
    expect(spots).toHaveLength(3)
    expect(spots.map((s) => s.position.x)).toEqual([0, 5, 10])
    for (const s of spots) s.shadow.needsUpdate = false

    // Hysteresis within same room: moving slightly past equidistant point (< 1.35x advantage)
    // keeps existing slots rather than swapping slot 0 for lamp(15).
    // Move to x=8 where lamp(15) dist~7.16 (score ~1.40) vs lamp(0) dist~8.14 (score ~1.23 * 1.35 = 1.66).
    activeCamera!.position.set(8, 1.5, 0)
    activeCamera!.updateMatrixWorld()
    await renderer.advanceFrames(1, 0.016)
    expect(spots.map((s) => s.position.x)).toEqual([0, 5, 10])
    expect(spots.some((s) => s.shadow.needsUpdate)).toBe(false)

    // Moving decisively to a much stronger lamp swaps cleanly in all movement modes including drone.
    useViewer.setState({ walkthroughMode: true, walkthroughMovement: 'drone' })
    fixtures[3]!.intensity = 100
    activeCamera!.position.set(15, 1.5, 0)
    activeCamera!.updateMatrixWorld()
    await renderer.advanceFrames(1, 0.016)
    expect(spots.some((s) => s.position.x === 15)).toBe(true)
    expect(spots.some((s) => s.shadow.needsUpdate)).toBe(true)
    for (const s of spots) s.shadow.needsUpdate = false

    // Moving to another dominant lamp updates immediately without artificial drone throttling.
    const farLamp = lamp(100, 1000)
    fixtures.push(farLamp)
    activeCamera!.position.set(99, 1.5, 0)
    activeCamera!.updateMatrixWorld()
    await renderer.advanceFrames(1, 0.016)
    expect(spots.some((s) => s.position.x === 100)).toBe(true)
    expect(spots.some((s) => s.shadow.needsUpdate)).toBe(true)
  } finally {
    useViewer.setState({ walkthroughMode: false, walkthroughMovement: 'walk' })
    ;(daylightRooms as any).isEnclosedAt = origIsEnclosedAt
    daylightRooms.rooms = originalRooms
    await renderer.unmount()
  }
})

test('controller-only Walk and Drone handoffs publish no static shadow mark, including beauty-only layer changes', async () => {
  const door = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  const renderer = await create(
    <>
      <Lights />
      <primitive object={door} castShadow />
    </>,
  )
  try {
    const scene = renderer.scene.instance
    const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
    const draw = async () => {
      await renderer.advanceFrames(1, 0.016)
      return renderWithSceneMatrices(scene, () => {
        const drew = light.shadow.needsUpdate
        light.shadow.needsUpdate = false
        return drew
      })
    }
    await draw()
    await draw()
    resetShadowCacheStatsForTests()
    for (const movement of ['walk', 'drone', 'walk', 'drone'] as const) {
      useViewer.setState({ walkthroughMode: true, walkthroughMovement: movement })
      setInteriorHold(door, true)
      expect(await draw()).toBe(false)
      expect(door.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)
      setInteriorHold(door, false)
      useViewer.getState().setWalkthroughMode(false)
      expect(await draw()).toBe(false)
    }
    expect(readShadowCacheStats()).toMatchObject({ invalidations: 0, renders: 0 })
    door.rotation.y = 1
    expect(await draw()).toBe(true)
    expect(await draw()).toBe(false)
    useViewer.setState({
      sectionEnabled: true,
      sectionShadows: 'cut',
      sectionAxis: 'x',
      sectionPosition: 1,
    })
    expect(await draw()).toBe(true)
    useViewer.setState({ sectionFlipped: true })
    expect(await draw()).toBe(true)
  } finally {
    await renderer.unmount()
    door.geometry.dispose()
    door.material.dispose()
  }
})

test('an observed fit ignores caster and layout churn until a structural publication', async () => {
  const door = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  door.castShadow = true
  let now = 0
  function Clock() {
    useFrame((state, dt) => {
      state.clock.elapsedTime = now += dt
    }, -2)
    return null
  }
  const { renderer, light } = await castingLights(
    <Clock key="time" />,
    <primitive key="door" object={door} />,
  )
  const scene = renderer.scene.instance as Scene
  const index = new LayerPassIndex(scene, [SHADOW_ONLY_LAYER])
  const draw = async (delta = 0.016) => {
    await renderer.advanceFrames(1, delta)
    return renderWithSceneMatrices(scene, () => {
      const redraw = light.shadow.needsUpdate
      light.shadow.needsUpdate = false
      return redraw
    })
  }
  try {
    await draw()
    await draw()
    resetShadowCacheStatsForTests()
    context.position.x = 40
    context.updateWorldMatrix(true, true)
    door.rotation.y = 0.8
    expect(await draw()).toBe(true)
    for (let frame = 0; frame < 30; frame++) {
      setInteriorHold(door, frame % 2 === 0)
      expect(await draw(0.1)).toBe(false)
    }
    expect(light.target.position.x).toBe(0)
    expect(readShadowCacheStats()).toMatchObject({ invalidations: 1, renders: 1 })
    useViewer.getState().bumpGeometryRevision()
    expect(await draw()).toBe(true)
    expect(light.target.position.x).toBeCloseTo(40)
    expect(await draw()).toBe(false)
  } finally {
    index.dispose()
    await renderer.unmount()
    door.geometry.dispose()
    door.material.dispose()
  }
})

test('outlines leave the bundle pass available while dragging or pending geometry blocks it', async () => {
  const renderer = await create(<Lights />)
  const scene = renderer.scene.instance as Scene
  const gl = {
    backend: { beginBundle() {}, addBundle() {}, get() {} },
    drawingPipeline: { finishRenderList() {} },
    getRenderObjectFunction: () => null,
  } as unknown as WebGPURenderer
  const bundles = RenderBundles.create(gl)!
  const camera = new PerspectiveCamera()
  const blocked = () => {
    bundles.begin(gl, scene, camera, false)
    bundles.end(true)
    return bundles.stats.skippedReason === 'bypassed'
  }
  try {
    const viewer = useViewer.getState()
    useViewer.setState({
      hoveredId: 'item_shadow',
      selection: { ...viewer.selection, selectedIds: ['item_shadow'] },
      outliner: { ...viewer.outliner, hoveredObjects: [context], selectedObjects: [context] },
    })
    expect(blocked()).toBe(false)
    useViewer.setState({ inputDragging: true })
    expect(blocked()).toBe(true)
    useViewer.setState({ inputDragging: false })
    useScene.getState().dirtyNodes.add('item_shadow')
    expect(blocked()).toBe(true)
    useScene.getState().dirtyNodes.clear()
    expect(blocked()).toBe(false)
  } finally {
    await renderer.unmount()
  }
})

test('opening hitboxes remain pickable without contributing to depth or receiving shadows', () => {
  const door = new Mesh()
  const window = new Mesh()
  door.castShadow = door.receiveShadow = window.castShadow = window.receiveShadow = true
  updateDoorMesh(DoorNode.parse({}), door)
  updateWindowMesh(WindowNode.parse({}), window)
  for (const root of [door, window]) {
    expect(root.material).toMatchObject({ visible: false })
    expect(root.geometry.getAttribute('position').count).toBeGreaterThan(0)
    expect(root.visible).toBe(true)
    expect(root.castShadow).toBe(false)
    expect(root.receiveShadow).toBe(false)
    expect(root.userData.shadowBoundsSource).toBe(false)
    root.updateMatrixWorld()
    const eye = root.position.clone().add(new Vector3(0, 0, 3))
    const ray = new Raycaster(eye, new Vector3(0, 0, -1))
    expect(ray.intersectObject(root, false)[0]?.object).toBe(root)
  }
})

test('returning through an unlit gap keeps warmed room maps when lamp ranking reverses', async () => {
  const fixtures = [0, 9].map((x) => ({
    position: new Vector3(x, 3, 0),
    color: new Color(),
    range: 9,
    intensity: 10,
    on: true,
  }))
  const originalRooms = daylightRooms.rooms
  const enclosed = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: 0, inside: true })
  daylightRooms.rooms = [{ levelIndex: 0, lamps: fixtures }] as typeof originalRooms
  let eye: Vector3
  function Camera() {
    eye = useThree((s) => s.camera.position)
    return null
  }
  const renderer = await create(
    <>
      <Camera />
      <SceneAtmosphere source={roomLightSource} />
      <Lights />
    </>,
    wideDevice,
  )
  try {
    const scene = renderer.scene.instance
    const draw = async () => {
      await renderer.advanceFrames(1, 0.016)
      renderWithSceneMatrices(scene, (lights) => {
        for (const light of lights) light.shadow!.needsUpdate = false
      })
    }
    eye!.set(0, 1, 0)
    await draw()
    await draw()
    const spots = renderer.scene
      .findAllByType('SpotLight')
      .map((light) => light.instance as SpotLight)
    expect(spots.map((s) => s.position.x)).toEqual([0, 9, 0])
    resetShadowCacheStatsForTests()
    enclosed.mockReturnValue({ room: -1, inside: false })
    await draw()
    expect(spots.every((s) => s.intensity === 0)).toBe(true)
    eye!.set(9, 1, 0)
    enclosed.mockReturnValue({ room: 0, inside: true })
    await draw()
    expect(spots.map((s) => s.intensity)).toEqual([7, 7, 0])
    expect(spots.map((s) => s.position.x)).toEqual([0, 9, 0])
    expect(readShadowCacheStats().invalidations).toBe(0)
  } finally {
    enclosed.mockRestore()
    daylightRooms.rooms = originalRooms
    await renderer.unmount()
  }
})
