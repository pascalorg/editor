import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { type SitePresentation, sceneRegistry, useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { BoxGeometry, Color, type DirectionalLight, Mesh, Vector3 } from 'three'
import { vec3 } from 'three/tsl'
import { setKeyLightDirectionOverride } from '../../lib/key-light-override'
import { advanceShadowFrame, markCachedShadows } from '../../lib/shadow-cache'
import useViewer from '../../store/use-viewer'
import * as roofSystem from '../../systems/roof/roof-system'
import { drainStats } from '../../systems/wall/wall-build-lifecycle'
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
    // The theme key's map is cached too: an orbit redraws nothing (shadow-cache.ts).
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
    expect(light.shadow.mapSize.toArray()).toEqual([1024, 1024])
    expect(light.shadow.normalBias).not.toBe(0.015)
    expect(light.shadow.bias).not.toBe(-0.0002)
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
    expect(light.shadow.mapSize.toArray()).toEqual([1024, 1024])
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

test.each(['initial', 'edit'] as const)(
  'a permanently dirty item cannot freeze the %s shadow fit',
  async (phase) => {
    useViewer.getState().setProjectPresentation({
      shadows: true,
      lighting: {
        lights: [{ position: [10, 10, 10], color: '#fff', intensity: 2, castShadow: true }],
      },
    })
    if (phase === 'initial') useScene.setState({ dirtyNodes: new Set(['item_stuck' as never]) })
    let now = 0
    function Clock() {
      useFrame((state, dt) => {
        state.clock.elapsedTime = now += dt
      }, -2)
      return null
    }
    const renderer = await create(
      <>
        <Clock />
        <Lights />
      </>,
    )
    try {
      await renderer.advanceFrames(1, 0.016)
      const light = renderer.scene.findByType('DirectionalLight').instance as DirectionalLight
      if (phase === 'edit') {
        expect(light.shadow.camera.right).toBeGreaterThan(100)
        useScene.setState({
          nodes: { item_shadow: { type: 'item', position: [40, 0, 0] } } as never,
          dirtyNodes: new Set(['item_stuck' as never]),
        })
      }
      context.position.x = 40
      context.updateWorldMatrix(true, true)
      await renderer.advanceFrames(18, 0.1)
      expect(light.target.position.x).toBe(0)
      await renderer.advanceFrames(3, 0.1)
      expect(light.target.position.x).toBeCloseTo(40)
      expect(light.shadow.camera.right).toBeGreaterThan(100)
      expect(useScene.getState().dirtyNodes.has('item_stuck' as never)).toBe(true)
      // The periodic fallback keeps fitting even while the unrelated item remains dirty.
      context.position.x = 80
      context.updateWorldMatrix(true, true)
      await renderer.advanceFrames(5, 0.1)
      expect(light.target.position.x).toBeCloseTo(80)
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
  'an edit refits and redraws when its %s producer drains outside perf',
  async (producer) => {
    const roofPending = spyOn(roofSystem, 'hasPendingRoofMerges').mockReturnValue(false)
    const previousScene = useScene.getState()
    useViewer.getState().setProjectPresentation({
      shadows: true,
      lighting: {
        lights: [{ position: [10, 10, 10], color: '#fff', intensity: 2, castShadow: true }],
      },
    })
    let finish = false
    function Producer() {
      useFrame(() => {
        if (!finish) return
        context.position.x = 40
        drainStats.pendingNeighbours = 0
        roofPending.mockReturnValue(false)
        useScene.setState({ dirtyNodes: new Set() })
        finish = false
      }, 5)
      return null
    }
    const renderer = await create(
      <>
        <Lights />
        <Producer />
      </>,
    )
    try {
      await renderer.advanceFrames(1, 0.016)
      const light = renderer.scene.findAllByType('DirectionalLight')[0]!
        .instance as DirectionalLight
      const before = light.target.position.x
      useScene.setState({
        nodes: {
          ...useScene.getState().nodes,
          'item_shadow-test-context': { type: 'item', position: [40, 0, 0] },
        } as never,
        dirtyNodes: new Set(['item_shadow-test-context' as never]),
      })
      useScene.setState({ dirtyNodes: new Set() })
      if (producer === 'wall') drainStats.pendingNeighbours = 1
      else roofPending.mockReturnValue(true)
      for (let frame = 0; frame < 5; frame++) {
        await renderer.advanceFrames(1, 0.016)
        advanceShadowFrame([light])
      }
      expect(light.target.position.x).toBe(before)
      light.shadow.needsUpdate = false
      markCachedShadows([light], false)
      light.shadow.needsUpdate = false
      finish = true
      await renderer.advanceFrames(1, 0.016)
      expect(light.target.position.x - before).toBeCloseTo(40)
      light.shadow.needsUpdate = false
      markCachedShadows([light], false)
      expect(light.shadow.needsUpdate).toBe(true)
      light.shadow.needsUpdate = false
      markCachedShadows([light], false)
      expect(light.shadow.needsUpdate).toBe(true)
    } finally {
      drainStats.pendingNeighbours = 0
      roofPending.mockRestore()
      await renderer.unmount()
      useScene.setState(previousScene, true)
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
  const previousScene = useScene.getState()
  useScene.setState({
    nodes: { item_shadow: { type: 'item', [field]: 'old' } } as never,
    dirtyNodes: new Set(),
  })
  useViewer.getState().setProjectPresentation({
    shadows: true,
    lighting: {
      lights: [{ position: [10, 10, 10], color: '#fff', intensity: 2, castShadow: true }],
    },
  })
  const renderer = await create(<Lights />)
  try {
    await renderer.advanceFrames(1, 0.016)
    const light = renderer.scene.findAllByType('DirectionalLight')[0]!.instance as DirectionalLight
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
    useScene.setState(previousScene, true)
  }
})
