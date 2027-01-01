import { sceneRegistry, subscribeSceneCommits, useScene } from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import { type Mesh, type Object3D, type SpotLight, Vector3 } from 'three'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { readCompilerCensus } from '../../lib/compiler-census'
import { readAOHistory } from '../../lib/daylight/frame-history'
import { getRoomShadowSpots } from '../../lib/daylight/room-shadow-lighting'
import { daylightRooms } from '../../lib/daylight/rooms'
import { getUltraSdfStats } from '../../lib/daylight/ultra-sdf-volume'
import { useDaylightSite } from '../../lib/daylight/use-daylight-site'
import { readFrameDemand } from '../../lib/frame-demand'
import { readGpuComputeFrameSamples, readGpuComputeTotals } from '../../lib/gpu-compute-timing'
import {
  flushGpuFrameSamples,
  gpuFrameDiagnostics,
  installGpuWorkCounters,
  readGpuFrameSamples,
  readGpuWorkCounters,
} from '../../lib/gpu-pass-timing'
import { PERF_OVERLAY_ENABLED } from '../../lib/gpu-perf'
import { readGpuUploads } from '../../lib/gpu-upload-sources'
import {
  gpuPassTotals,
  hasActivePerfAction,
  hasUncommittedPerfAction,
  readPerfActionReceipts,
} from '../../lib/perf-actions'
import { type PerfLiveSink, startPerfLiveSink } from '../../lib/perf-live-sink'
import { readPerfLongTasks } from '../../lib/perf-long-tasks'
import { initPerfObservers } from '../../lib/perf-observers'
import {
  type OptimizationCounts,
  publishPerfStats,
  readOptimizationView,
  readPerfBatchStats,
  readPerfStats,
  setOptView,
} from '../../lib/perf-panel-store'
import { readPerfHistory, readPerfSelection } from '../../lib/perf-probe-state'
import {
  clearPerfMeasures,
  drainPerfCounters,
  type PerfCounterBucket,
  readPerfTrackTotal,
} from '../../lib/perf-tracks'
import { advanceSceneCensus, readSceneCensus } from '../../lib/scene-census'
import { readShadowCacheStats, readShadowLedger } from '../../lib/shadow-cache'
import useViewer from '../../store/use-viewer'
import { OptimizationDebugOverlay } from './optimization-debug-overlay'
import {
  areDaylightProbesPaused,
  areDaylightProbesPending,
  readRoomPmremStats,
} from './use-room-probes'
import { useViewerEngine } from './viewer-island'

const SAMPLE_INTERVAL = 0.5 // seconds between display updates
const MAX_TRACK_LINES = 8

// Tracks printed on their own lines above (render path + the engine's
// whole-frame span); everything else drained from perf-tracks lands in TRACKS.
const RENDER_TRACKS = new Set(['gpu-render', 'gpu-queue', 'render-encode', 'frame-cpu'])

type TrackLine = { name: string; totalMs: number; count: number; maxMs: number }

function averageOf(bucket: PerfCounterBucket | undefined): number | null {
  if (!bucket || bucket.count === 0) return null
  return bucket.totalMs / bucket.count
}

/**
 * Headless collector. Runs inside <Canvas> (it needs useFrame + gl.info) and
 * publishes each window's stats to perf-panel-store; the visible panel is
 * <PerfPanel>, mounted outside the canvas — see perf-panel.tsx for why.
 */
