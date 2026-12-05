import { afterEach, beforeEach, expect, test } from 'bun:test'
import { resetSceneHistoryPauseDepth, sceneRegistry, useScene } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { create } from '@react-three/test-renderer'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial } from 'three'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import {
  type GpuWorkCounters,
  installGpuWorkCounters,
  recordPerfBatchRelease,
  resetGpuWorkCounters,
} from '../../lib/gpu-pass-timing'
import type { PerfActionReceipt } from '../../lib/perf-actions'
import useViewer from '../../store/use-viewer'
import { PerfMonitor } from './perf-monitor'

type Probe = {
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

beforeEach(resetHistory)

afterEach(() => {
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
  const renderer = await create(<PerfMonitor />)
  try {
    const probe = (
      globalThis as {
        __pascalPerf?: {
          projectNode: (id: string) => unknown
          nodeMatrixWorld: (id: string) => number[] | null
        }
      }
    ).__pascalPerf!
    expect(probe.projectNode('element_probe')).not.toBeNull()
    expect(probe.nodeMatrixWorld('element_probe')![12]).toBe(2)
    expect(standIn.children).toHaveLength(0)
  } finally {
    await renderer.unmount()
    compiler.clear()
    sceneRegistry.clear()
    material.dispose()
    if (!hadWindow) delete (globalThis as { window?: unknown }).window
  }
})
