/** GPU-free progressive load, element compilation and autosave: bun run <file> scene.json. */
import { readFileSync } from 'node:fs'
import { type AnyNodeId, createElementTransformResolver, isElementNode } from '@pascal-app/core'
import {
  DocumentWorkerPool,
  type GeometryWorkerOutput,
  type GeometryWorkerRequest,
  loadSceneProgressively,
  SceneDocument,
  SceneSerializer,
} from '@pascal-app/core/document'
import { geometryBufferHash } from '@pascal-app/core/geometry'
import { Group, Matrix4, MeshStandardMaterial } from 'three'
import { DocumentCompiler } from '../../packages/viewer/src/engine/compiler/document-compiler'
import { RenderCompiler } from '../../packages/viewer/src/engine/compiler/render-compiler'
import type { CompilerPrimitive } from '../../packages/viewer/src/engine/compiler/types'
import { connectGeometryWorkers } from '../../packages/viewer/src/lib/geometry-workers'

for (const file of process.argv.slice(2)) {
  const json = readFileSync(file, 'utf8')
  const document = new SceneDocument()
  const chunks: number[] = []
  const stages: { ms: number; nodes: number }[] = []
  const started = performance.now()
  let lastTick = started
  const delays: number[] = []
  const timer = setInterval(() => {
    const now = performance.now()
    delays.push(Math.max(0, now - lastTick - 1))
    lastTick = now
  }, 1)
  await loadSceneProgressively(document, json, {
    onTask: (ms) => chunks.push(ms),
    onStage: () => {
      stages.push({ ms: performance.now() - started, nodes: document.nodeCount })
    },
  })
  const loadMs = performance.now() - started
  const loadDelay = Math.max(0, ...delays)
  delays.length = 0
  const geometryWorkers = connectGeometryWorkers(document, () => {})
  const elements = new DocumentWorkerPool<GeometryWorkerRequest, GeometryWorkerOutput>(
    document,
    () =>
      new Worker(new URL('../../packages/nodes/src/shared/geometry.worker.ts', import.meta.url)),
    2,
  )
  const compiler = new RenderCompiler(new Group())
  compiler.workers = geometryWorkers.pool
  const material = new MeshStandardMaterial()
  const adapter = new DocumentCompiler(compiler, document, {
    owns: isElementNode,
    build: async (node, rows) => {
      const { result, dependencies } = await elements.run({ nodeId: node.id, rows })
      const frame = new Matrix4().fromArray(
        createElementTransformResolver(document).resolve({
          nodeId: node.id as `element_${string}`,
        }),
      )
      const primitives: CompilerPrimitive[] = []
      for (const part of result.parts) {
        const hash = part.bufferHash ?? geometryBufferHash(part)
        for (let i = 0; i < (part.instanceMatrices?.length ?? 16) / 16; i++) {
          const address = part.instanceKeys?.[i] ?? node.id
          const matrix = part.instanceMatrices
            ? new Matrix4().fromArray(part.instanceMatrices, i * 16)
            : new Matrix4()
          if (part.localMatrix) matrix.multiply(new Matrix4().fromArray(part.localMatrix))
          primitives.push({
            key: `${address}\0${part.partId}\0${part.materialSlot}`,
            address,
            nodeId: node.id,
            storeyId: node.parentId ?? '',
            material,
            part,
            matrix: matrix.premultiply(frame),
            geometryHash: hash,
          })
        }
      }
      return { primitives, dependencies }
    },
    preview: () => null,
    changed: () => {},
  })
  const buildStart = performance.now()
  await adapter.settle()
  const compileMs = performance.now() - buildStart
  const compileDelay = Math.max(0, ...delays)
  const compileDelayP95 = delays.sort((a, b) => a - b)[Math.floor(delays.length * 0.95)] ?? 0
  const serializedStart = performance.now()
  const baselineJson = JSON.stringify(document.snapshot())
  const serializeBeforeMs = performance.now() - serializedStart
  const serializer = new SceneSerializer(document)
  await serializer.checkpoint()
  serializer.pool.stats.maxPostMs = 0
  const saveMain: number[] = []
  const saveDeliveryDelays: number[] = []
  let savedJson: string | undefined
  const id = (
    Object.values(document.view().nodes).find(isElementNode) ?? document.byKind('wall')[0]
  )?.id as AnyNodeId
  if (id)
    for (let i = 0; i < 10; i++) {
      document.transact({ origin: 'local', history: 'record' }, (tx) =>
        tx.updateNode(id, { name: `Saved ${i}` }),
      )
      const at = performance.now()
      const checkpoint = serializer.checkpoint()
      saveMain.push(performance.now() - at)
      lastTick = performance.now()
      delays.length = 0
      const saved = await checkpoint
      savedJson = saved.json
      await new Promise<void>((resolve) => setTimeout(resolve, 2))
      saveDeliveryDelays.push(Math.max(0, ...delays))
    }
  clearInterval(timer)
  if (savedJson && JSON.parse(savedJson).nodes[id].name !== 'Saved 9')
    throw new Error('Stale save payload')
  const maxLoadTask = Math.max(0, ...chunks)
  const p95LoadTask = chunks.sort((a, b) => a - b)[Math.floor(chunks.length * 0.95)] ?? 0
  const saveMainMax = Math.max(serializer.pool.stats.maxPostMs, ...saveMain)
  const saveDeliveryDelay = Math.max(0, ...saveDeliveryDelays)
  console.log(
    JSON.stringify({
      file: file.split('/').pop(),
      nodes: document.nodeCount,
      loadMs,
      stages,
      maxLoadTask,
      p95LoadTask,
      loadDelay,
      compileMs,
      compileDelay,
      compileDelayP95,
      primitives: compiler.identity.slots.size,
      pages: compiler.pages.size,
      serializeBeforeMs,
      saveMainMax,
      saveDeliveryDelay,
      bytes: baselineJson.length,
      maxGeometryPost: Math.max(elements.stats.maxPostMs, geometryWorkers.pool.stats.maxPostMs),
      pass:
        maxLoadTask <= 50 &&
        p95LoadTask <= 8 &&
        compileDelay <= 50 &&
        compileDelayP95 <= 8 &&
        saveMainMax < 5 &&
        saveDeliveryDelay < 5,
    }),
  )
  if (
    maxLoadTask > 50 ||
    p95LoadTask > 8 ||
    compileDelay > 50 ||
    compileDelayP95 > 8 ||
    saveMainMax >= 5 ||
    saveDeliveryDelay >= 5
  )
    process.exitCode = 1
  adapter.dispose()
  elements.dispose()
  geometryWorkers.dispose()
  serializer.dispose()
  material.dispose()
  document.dispose()
}
