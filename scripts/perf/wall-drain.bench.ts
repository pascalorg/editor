/** Headless legacy wall/opening drain: bun run <this file> scene.json [...]. */
import { readFileSync } from 'node:fs'
import {
  AnyNode,
  type AnyNodeId,
  initSpatialGridSync,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import {
  doorBatchable,
  windowBatchable,
} from '../../packages/nodes/src/shared/node-batch/batchable'
import { collectBatchCandidate } from '../../packages/nodes/src/shared/node-batch/candidates'
import { NodeBatchStore } from '../../packages/nodes/src/shared/node-batch/store'
import {
  advanceWallTreatmentLevels,
  resetWallTreatmentLevels,
} from '../../packages/nodes/src/wall/system'
import { beginFrameWork, endFrameWork } from '../../packages/viewer/src/lib/frame-work'
import { connectGeometryWorkers } from '../../packages/viewer/src/lib/geometry-workers'
import { updateDoorMesh } from '../../packages/viewer/src/systems/door/door-system'
import { drainStats } from '../../packages/viewer/src/systems/wall/wall-build-lifecycle'
import {
  getPendingWallRebuildCount,
  runWallBuildFrame,
} from '../../packages/viewer/src/systems/wall/wall-system'
import { updateWindowMesh } from '../../packages/viewer/src/systems/window/window-system'

for (const file of process.argv.slice(2)) {
  const restoreRegistry = nodeRegistry._snapshot()
  for (const [kind, batchable] of [
    ['door', doorBatchable],
    ['window', windowBatchable],
  ] as const) {
    nodeRegistry._register({ kind, schemaVersion: 1, capabilities: { batchable } } as never)
  }
  const graph = JSON.parse(readFileSync(file, 'utf8'))
  const parsedNodes = Object.fromEntries(
    Object.entries(graph.nodes).map(([id, node]) => [id, AnyNode.parse(node)]),
  )
  useScene.getState().setScene(parsedNodes, graph.rootNodeIds)
  await Promise.resolve()
  const nodes = useScene.document.view().nodes
  const stopSpatial = initSpatialGridSync()
  const meshes: Mesh[] = []
  const material = new MeshBasicMaterial()
  const roots = new Map<string, Group>()
  for (const node of Object.values(nodes)) {
    if (node.type === 'level') {
      const root = new Group()
      roots.set(node.id, root)
      sceneRegistry.nodes.set(node.id, root)
    }
    if (!['wall', 'door', 'window'].includes(node.type)) continue
    const mesh = new Mesh(new BoxGeometry(), material)
    sceneRegistry.nodes.set(node.id, mesh)
    sceneRegistry.byType[node.type]!.add(node.id)
    meshes.push(mesh)
  }
  for (const node of Object.values(nodes)) {
    if (node.parentId) {
      const mesh = sceneRegistry.nodes.get(node.id)
      if (mesh) sceneRegistry.nodes.get(node.parentId)?.add(mesh)
    }
  }
  const wallIds = Object.values(nodes)
    .filter((node) => node.type === 'wall')
    .map((node) => node.id)
  const openingIds = Object.values(nodes)
    .filter((node) => node.type === 'door' || node.type === 'window')
    .map((node) => node.id)
  const dirty = useScene.getState().dirtyNodes
  dirty.clear()
  for (const id of [...wallIds, ...openingIds]) dirty.add(id)
  const batches = new NodeBatchStore((id) => roots.get(id))
  const durations: number[] = []
  const wallDurations: number[] = []
  const slowFrames: { frame: number; treatment: number; openings: number; walls: number }[] = []
  let treatmentPending = false
  let frames = 0
  let stalled = 0
  const workers =
    process.env.PASCAL_GEOMETRY_WORKERS === '1'
      ? connectGeometryWorkers(useScene.document, () => {})
      : undefined
  const start = performance.now()
  while (
    (dirty.size || getPendingWallRebuildCount() || treatmentPending) &&
    frames < 100000 &&
    stalled < 30 &&
    performance.now() - start < 120_000
  ) {
    const before = dirty.size
    const at = performance.now()
    beginFrameWork()
    treatmentPending = advanceWallTreatmentLevels()
    const treatmentEnd = performance.now()
    for (const kind of ['door', 'window']) {
      const openingStart = performance.now()
      let count = 0
      for (const id of dirty) {
        const node = nodes[id]!
        if (node.type !== kind) continue
        if (workers && performance.now() - at >= 4) break
        const mesh = sceneRegistry.nodes.get(id) as Mesh
        const built =
          node.type === 'door'
            ? updateDoorMesh(node, mesh)
            : node.type === 'window'
              ? updateWindowMesh(node, mesh)
              : false
        if (built) {
          dirty.delete(id)
          if (node.parentId) dirty.add(node.parentId as AnyNodeId)
        }
        if (++count >= 16 || performance.now() - openingStart >= 8) break
      }
    }
    const wallStart = performance.now()
    runWallBuildFrame()
    wallDurations.push(performance.now() - wallStart)
    endFrameWork()
    const duration = performance.now() - at
    durations.push(duration)
    if (duration > 20)
      slowFrames.push({
        frame: frames,
        treatment: treatmentEnd - at,
        openings: wallStart - treatmentEnd,
        walls: performance.now() - wallStart,
      })
    if (
      before === dirty.size &&
      drainStats.wallsConsumedThisFrame === 0 &&
      !treatmentPending &&
      !workers?.pool.pending
    )
      stalled++
    else stalled = 0
    frames++
    if (workers && frames % 500 === 0)
      console.error(
        JSON.stringify({
          frames,
          dirty: dirty.size,
          queued: workers.pool.pending,
          firstBuilds: drainStats.firstBuilds,
          elapsed: performance.now() - start,
        }),
      )
    if (workers) await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  const cpuMs = performance.now() - start
  const loadRemaining = dirty.size
  // Use the real opening candidate collector and batch store, without a renderer/GPU.
  const batchStart = performance.now()
  const batchDurations: number[] = []
  let candidateCount = 0
  for (let offset = 0; offset < openingIds.length; offset += 32) {
    const taskStart = performance.now()
    const candidates = openingIds
      .slice(offset, offset + 32)
      .filter((id) => !dirty.has(id) && !dirty.has(nodes[id]!.parentId as AnyNodeId))
      .flatMap((id) => {
        const candidate = collectBatchCandidate(id)
        return candidate ? [candidate] : []
      })
    candidateCount += candidates.length
    batches.join(candidates, 1)
    for (const candidate of candidates) {
      if (batches.syncUnchangedNode(candidate.nodeId, candidate) !== 'same')
        throw new Error('Unstable batch')
    }
    batchDurations.push(performance.now() - taskStart)
    if (workers) await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  const batchMs = performance.now() - batchStart
  const switchStart = performance.now()
  const switchIds = wallIds.filter((id) => nodes[id]!.parentId === nodes[wallIds[0]!]!.parentId)
  for (const id of switchIds) dirty.add(id)
  let switchFrames = 0
  while (!loadRemaining && (dirty.size || getPendingWallRebuildCount()) && switchFrames++ < 20000) {
    runWallBuildFrame()
    if (workers) await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
  wallDurations.sort((a, b) => a - b)
  durations.sort((a, b) => a - b)
  batchDurations.sort((a, b) => a - b)
  const maxBatchTaskMs = batchDurations.at(-1) ?? 0
  const p95BatchTaskMs = batchDurations[Math.floor(batchDurations.length * 0.95)] ?? 0
  console.log(
    JSON.stringify({
      file: file.split('/').pop(),
      walls: wallIds.length,
      openings: openingIds.length,
      elapsedMs: cpuMs,
      cpuMs: durations.reduce((sum, ms) => sum + ms, 0),
      workers: !!workers,
      maxWorkerPostMs: workers?.pool.stats.maxPostMs,
      workerJobs: workers?.pool.stats.completedJobs,
      failedWorkerJobs: workers?.pool.stats.failedJobs,
      frames,
      loadRemaining,
      remaining: dirty.size,
      maxWallMs: wallDurations.at(-1),
      p95WallMs: wallDurations[Math.floor(wallDurations.length * 0.95)],
      pending: getPendingWallRebuildCount(),
      p95Ms: durations[Math.floor(durations.length * 0.95)],
      maxMs: durations.at(-1),
      slowFrames: slowFrames
        .sort((a, b) => b.treatment + b.openings + b.walls - (a.treatment + a.openings + a.walls))
        .slice(0, 10),
      batchMs,
      batchCpuMs: batchDurations.reduce((sum, ms) => sum + ms, 0),
      maxBatchTaskMs,
      p95BatchTaskMs,
      batchNodes: batches.stats().nodes,
      candidateCount,
      switchMs: performance.now() - switchStart,
      switchFrames,
      firstBuilds: drainStats.firstBuilds,
      rebuilds: drainStats.reinvalidationBuilds,
    }),
  )
  if (loadRemaining || dirty.size || getPendingWallRebuildCount()) process.exitCode = 1
  if (
    workers &&
    (durations.at(-1)! > 50 ||
      durations[Math.floor(durations.length * 0.95)]! > 8 ||
      maxBatchTaskMs > 50 ||
      p95BatchTaskMs > 8)
  )
    process.exitCode = 1
  workers?.dispose()
  stopSpatial()
  resetWallTreatmentLevels()
  restoreRegistry()
  batches.disposeAll()
  for (const mesh of meshes) mesh.geometry.dispose()
  material.dispose()
  sceneRegistry.clear()
  useScene.getState().unloadScene()
}
