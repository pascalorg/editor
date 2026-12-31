import {
  loadPlugin,
  useScene,
  type AnyNodeId,
  isNativeDoor,
  isNativeWindow,
} from '@pascal-app/core'
import { renderPlugin } from '@pascal-app/nodes/render'
import { Viewer, useViewer, useViewerEngine, configureViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { Box3, Vector3 } from 'three'
import { readCompilerCensus } from '../../packages/viewer/dist/lib/compiler-census'

const trace = new URL(location.href).searchParams.has('trace')
const sweep = new URL(location.href).searchParams.has('sweep')
const commands = { draws: 0, submits: 0, writes: 0 }
// Optional diagnostic only. Keep the instrumented WebGPU path out of timing trials.
if (trace) {
  const wrap = (api: object, name: string, count: () => void) => {
    const method = Reflect.get(api, name)
    Reflect.set(api, name, function (this: unknown, ...args: unknown[]) {
      count()
      return Reflect.apply(method, this, args)
    })
  }
  const gpu = window as unknown as { GPUQueue: Function; GPURenderPassEncoder: Function }
  for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'])
    wrap(gpu.GPURenderPassEncoder.prototype, name, () => commands.draws++)
  wrap(gpu.GPUQueue.prototype, 'submit', () => commands.submits++)
  wrap(gpu.GPUQueue.prototype, 'writeBuffer', () => commands.writes++)
}
const data = await (await fetch('/scene.json')).json()
configureViewer({ assetsBaseUrl: location.origin })
await loadPlugin(renderPlugin)
const started = performance.now()
useScene.getState().setScene(data.nodes, data.rootNodeIds, {
  materials: data.materials,
  collections: data.collections,
  installedPlugins: data.installedPlugins,
})
useViewer.getState().setTextures(false)
const nodes = Object.values(useScene.getState().nodes)
const openings = nodes.filter((n) => isNativeDoor(n) || isNativeWindow(n))
const door = nodes.find(isNativeDoor)!
const level = nodes.find((n) => n.type === 'level')!
useViewer.getState().setSelection({
  buildingId: nodes.find((n) => n.type === 'building')!.id,
  levelId: level.id,
  selectedIds: [],
})

function Probe() {
  const engine = useViewerEngine()
  useEffect(() => {
    if (!engine) return
    const { identity } = engine.compiler
    const parts = (id: AnyNodeId) =>
      Array.from(identity.nodes.get(id) ?? [], (key) => identity.slots.get(key)!.primitive)
    let renderStart = 0
    const stop = engine.onFrame('render', () => {
      commands.draws = commands.submits = commands.writes = 0
      renderStart = performance.now()
    })
    const samples: { cpuMs: number; draws: number; triangles: number; gpu?: typeof commands }[] = []
    const snapshot = () => {
      const buffers = new Set<ArrayBufferLike>()
      const shapes = openings.map(({ id }) =>
        parts(id)
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
          .map((p) => {
            if (p.address !== id || p.nodeId !== id) throw new Error('Wrong owner')
            for (const v of Object.values(p.part)) if (ArrayBuffer.isView(v)) buffers.add(v.buffer)
            return [p.key, p.geometryHash, p.matrix.elements.slice(), p.material.type]
          }),
      )
      if (shapes.some((s) => !s.length)) throw new Error('Missing opening geometry')
      return {
        shapes,
        bytes: [...buffers].reduce((n, b) => n + b.byteLength, 0),
        census: readCompilerCensus(),
        rendererMemory: { ...engine.renderer.info.memory },
        calls: engine.renderer.info.render.drawCalls,
        geometries: engine.renderer.info.memory.geometries,
      }
    }
    const frame = () =>
      new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No frame in 15 seconds')), 15000)
        const off = engine.onFrame('post', () => {
          clearTimeout(timer)
          off()
          const end = performance.now()
          const info = engine.renderer.info.render
          samples.push({
            cpuMs: end - renderStart,
            draws: info.drawCalls,
            triangles: info.triangles,
            gpu: trace ? { ...commands } : undefined,
          })
          resolve(end)
        })
        engine.requestFrame('invalidate')
      })
    async function settled() {
      const deadline = performance.now() + 30000
      do {
        await frame()
        if (performance.now() > deadline) throw new Error('Compiler did not settle')
      } while (!engine!.documentCompiler || engine!.documentCompiler.pendingCount)
      return performance.now()
    }
    const firstFrame = settled().then((time) => time - started)
    async function run(count: number) {
      const cold = await firstFrame
      const bounds = new Box3().setFromPoints(
        openings.map(({ id }) => new Vector3().setFromMatrixPosition(parts(id)[0]!.matrix)),
      )
      const center = bounds.getCenter(new Vector3())
      const radius = Math.max(10, bounds.getSize(new Vector3()).length())
      const orbit = (i: number) => {
        const angle = 0.7 + i / 100
        const camera = engine!.camera
        camera.position
          .set(Math.sin(angle) * radius, radius * 0.65, Math.cos(angle) * radius)
          .add(center)
        camera.lookAt(center)
        camera.updateMatrixWorld()
      }
      orbit(0)
      await frame()
      const frameMs: number[] = [],
        editMs: number[] = []
      let t = await frame()
      for (let i = 0; i < 36; i++) {
        if (i === 6) samples.length = 0
        orbit(i + 1)
        const end = await frame()
        if (i >= 6) frameMs.push(end - t)
        t = end
      }
      const orbitFrames = samples.splice(0)
      // Sample at the same camera pose before and after the edit sequence.
      await settled()
      const initial = snapshot()
      const start = parts(door.id)[0]!.matrix.elements.slice()
      for (let i = 0; i < count + 4; i++) {
        if (i === 4) samples.length = 0
        const t = performance.now()
        const [x, y, z] = door.position
        const home = sweep ? i === count + 3 : i % 2 === 1
        const step = sweep ? (0.1 * (i + 1)) / (count + 3) : 0.1
        useScene.getState().updateNode(door.id, { position: [home ? x : x + step, y, z] })
        const end = await settled()
        if (i >= 4) editMs.push(end - t)
        if (parts(door.id)[0]!.matrix.elements.every((v, j) => v === start[j]) !== home)
          throw new Error('Wrong door pose')
      }
      const final = snapshot()
      if (JSON.stringify(initial.shapes) !== JSON.stringify(final.shapes))
        throw new Error('Changed geometry after round trip')
      return {
        cold,
        sweep,
        orbitFrames,
        editFrames: samples,

        initial,
        final,
        frameMs,
        editMs,
        openings: openings.length,
        backend: engine!.backend,
      }
    }
    Object.assign(window, { run })
    return stop
  }, [engine])
  return null
}
createRoot(document.getElementById('root')!).render(
  <Viewer
    daylight={false}
    disablePostFx
    defaultRender={{ textures: false }}
    selectionManager="custom"
  >
    <Probe />
  </Viewer>,
)
