import { afterEach, beforeEach, expect, test } from 'bun:test'
import { resetSceneHistoryPauseDepth, sceneRegistry, useScene } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { getRootState } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import {
  BoxGeometry,
  Group,
  Matrix4,
  MeshStandardMaterial,
  PerspectiveCamera,
  SpotLight,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { registerRoomShadowSpots } from '../../lib/daylight/room-shadow-lighting'
import { daylightRooms } from '../../lib/daylight/rooms'
import {
  type GpuWorkCounters,
  installGpuWorkCounters,
  recordPerfBatchRelease,
  resetGpuWorkCounters,
} from '../../lib/gpu-pass-timing'
import type { PerfActionReceipt } from '../../lib/perf-actions'
import {
  type OptimizationStatus,
  type OptimizationView,
  readOptimizationView,
  setOptView,
} from '../../lib/perf-panel-store'
import useViewer from '../../store/use-viewer'
import { PerfMonitor } from './perf-monitor'
import { ViewerEngineContext } from './viewer-island'

type Probe = {
  optimizationStats: () => OptimizationStatus | null
  optView: () => OptimizationView
  setOptView: typeof setOptView
  daylightStats: () => Record<string, unknown>
  history: () => { past: number; future: number; tracking: boolean; pauseDepth: number }
  selection: () => { levelId: string | null; selectedIds: string[] }
  gpuWork: () => GpuWorkCounters
  actionReceipts: () => PerfActionReceipt[]
}

// Other test files share this process's scene store: start from clean history.
function resetHistory() {
  resetSceneHistoryPauseDepth()
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
  resetGpuWorkCounters()
}

// The test canvas has no RAF loop. Three still cancels it when R3F releases the renderer.
const globals = globalThis as {
  IS_REACT_ACT_ENVIRONMENT?: boolean
  cancelAnimationFrame?: (id: number) => void
}
const priorAct = globals.IS_REACT_ACT_ENVIRONMENT
const priorCancel = globals.cancelAnimationFrame
let priorViewer = useViewer.getState()
beforeEach(() => {
  priorViewer = useViewer.getState()
  resetHistory()
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globals.cancelAnimationFrame ??= () => {}
})

afterEach(() => {
  if (priorAct === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT
  else globals.IS_REACT_ACT_ENVIRONMENT = priorAct
  if (priorCancel === undefined) delete globals.cancelAnimationFrame
  useViewer.setState(priorViewer, true)
  setOptView('off')
  resetSceneHistoryPauseDepth()
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
  resetGpuWorkCounters()
})

test('the ?perf probe exposes history, selection, gpuWork and actionReceipts while PerfMonitor is mounted', async () => {
  // The probe hangs off `window`; bun's test runtime has none, so alias it for this mount.
  const hadWindow = 'window' in globalThis
  if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis
  const renderer = await create(<PerfMonitor />)
  try {
    const probe = (globalThis as { __pascalPerf?: Probe }).__pascalPerf
    expect(probe).toBeDefined()
    expect(probe!.history()).toMatchObject({ past: 0, future: 0, tracking: true, pauseDepth: 0 })
    expect(probe!.actionReceipts()).toEqual([])
    expect(probe!.gpuWork()).toEqual({
      renderPipelines: 0,
      computePipelines: 0,
      buffersCreated: 0,
      bytesUploaded: 0,
      batchReleases: 0,
      batchMerges: 0,
      batchRebuilds: 0,
    })

    const device = { createRenderPipeline: () => ({}) }
    installGpuWorkCounters(device)
    device.createRenderPipeline()
    recordPerfBatchRelease(2)

    expect(probe!.gpuWork()).toMatchObject({ renderPipelines: 1, batchReleases: 2 })

    useViewer.getState().setSelection({ levelId: 'level_probe', selectedIds: ['wall_probe'] })
    expect(probe!.selection()).toMatchObject({
      levelId: 'level_probe',
      selectedIds: ['wall_probe'],
    })
  } finally {
    await renderer.unmount()
    expect((globalThis as { __pascalPerf?: Probe }).__pascalPerf).toBeUndefined()
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
  }
})

test('probing a compiled element projects it without materializing it', async () => {
  const hadWindow = 'window' in globalThis
  if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis
  const revision = { epoch: 'test', sequence: 1 }
  const compiler = new RenderCompiler(new Group())
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  const box = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const part: PlainMeshPart = {
    partId: 'box',
    materialSlot: 'body',
    positions: box.attributes.position!.array as Float32Array,
    normals: box.attributes.normal!.array as Float32Array,
    indices: box.index!.array as Uint16Array,
    bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
  }
  compiler.apply({
    revision,
    upsert: [
      {
        key: 'element_probe#0/body',
        address: 'element_probe#0/body',
        nodeId: 'element_probe',
        storeyId: 'level_probe',
        part,
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeTranslation(1, 0, 0),
      },
    ],
  })
  const standIn = compiler.standIns.get('element_probe')!
  standIn.position.set(2, 0, 0)
  standIn.updateMatrix()
  const camera = new PerspectiveCamera(60, 2, 0.1, 100)
  camera.position.set(0, 0, 10)
  camera.updateMatrixWorld(true)
  const renderer = await create(<PerfMonitor />, { camera, width: 800, height: 400 })
  try {
    const probe = (
      globalThis as {
        __pascalPerf?: {
          projectNode: (id: string) => { x: number; y: number; behindCamera: boolean } | null
          nodeMatrixWorld: (id: string) => number[] | null
        }
      }
    ).__pascalPerf!
    compiler.root.position.set(1, 3, 0)
    const projected = new Vector3(3, 3, 0).project(camera)
    const actual = probe.projectNode('element_probe')!
    expect(actual.x).toBeCloseTo(((projected.x + 1) / 2) * 800)
    expect(actual.y).toBeCloseTo(((1 - projected.y) / 2) * 400)
    expect(actual.behindCamera).toBe(false)
    for (const reversed of [false, true]) {
      Object.assign(camera, { coordinateSystem: WebGPUCoordinateSystem, _reversedDepth: reversed })
      for (const z of [10, -10]) {
        camera.position.z = z
        camera.updateProjectionMatrix()
        camera.updateMatrixWorld(true)
        expect(probe.projectNode('element_probe')!.behindCamera).toBe(z < 0)
      }
    }
    // Dirty the frame again so nodeMatrixWorld cannot reuse projectNode's update.
    standIn.position.set(4, 2, 1)
    standIn.updateMatrix()
    compiler.root.position.set(2, 1, 0)
    expect(probe.nodeMatrixWorld('element_probe')).toEqual(
      new Matrix4().makeTranslation(6, 3, 1).toArray(),
    )
    expect(standIn.children).toHaveLength(0)
  } finally {
    await renderer.unmount()
    compiler.clear()
    sceneRegistry.clear()
    material.dispose()
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
  }
})

test('daylight stats count active spots, report enclosure decisions and expose history on demand', async () => {
  const hadWindow = 'window' in globalThis
  if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis
  const previous = daylightRooms.rooms
  daylightRooms.rooms = [
    {
      zone: { id: 'hall' },
      enclosed: true,
      enclosure: { reason: 'covered', samples: 9, covered: 8 },
    },
    {
      zone: { id: 'deck' },
      enclosed: false,
      enclosure: { reason: 'open-air', samples: 9, covered: 9 },
    },
  ] as typeof previous
  const renderer = await create(
    <>
      <spotLight name="Daylight.RoomShadow" intensity={7} />
      <spotLight name="Daylight.RoomShadow" intensity={0} />
      <spotLight intensity={6} />
      <PerfMonitor />
    </>,
  )
  try {
    const probe = (globalThis as { __pascalPerf?: Probe }).__pascalPerf!
    expect(probe.daylightStats()).toMatchObject({
      enclosedRooms: 1,
      openRooms: 1,
      pmremPublished: 0,
      giPublished: 0,
      activeRoomLamps: 1,
      locationSource: expect.any(String),
      exposure: expect.any(Number),
      aoInvalidations: 0,
      roomEnclosures: [
        { id: 'hall', reason: 'covered' },
        { id: 'deck', reason: 'open-air' },
      ],
    })
  } finally {
    await renderer.unmount()
    daylightRooms.rooms = previous
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
  }
})

test('daylightStats counts registered room spots even when mounted under a wrapper group', async () => {
  const hadWindow = 'window' in globalThis
  if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis
  const lit = new SpotLight(0xffffff, 3)
  lit.name = 'Daylight.RoomShadow'
  const dark = new SpotLight(0xffffff, 0)
  dark.name = 'Daylight.RoomShadow'
  const hidden = new SpotLight(0xffffff, 5)
  hidden.name = 'Daylight.RoomShadow'
  hidden.visible = false
  const renderer = await create(
    <>
      <group name="island-root">
        <primitive object={lit} />
        <primitive object={dark} />
        <primitive object={hidden} />
      </group>
      <PerfMonitor />
    </>,
  )
  const scene = getRootState(renderer.scene.instance)!.scene
  const unregister = registerRoomShadowSpots(scene, [lit, dark, hidden])
  try {
    const probe = (globalThis as { __pascalPerf?: Probe }).__pascalPerf!
    expect(probe.daylightStats()).toMatchObject({ activeRoomLamps: 1 })
  } finally {
    unregister()
    await renderer.unmount()
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
  }
})

test('the panel and probe share view selection, reject invalid inputs and clear freeze when leaving culling', async () => {
  const hadWindow = 'window' in globalThis
  if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis
  const renderer = await create(<PerfMonitor />)
  try {
    const probe = (globalThis as { __pascalPerf?: Probe }).__pascalPerf!
    const state = getRootState(renderer.scene.instance)!
    state.clock.elapsedTime = 0.6
    await renderer.advanceFrames(1, 0.6)
    expect(probe.optimizationStats()).toMatchObject({
      bundles: { draws: 0, total: 0, reason: 'unavailable' },
      drs: null,
      aoInvalidations: 0,
      counts: null,
      shadowRate: 0,
    })
    await act(async () => probe.setOptView('culling', true))
    expect(readOptimizationView()).toEqual({ mode: 'culling', freeze: true })
    await act(async () => setOptView('shading'))
    expect(probe.optView()).toEqual({ mode: 'shading', freeze: false })
    await act(async () => probe.setOptView('invalid' as never))
    expect(probe.optView().mode).toBe('shading')
    await act(async () => probe.setOptView('off'))
    expect(readOptimizationView()).toEqual({ mode: 'off', freeze: false })
  } finally {
    await renderer.unmount()
    setOptView('off')
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
  }
})

test('optimization.bundles.draws subtracts bundledTransparentDraws from bundledDraws', async () => {
  const hadWindow = 'window' in globalThis
  if (!hadWindow) (globalThis as { window?: unknown }).window = globalThis
  const mockEngine = {
    renderBundleStats: {
      bundledDraws: 120,
      unbundledDraws: 5,
      skippedReason: null,
      groups: 3,
      replayedGroups: 3,
      unstableDraws: 0,
      warmingGroups: 0,
      evictedGroups: 0,
    },
    renderBundleDiagnostics: {
      totalOpaque: 100,
      bundledTransparentDraws: 25,
    },
    dynamicResolution: null,
  } as unknown as React.ComponentProps<typeof ViewerEngineContext.Provider>['value']
  const renderer = await create(
    <ViewerEngineContext.Provider value={mockEngine}>
      <PerfMonitor />
    </ViewerEngineContext.Provider>,
  )
  try {
    const probe = (globalThis as { __pascalPerf?: Probe }).__pascalPerf!
    const state = getRootState(renderer.scene.instance)!
    state.clock.elapsedTime = 0.6
    await renderer.advanceFrames(1, 0.6)
    expect(probe.optimizationStats()?.bundles).toEqual({
      draws: 95,
      total: 100,
      reason: null,
    })
  } finally {
    await renderer.unmount()
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
  }
})
