import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type SitePresentation, sceneRegistry, useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import type { ReactNode } from 'react'
import {
  Box3,
  BoxGeometry,
  Color,
  type DirectionalLight,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  Vector3,
} from 'three'
import { vec3 } from 'three/tsl'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { setKeyLightDirectionOverride } from '../../lib/key-light-override'
import { perfPendingWork } from '../../lib/perf-pending-work'
import { advanceShadowFrame, markCachedShadows } from '../../lib/shadow-cache'
import { boundsInView, projectedLevel } from '../../lib/visual-lod'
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

test('a stationary camera keeps detail only for offscreen objects that can shadow the view', async () => {
  const camera = new OrthographicCamera(-256, 256, 256, -256, 0.01, 30)
  camera.zoom = 160
  camera.position.set(0, 6, 0)
  camera.up.set(0, 0, -1)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  const bounds = new Box3(new Vector3(-0.69, 0, -0.69), new Vector3(0.69, 0.76, 0.69))
  const pose = new Matrix4().makeTranslation(-2.35, 0, 0)
  const tier = () => projectedLevel(bounds, pose, camera, 512, 2)
  const renderer = await create(<Lights />, { camera, width: 512, height: 512 })
  try {
    expect(boundsInView(bounds, pose, camera)).toBe(false)
    setKeyLightDirectionOverride([-9, 3, 0])
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(0)
    pose.makeTranslation(-4, 0, 0)
    expect(tier()).toBe(0)
    pose.makeTranslation(-4, 0, 5)
    expect(tier()).toBe(2)
    pose.makeTranslation(-2.35, 0, 0)
    setKeyLightDirectionOverride([9, 3, 0])
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(2)
    setKeyLightDirectionOverride([-9, 3, 0])
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(0)
    await act(async () => useViewer.setState({ shadows: false }))
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(2)
    await act(async () => useViewer.setState({ shadows: true }))
    await renderer.advanceFrames(1, 0.016)
    expect(tier()).toBe(0)
  } finally {
    await renderer.unmount()
  }
  expect(tier()).toBe(2)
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
    const roofPending = spyOn(roofSystem, 'hasPendingRoofMerges').mockReturnValue(false)
    let finish = false
    function Producer() {
      useFrame(() => {
        if (!finish) return
        context.position.x = 40
        drainStats.pendingNeighbours = 0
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
      if (producer === 'wall') drainStats.pendingNeighbours = 1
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
      drainStats.pendingNeighbours = 0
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