export const PerfMonitor = () => {
  const counts = useRef<OptimizationCounts | null>(null)
  const lastShadows = useRef<ReturnType<typeof readShadowCacheStats> | null>(null)
  const frameCount = useRef(0)
  const elapsed = useRef(0)
  // Carry the previous tick's reading forward when no fresh samples arrive,
  // so the display doesn't flicker to "—" on slow resolve windows.
  const lastFrame = useRef({ ms: 0, max: 0 })
  const lastGpu = useRef({ ms: 0, max: 0, seen: false })
  const lastQueue = useRef({ ms: 0, max: 0 })
  const lastEncode = useRef({ ms: 0, max: 0 })

  // Take ownership of info reset. The custom RenderPipeline.render() path
  // we use in post-processing doesn't trigger three.js's automatic per-frame
  // info reset, so drawCalls/triangles accumulate across frames and the display
  // shows lifetime totals. Disabling autoReset and explicitly resetting at
  // each window gives true per-frame averages.
  const engine = useViewerEngine()
  const gl = useThree((s) => s.gl)
  const getThree = useThree((s) => s.get)
  const { source } = useDaylightSite()
  const locationSource = useRef(source)
  locationSource.current = source
  useEffect(() => {
    initPerfObservers()
  }, [])
  // `?perfLog=1` on a loopback host only; null everywhere else.
  const liveSink = useRef<PerfLiveSink | null>(null)
  useEffect(() => {
    liveSink.current = startPerfLiveSink(() => getThree().camera)
    return () => {
      liveSink.current?.stop()
      liveSink.current = null
    }
  }, [getThree])
  // Scripted-probe hooks for the scaling-matrix runner (scripts/perf/…): only
  // mounted with `?perf`, so nothing reaches `window` in normal sessions.
  // `projectNode` returns CSS pixels relative to the canvas, ready for a
  // synthetic click on the node.
  useEffect(() => {
    let sceneCommits = 0
    const stopSceneCommits = subscribeSceneCommits(() => {
      sceneCommits++
    })
    const probe = {
      setOptView,
      optView: readOptimizationView,
      optimizationStats: () => readPerfStats()?.optimization ?? null,
      longTasks: readPerfLongTasks,
      // Document compiler queues, page count and worker-pool stats.
      compiler: readCompilerCensus,
      batchStats: readPerfBatchStats,
      // React commits of the editor tree and their total render time. Stays at zero on a
      // build whose react-dom does not profile: `<Profiler>` reports nothing there.
      reactCommits: () => readPerfTrackTotal('react-render'),
      // `notified` counts every scene commit; `count` and `totalMs` cover the writes the
      // editor times (`store-commit` track). A commit has no observable start from outside
      // the store, so the ones nobody wraps have a count and no duration.
      storeCommits: () => ({ ...readPerfTrackTotal('store-commit'), notified: sceneCommits }),
      // GPU time per render pass (scene, shadow, outline, post) since load, summed over the
      // frames timed; undefined on a device without timestamp queries.
      gpuPasses: () => gpuPassTotals(readPerfTrackTotal),
      flushGpuFrames: flushGpuFrameSamples,
      gpuFrameDiagnostics,
      gpuFrames: readGpuFrameSamples,
      gpuComputeFrames: readGpuComputeFrameSamples,
      gpuComputeTotals: readGpuComputeTotals,
      // Cumulative WebGPU pipeline builds, buffer/texture uploads and node-batch churn since load.
      gpuWork: readGpuWorkCounters,
      gpuUploads: () => readGpuUploads(),
      // Recent gesture receipts, newest first, including per-gesture gpuPasses and gpuWork.
      actionReceipts: readPerfActionReceipts,
      pendingAction: () => hasActivePerfAction() && !hasUncommittedPerfAction(),
      // Undo/redo entry counts and history pause state, and the selection path: what a
      // gesture receipt needs on a production build, where the stores have no handle.
      history: () => readPerfHistory(useScene),
      selection: () => readPerfSelection(useViewer),
      // On-demand loop state: whether it rests, how often it did, and what woke it.
      frameDemand: readFrameDemand,
      daylightProbesPending: areDaylightProbesPending,
      daylightProbesPaused: areDaylightProbesPaused,
      roomPmremStats: readRoomPmremStats,
      ultraSdfStats: getUltraSdfStats,
      daylightStats() {
        const { camera, scene, gl } = getThree()
        const { rooms, gi } = daylightRooms
        const enclosedRooms = rooms.filter((room) => room.enclosed).length
        // ActiveRoomShadowLamps may live under a scene wrapper (e.g. island-root), so read its
        // registered spots first and fall back to direct scene children for standalone test trees.
        const registeredSpots = getRoomShadowSpots(scene)
        const roomSpots =
          registeredSpots.length > 0
            ? registeredSpots
            : scene.children.filter(
                (child): child is SpotLight =>
                  (child as SpotLight).isSpotLight === true && child.name === 'Daylight.RoomShadow',
              )
        const activeRoomLamps = roomSpots.filter(
          (spot) => spot.visible && spot.intensity > 0,
        ).length
        return {
          enclosedRooms,
          openRooms: rooms.length - enclosedRooms,
          roomEnclosures: rooms.map((room) => ({ id: room.zone.id, ...room.enclosure })),
          pmremPublished: readRoomPmremStats()?.publishedRooms.length ?? 0,
          giPublished: gi.publishedRoomCount,
          activeRoomLamps,
          lightingRevision: daylightRooms.lightingRevision,
          uploadedLampCount: daylightRooms.uploadedLampCount,
          renderFrameId:
            (gl.info as unknown as { frame?: number })?.frame ?? gl.info?.render?.frame ?? 0,
          consumedLightingRevision: daylightRooms.lastConsumedLighting.lightingRevision,
          consumedUploadedLampCount: daylightRooms.lastConsumedLighting.uploadedLampCount,
          consumedRenderFrameId: daylightRooms.lastConsumedLighting.renderFrameId,
          exposure: gl.toneMappingExposure,
          locationSource: locationSource.current,
          ...readAOHistory(camera),
        }
      },
      shadowCacheStats: readShadowCacheStats,
      shadowLedger: readShadowLedger,
      renderBundleStats: () =>
        engine
          ? { skippedReason: null, ...engine.renderBundleStats, ...engine.renderBundleDiagnostics }
          : null,
      scene: () => getThree().scene,
      listNodes(type: string): string[] {
        return Object.values(useScene.getState().nodes)
          .filter((n) => n.type === type)
          .map((n) => n.id as string)
      },
      // Raw dirty-set census: total marks, marks whose node is gone (phantoms),
      // and live marks bucketed by node kind. The panel's DIRTY readout filters
      // to live nodes, so scripted runs need this to see leaks at all.
      dirtyResidue(): {
        total: number
        phantom: number
        phantomIds: string[]
        liveByType: Record<string, number>
      } {
        const { dirtyNodes, nodes } = useScene.getState()
        const phantomIds: string[] = []
        const liveByType: Record<string, number> = {}
        for (const id of dirtyNodes) {
          const node = nodes[id]
          if (!node) phantomIds.push(id as string)
          else liveByType[node.type] = (liveByType[node.type] ?? 0) + 1
        }
        return { total: dirtyNodes.size, phantom: phantomIds.length, phantomIds, liveByType }
      },
      // Draw-call composition census for the item/draw-reduction work
      // (charter backlog #3): how item draws decompose per item and per
      // asset, plus projected draw counts for the two candidate techniques —
      // per-item merge-by-material and per-asset instancing.
      drawComposition(): {
        items: number
        itemMeshes: number
        otherVisibleMeshes: number
        meshesByKind: Record<string, number>
        perItemMeshes: { avg: number; p50: number; max: number }
        assets: Array<{
          id: string
          name: string
          copies: number
          meshesPerCopy: number
          materialsPerCopy: number
        }>
        projected: { current: number; perItemMerge: number; instancedByAsset: number; both: number }
      } {
        const { nodes } = useScene.getState()
        type AssetAgg = {
          name: string
          copies: number
          meshesPerCopy: number
          materialsPerCopy: number
          uniqueMeshKeys: Set<string>
          uniqueMaterials: Set<string>
        }
        const assets = new Map<string, AssetAgg>()
        const meshesPerItem: number[] = []
        let itemMeshes = 0
        let perItemMerge = 0
        const { scene, camera } = getThree()
        const owners = new Map<Object3D, string>()
        for (const node of Object.values(nodes)) {
          const root = sceneRegistry.nodes.get(node.id)
          if (root) owners.set(root, node.id)
        }
        const byItem = new Map<string, Mesh[]>()
        const meshesByKind: Record<string, number> = { '(unregistered)': 0 }
        let visibleMeshes = 0
        traverseCompiled(
          scene,
          (child) => {
            const mesh = child as Mesh
            if (!mesh.isMesh || !mesh.layers.test(camera.layers)) return
            let owner: string | undefined
            for (let ancestor: Object3D | null = mesh; ancestor; ancestor = ancestor.parent) {
              if (!ancestor.visible) return
              owner ??= owners.get(ancestor)
            }
            visibleMeshes++
            const ids = mesh.userData.nodeIds as string[] | undefined
            if (!owner && ids?.length && ids.every((id) => id === ids[0])) owner = ids[0]
            const node = owner ? nodes[owner] : undefined
            const kind = node?.type ?? '(unregistered)'
            meshesByKind[kind] = (meshesByKind[kind] ?? 0) + 1
            if (node?.type !== 'item') return
            const item = byItem.get(node.id)
            if (item) item.push(mesh)
            else byItem.set(node.id, [mesh])
          },
          () => {},
        )
        for (const [id, draws] of byItem) {
          const node = nodes[id]!
          const meshes = draws.length
          const materials = new Set<string>()
          const meshKeys = new Set<string>()
          for (const child of draws) {
            const mats = Array.isArray(child.material) ? child.material : [child.material]
            for (const m of mats) materials.add(m.uuid)
            meshKeys.add(`${child.geometry.uuid}|${mats.map((m) => m.uuid).join(',')}`)
          }
          itemMeshes += meshes
          meshesPerItem.push(meshes)
          perItemMerge += materials.size
          const asset = (node as { asset?: { id?: string; name?: string } }).asset
          const assetId = asset?.id ?? 'unknown'
          const agg = assets.get(assetId) ?? {
            name: asset?.name ?? assetId,
            copies: 0,
            meshesPerCopy: meshes,
            materialsPerCopy: materials.size,
            uniqueMeshKeys: new Set<string>(),
            uniqueMaterials: new Set<string>(),
          }
          agg.copies++
          for (const k of meshKeys) agg.uniqueMeshKeys.add(k)
          for (const m of materials) agg.uniqueMaterials.add(m)
          assets.set(assetId, agg)
        }
        const otherVisibleMeshes = visibleMeshes - itemMeshes
        let instancedByAsset = 0
        let both = 0
        for (const agg of assets.values()) {
          instancedByAsset += agg.uniqueMeshKeys.size
          both += agg.uniqueMaterials.size
        }
        const sorted = [...meshesPerItem].sort((a, b) => a - b)
        return {
          items: meshesPerItem.length,
          itemMeshes,
          otherVisibleMeshes,
          meshesByKind,
          perItemMeshes: {
            avg: Number((itemMeshes / Math.max(1, meshesPerItem.length)).toFixed(1)),
            p50: sorted[Math.floor(sorted.length / 2)] ?? 0,
            max: sorted[sorted.length - 1] ?? 0,
          },
          assets: [...assets.entries()]
            .map(([id, a]) => ({
              id,
              name: a.name,
              copies: a.copies,
              meshesPerCopy: a.meshesPerCopy,
              materialsPerCopy: a.materialsPerCopy,
            }))
            .sort((a, b) => b.copies * b.meshesPerCopy - a.copies * a.meshesPerCopy)
            .slice(0, 15),
          projected: { current: itemMeshes, perItemMerge, instancedByAsset, both },
        }
      },
      projectNode(nodeId: string): { x: number; y: number; behindCamera: boolean } | null {
        const object = sceneRegistry.nodes.get(nodeId)
        if (!object) return null
        const { camera, size } = getThree()
        object.updateWorldMatrix(true, false)
        const v = new Vector3().setFromMatrixPosition(object.matrixWorld)
        v.project(camera)
        return {
          x: ((v.x + 1) / 2) * size.width,
          y: ((1 - v.y) / 2) * size.height,
          behindCamera: camera.reversedDepth ? v.z < 0 : v.z > 1,
        }
      },
      /** A node's registered world matrix (column-major), so probes need no scene-graph search. */
      nodeMatrixWorld(nodeId: string): number[] | null {
        const object = sceneRegistry.nodes.get(nodeId)
        if (!object) return null
        object.updateWorldMatrix(true, false)
        return object.matrixWorld.toArray()
      },
    }
    ;(window as any).__pascalPerf = probe
    return () => {
      stopSceneCommits()
      if ((window as any).__pascalPerf === probe) delete (window as any).__pascalPerf
    }
  }, [engine, getThree])
  useEffect(() => {
    if (!gl) return
    if (PERF_OVERLAY_ENABLED) {
      installGpuWorkCounters(
        gl as unknown as Parameters<typeof installGpuWorkCounters>[0],
        sceneRegistry,
      )
    }
    if (!gl.info) return
    const previousAutoReset = gl.info.autoReset
    gl.info.autoReset = false
    gl.info.reset()
    return () => {
      gl.info.autoReset = previousAutoReset
    }
  }, [gl])

  useFrame(({ gl, scene, camera, clock }) => {
    frameCount.current++
    // The engine's own collector already advances the census of the scene it renders.
    if (engine?.scene !== scene) advanceSceneCensus(scene)

    const now = clock.elapsedTime
    const dt = now - elapsed.current
    if (dt < SAMPLE_INTERVAL) return

    const fps = Math.round(frameCount.current / dt)

    const info = gl.info as any
    // drawCalls (NOT `calls`, which counts renderer.render() invocations for the
    // lifetime of the renderer and is never cleared by reset()) has been
    // accumulating since the last reset at the start of this window.
    const totalDrawCalls = info.render?.drawCalls ?? 0
    const totalTriangles = info.render?.triangles ?? 0
    const drawCalls = Math.round(totalDrawCalls / Math.max(1, frameCount.current))
    const triangles = totalTriangles / Math.max(1, frameCount.current)
    const memory = info.memory ?? {}
    info.reset()

    const sceneState = useScene.getState()
    const dirty = sceneState.dirtyNodes.size
    let dirtyDetail = ''
    if (dirty > 0) {
      const counts = new Map<string, number>()
      for (const id of sceneState.dirtyNodes) {
        const type = sceneState.nodes[id]?.type ?? 'missing'
        counts.set(type, (counts.get(type) ?? 0) + 1)
      }
      dirtyDetail = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([type, count]) => `${count} ${type}`)
        .join(', ')
    }

    const census = readSceneCensus(scene)
    const batch = readPerfBatchStats()

    const counters = drainPerfCounters()
    // Whole-frame main-thread work measured around the engine's frame
    // call — this is CPU time per frame, unlike FPS which is just cadence.
    const frameAvg = averageOf(counters.get('frame-cpu'))
    if (frameAvg !== null) {
      lastFrame.current = { ms: frameAvg, max: counters.get('frame-cpu')?.maxMs ?? 0 }
    }
    const gpuAvg = averageOf(counters.get('gpu-render'))
    if (gpuAvg !== null) {
      lastGpu.current = { ms: gpuAvg, max: counters.get('gpu-render')?.maxMs ?? 0, seen: true }
    }
    const queueAvg = averageOf(counters.get('gpu-queue'))
    if (queueAvg !== null) {
      lastQueue.current = { ms: queueAvg, max: counters.get('gpu-queue')?.maxMs ?? 0 }
    }
    const encodeAvg = averageOf(counters.get('render-encode'))
    if (encodeAvg !== null) {
      lastEncode.current = { ms: encodeAvg, max: counters.get('render-encode')?.maxMs ?? 0 }
    }
    const tracks: TrackLine[] = [...counters.entries()]
      .filter(([name, bucket]) => !RENDER_TRACKS.has(name) && bucket.count > 0)
      .map(([name, bucket]) => ({
        name,
        totalMs: bucket.totalMs,
        count: bucket.count,
        maxMs: bucket.maxMs,
      }))
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, MAX_TRACK_LINES)

    const bundles = engine?.renderBundleStats
    const drs = engine?.dynamicResolution
    const shadows = readShadowCacheStats()
    const previous = lastShadows.current ?? shadows
    lastShadows.current = shadows
    const probes = readRoomPmremStats()
    const pending = areDaylightProbesPending()
    publishPerfStats({
      optimization: {
        bundles: {
          draws: Math.max(
            0,
            (bundles?.bundledDraws ?? 0) -
              ((engine?.renderBundleDiagnostics as { bundledTransparentDraws?: number } | undefined)
                ?.bundledTransparentDraws ?? 0),
          ),
          total: engine?.renderBundleDiagnostics.totalOpaque ?? 0,
          reason: bundles ? bundles.skippedReason : 'unavailable',
        },
        drs: drs ? { scale: drs.effectiveScale, gpuBound: !!drs.gpuBound } : null,
        shadowRate: Math.max(0, shadows.invalidations - previous.invalidations) / dt,
        shadowFailures: Math.max(0, shadows.failures - previous.failures),
        probes: probes
          ? {
              published: probes.publishedRooms.length,
              pending,
              paused: areDaylightProbesPaused(),
            }
          : null,
        aoInvalidations: readAOHistory(camera).aoInvalidations,
        counts: counts.current,
      },
      fps,
      frameMs: lastFrame.current.ms,
      frameMaxMs: lastFrame.current.max,
      encodeMs: lastEncode.current.ms,
      encodeMaxMs: lastEncode.current.max,
      gpuMs: lastGpu.current.ms,
      gpuMaxMs: lastGpu.current.max,
      gpuTracked: lastGpu.current.seen,
      queueMs: lastQueue.current.ms,
      queueMaxMs: lastQueue.current.max,
      drawCalls,
      triangles,
      batch,
      dirty,
      dirtyDetail,
      geometries: memory.geometries ?? 0,
      textures: memory.textures ?? 0,
      gpuBytes: memory.total ?? 0,
      heapBytes: (performance as any).memory?.usedJSHeapSize ?? 0,
      meshes: census?.meshes ?? 0,
      lines: census?.lines ?? 0,
      sprites: census?.sprites ?? 0,
      lights: census?.lights ?? 0,
      tracks,
    })
    liveSink.current?.sample(readPerfStats())

    // perf-tracks emits a `performance.measure` per span for the DevTools
    // custom tracks. The recording already captured them; without this the
    // timeline buffer grows for the whole session.
    clearPerfMeasures()

    frameCount.current = 0
    elapsed.current = now
  })

  return <OptimizationDebugOverlay counts={counts} />
}
