'use client'

import {
  type AnyNode,
  type AnyNodeId,
  artifactUrl,
  createElementTransformResolver,
  findLevelAncestorId,
  getEffectiveNode,
  isElementNode,
  isNodeKindEnabled,
  nodeRegistry,
  onRegistryChange,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  verticalLevelIndexes,
} from '@pascal-app/core'
import {
  DocumentWorkerPool,
  type DocumentWorkerPort,
  documentWorkerCount,
  type GeometryWorkerOutput,
  type GeometryWorkerRequest,
} from '@pascal-app/core/document'
import { geometryBufferHash, type JsonValue } from '@pascal-app/core/geometry'
import type { EventHandlers, ThreeEvent } from '@react-three/fiber'
import { useLayoutEffect, useMemo } from 'react'
import { type Box3, Matrix4, Vector3 } from 'three'
import type { ViewerEngine } from '../../engine'
import type { CompilerPrimitive } from '../../engine/compiler/types'
import { createNodeEventHandlers } from '../../hooks/use-node-events'
import { compileAssetPrimitives, compiledAssetMatrix } from '../../lib/compiled-asset'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import {
  compiledLevelSlices,
  hostedSliceStorey,
  sliceCompiledPrimitives,
} from '../../lib/compiled-level-slices'
import { provideCompilerCensus } from '../../lib/compiler-census'
import {
  connectGeometryWorkers,
  connectPlainWorkerReader,
  WORKER_MAX_PENDING,
} from '../../lib/geometry-workers'
import { attachLegacyIntentFollowerPreview } from '../../lib/intent-follower-preview'
import { registerMaterialCacheCleanup } from '../../lib/materials'
import { pendingPerfWork } from '../../lib/perf-pending-work'
import { materialForGeometrySlot } from '../../lib/plain-geometry'
import { markPureRaycast } from '../../lib/pure-raycast'
import { sceneMaskIgnoring } from '../../lib/scene-visibility'
import {
  itemVisualBounds,
  lod0Locked,
  projectedLevel,
  registerVisualOwner,
  type VisualLevel,
  visualArtifact,
} from '../../lib/visual-lod'
import useViewer from '../../store/use-viewer'
import { levelVisibilityKey } from '../../systems/level/level-utils'
import { SectionGroup } from './section-group'

/** Predicted main-thread build time above which a compiled build goes to a worker. */
const MAIN_BUILD_MS = 1

export function canCompileNode(node: AnyNode, engine?: ViewerEngine): boolean {
  if (engine?.compiler.islandNodes.has(node.id)) return false
  const definition = nodeRegistry.get(node.type)
  if (!isNodeKindEnabled(node.type, useScene.document.installedPlugins())) return false
  if (definition?.compiledGeometry) return true
  if (!definition?.compiledAsset?.eligible(node)) return false
  if (
    getEffectiveNode(node) !== node ||
    useLiveTransforms.getState().get(node.id) ||
    useLiveNodeOverrides.getState().get(node.id)
  )
    return false
  const parent = node.parentId ? useScene.document.get(node.parentId as AnyNodeId) : undefined
  if (
    node.type === 'item' &&
    node.source?.manifest.lods &&
    useScene.document
      .byKind('level')
      .some(
        (level) => level.type === 'level' && level.instanceOf?.prototypeLevelId === node.parentId,
      )
  )
    return false
  if (parent && parent.type !== 'level') return false
  // Floor lifts are not yet compiler dependencies. Keep the existing floor owner in charge.
  if (useScene.document.byKind('slab').length) return false
  return true
}

export function ownsCompiledNode(node: AnyNode, engine?: ViewerEngine): boolean {
  return !!engine?.compiler.identity.nodes.has(node.id)
}

/**
 * Whether React leaves the node to the compiler: it owns it, or will (a compiled-geometry kind
 * that never fell back to an island). GeometrySystem never fills such a node's React group, so
 * mounting one before publication only cost a commit to mount it and another to unmount it,
 * 85–166 ms each while a 50k-element scene loaded. A failed build turns the node into an island,
 * which notifies ownership and mounts the React path.
 */
export function rendersCompiled(node: AnyNode, engine?: ViewerEngine): boolean {
  if (!engine || engine.compiler.emptyNodes.has(node.id)) return false
  if (ownsCompiledNode(node, engine)) return true
  if (engine.compiler.islandNodes.has(node.id)) return false
  return (
    !!nodeRegistry.get(node.type)?.compiledGeometry &&
    isNodeKindEnabled(node.type, useScene.document.installedPlugins())
  )
}

function nodeMatrix(node: AnyNode, live = false): Matrix4 {
  const document = useScene.document
  const reader = {
    get: (id: AnyNodeId) => {
      const stored = document.get(id)
      if (!stored || !live) return stored
      const effective = getEffectiveNode(stored)
      const pose = useLiveTransforms.getState().get(id)
      return pose && isElementNode(effective)
        ? {
            ...effective,
            position: pose.position,
            rotation: [effective.rotation[0], pose.rotation, effective.rotation[2]] as [
              number,
              number,
              number,
            ],
          }
        : effective
    },
    query: () => document.query({}),
    view: () => document.view(),
  }
  return new Matrix4().fromArray(
    createElementTransformResolver(reader).resolve({ nodeId: node.id as `element_${string}` }),
  )
}

/** The island supplies registry/material policy; the engine owns document compilation and GPU state. */
export function CompilerBridge({ engine }: { engine: ViewerEngine }) {
  useLayoutEffect(() => {
    markPureRaycast(engine.compiledRoot.raycast)
    const document = useScene.document
    const geometryWorkers =
      typeof Worker === 'undefined'
        ? undefined
        : connectGeometryWorkers(document, () => engine.requestFrame('geometry-worker'))
    engine.compiler.workers = geometryWorkers?.pool
    engine.compiler.onShadowsChanged = () => engine.invalidateShadows()
    const disconnectRegistry = engine.compiler.connectRegistry(sceneRegistry)
    const stopLegacyFollowerPreview = attachLegacyIntentFollowerPreview(
      document,
      sceneRegistry,
      engine.compiler,
    )
    let disposed = false
    let appearanceVersion = 0
    const builtFrames = new Map<string, Matrix4>()
    const assets = new Map<
      string,
      {
        node: AnyNode
        release: () => void
        artifact?: string | null
        version: number
        primitives: CompilerPrimitive[]
        world: Matrix4
        materials: unknown
      }
    >()
    const selections = new Map<
      AnyNodeId,
      {
        node: AnyNode
        bounds: Box3
        world: Matrix4
        storeyId: string
        level: VisualLevel
        hash: string | null
      }
    >()
    let captureLoadError: Error | undefined
    const display = new Matrix4()
    function select(entry: NonNullable<ReturnType<typeof selections.get>>) {
      const node = entry.node
      if (node.type !== 'item' || !node.source?.manifest.lods) return
      const storey = engine.compiler.storeys.get(entry.storeyId)
      const posed = storey ? display.multiplyMatrices(storey.matrix, entry.world) : entry.world
      entry.level = lod0Locked()
        ? 0
        : projectedLevel(
            entry.bounds,
            posed,
            engine.camera,
            engine.viewportSize.height,
            entry.level,
          )
      entry.hash = visualArtifact(node.source.manifest.lods, node.source.artifact, entry.level)
    }
    const clearAssets = () => {
      selections.clear()
      for (const asset of assets.values()) asset.release()
      assets.clear()
    }
    const workers = new Map<
      () => DocumentWorkerPort,
      DocumentWorkerPool<GeometryWorkerRequest, GeometryWorkerOutput>
    >()
    const workerFor = (create: () => DocumentWorkerPort) => {
      let pool = workers.get(create)
      if (!pool) {
        pool = new DocumentWorkerPool<GeometryWorkerRequest, GeometryWorkerOutput>(
          document,
          create,
          Math.max(
            1,
            Math.floor(
              documentWorkerCount(
                typeof navigator === 'undefined' ? 4 : navigator.hardwareConcurrency,
              ) / 2,
            ),
          ),
        )
        workers.set(create, pool)
      }
      return pool
    }
    /** Decaying main-thread build time per builder, in ms and rows built. */
    const mainBuildCost = new Map<() => DocumentWorkerPort, { ms: number; rows: number }>()
    const plainRequests = new Map<
      string,
      { revision: object; result?: GeometryWorkerOutput; failed?: boolean }
    >()
    const poolCensus = (pool: DocumentWorkerPool<unknown, unknown>) => ({
      available: pool.available,
      pending: pool.pending,
      ...pool.stats,
    })
    const stopCensus = provideCompilerCensus(() => ({
      ...engine.documentCompiler?.census(),
      pages: engine.compiler.pages.size,
      legacyPool: geometryWorkers ? poolCensus(geometryWorkers.pool as never) : null,
      builderPools: [...workers.values()].map((pool) => poolCensus(pool as never)),
    }))
    const stopPlainReader = connectPlainWorkerReader((nodeId, create) => {
      if (typeof Worker === 'undefined' || !document.get(nodeId)) return undefined
      const revision = document.revision()
      const pending = plainRequests.get(nodeId)
      if (pending?.revision === revision) {
        if (pending.failed) return undefined
        if (!pending.result) return 'pending'
        plainRequests.delete(nodeId)
        return pending.result.result
      }
      const pool = workerFor(create)
      if (!pool.ready) return undefined
      if (pool.pending >= WORKER_MAX_PENDING) return 'pending'
      const ticket: { revision: object; result?: GeometryWorkerOutput; failed?: boolean } = {
        revision,
      }
      plainRequests.set(nodeId, ticket)
      void pool.run({ nodeId }).then(
        (result) => {
          ticket.result = result
          engine.requestFrame('plain-worker')
        },
        () => {
          ticket.failed = true
          engine.requestFrame('plain-worker')
        },
      )
      return 'pending'
    })
    const pendingAssets = new Map<string, object>()
    const context = (node: AnyNode) => ({
      resolve: <N = AnyNode>(id: AnyNodeId) => document.get(id) as N | undefined,
      children: [...document.byParent(node.id)],
      siblings: [],
      parent: node.parentId ? (document.get(node.parentId as AnyNodeId) ?? null) : null,
      hosted: (id: AnyNodeId) => document.byHost(id),
      sceneNodes: document.view().nodes,
      materials: document.view().materials,
      extensions: { 'pascal:viewer': { ...useViewer.getState(), renderer: engine.renderer } },
    })
    const detach = engine.compileDocument(document, {
      wake: () => engine.requestFrame('compiler-work'),
      owns: (node) => canCompileNode(node, engine),
      reset: () => {
        clearAssets()
        builtFrames.clear()
        pendingAssets.clear()
        appearanceVersion++
      },
      build: (stored, rows) => {
        let node = getEffectiveNode(stored)
        if (rows && isElementNode(node) && node.placements)
          node = {
            ...node,
            placements: {
              ...node.placements,
              rows: rows.flatMap((index) =>
                isElementNode(node) && node.placements?.rows[index]
                  ? [node.placements.rows[index]!]
                  : [],
              ),
            },
          }
        const definition = nodeRegistry.get(node.type)!.compiledGeometry
        if (!definition) {
          const cached = assets.get(node.id)
          const dependencies: string[] = []
          let parent = node.parentId
          while (parent) {
            dependencies.push(parent)
            parent = document.get(parent as AnyNodeId)?.parentId ?? null
          }
          for (const ref of Object.values('slots' in node ? (node.slots ?? {}) : {}))
            if (ref.startsWith('scene:')) dependencies.push(`material:${ref.slice(6)}`)
          if (node.type === 'item' && node.source?.manifest.lods) {
            const world = compiledAssetMatrix(node, context(node))
            const entry = {
              node,
              bounds: itemVisualBounds(node),
              storeyId: findLevelAncestorId(node.id, document.view().nodes) ?? '',
              world,
              level: selections.get(node.id)?.level ?? 0,
              hash: null as string | null,
            }
            select(entry)
            selections.set(node.id, entry)
            if (
              cached?.node === node &&
              cached.artifact === entry.hash &&
              cached.version === appearanceVersion &&
              cached.materials === document.view().materials &&
              cached.world.equals(world)
            )
              return { primitives: cached.primitives, dependencies }
            const current = node
            const version = appearanceVersion
            const materials = document.view().materials
            const requestedHash = entry.hash,
              requestedLevel = entry.level
            const load = async () => {
              const loaded = entry.hash
                ? await nodeRegistry
                    .get(current.type)!
                    .compiledAsset!.load(
                      { ...current, asset: { ...current.asset, src: artifactUrl(entry.hash) } },
                      context(current),
                    )
                : null
              if (disposed || selections.get(current.id) !== entry) {
                loaded?.release()
                return { primitives: [], dependencies }
              }
              if (requestedHash && !loaded) {
                if (lod0Locked() && requestedLevel === 0)
                  captureLoadError = new Error('Cannot load LOD0 for ' + current.id)
                engine.compiler.setIslandNode(current.id)
                engine.documentCompiler?.invalidateNode(current.id)
                return { primitives: [], dependencies }
              }
              const primitives = loaded
                ? compileAssetPrimitives(
                    loaded.root,
                    current,
                    entry.storeyId,
                    world,
                    requestedLevel,
                  )
                : []
              cached?.release()
              assets.set(current.id, {
                node: current,
                artifact: requestedHash,
                world,
                materials,
                version,
                primitives,
                release: loaded?.release ?? (() => {}),
              })
              return { primitives, dependencies }
            }
            return load().catch((error) => {
              if (disposed || selections.get(current.id) !== entry)
                return { primitives: [], dependencies }
              if (lod0Locked() && requestedLevel === 0)
                captureLoadError = new Error('Cannot load LOD0 for ' + current.id, { cause: error })
              engine.compiler.setIslandNode(current.id)
              engine.documentCompiler?.invalidateNode(current.id)
              throw error
            })
          }
          if (
            cached?.node === node &&
            cached.version === appearanceVersion &&
            cached.materials === document.view().materials
          ) {
            const world = compiledAssetMatrix(node, context(node))
            if (!world.equals(cached.world)) {
              const delta = world.clone().multiply(cached.world.clone().invert())
              cached.primitives = cached.primitives.map((entry) => ({
                ...entry,
                matrix: entry.matrix.clone().premultiply(delta),
                frame: world,
              }))
              cached.world = world
            }
            return { primitives: cached.primitives, dependencies }
          }
          if (!pendingAssets.has(node.id)) {
            const version = appearanceVersion
            const epoch = document.revision().epoch
            const materials = document.view().materials
            const current = node
            const ticket = {}
            pendingAssets.set(node.id, ticket)
            const currentRequest = () =>
              !disposed &&
              pendingAssets.get(current.id) === ticket &&
              document.revision().epoch === epoch &&
              document.get(current.id) === stored &&
              document.view().materials === materials &&
              version === appearanceVersion
            const retry = () => {
              if (pendingAssets.get(current.id) !== ticket) return
              pendingAssets.delete(current.id)
              if (!disposed) {
                engine.documentCompiler?.invalidateNode(current.id)
                engine.requestFrame('compiler-asset')
              }
            }
            nodeRegistry
              .get(node.type)!
              .compiledAsset!.load(node, context(node))
              .then((loaded) => {
                if (!currentRequest()) {
                  loaded?.release()
                  retry()
                  return
                }
                if (!loaded) engine.compiler.setIslandNode(current.id)
                else {
                  const { root, release } = loaded
                  assets.get(current.id)?.release()
                  try {
                    assets.set(current.id, {
                      node: current,
                      release,
                      version,
                      world: compiledAssetMatrix(current, context(current)),
                      materials: document.view().materials,
                      primitives: compileAssetPrimitives(
                        root,
                        current,
                        findLevelAncestorId(current.id, document.view().nodes) ?? '',
                        compiledAssetMatrix(current, context(current)),
                      ),
                    })
                  } catch (error) {
                    release()
                    throw error
                  }
                }
                pendingAssets.delete(current.id)
                engine.documentCompiler?.invalidateNode(current.id)
                engine.requestFrame('compiler-asset')
              })
              .catch(() => {
                if (!currentRequest()) {
                  retry()
                  return
                }
                pendingAssets.delete(current.id)
                engine.compiler.setIslandNode(current.id)
                engine.documentCompiler?.invalidateNode(current.id)
                engine.requestFrame('compiler-asset')
              })
          }
          return { primitives: cached?.primitives ?? [], dependencies }
        }
        const deps = definition.dependencies(node, {
          resolve: <N = AnyNode>(id: AnyNodeId) => document.get(id) as N | undefined,
          children: [...document.byParent(node.id)],
          siblings: [],
          parent: node.parentId ? (document.get(node.parentId as AnyNodeId) ?? null) : null,
          hosted: (id) => document.byHost(id),
        })
        const world = nodeMatrix(stored, true)
        const slices = compiledLevelSlices(node, document.view().nodes, useViewer.getState())
        const nativeBands =
          definition.supportsBand &&
          slices.length > 0 &&
          Math.abs(world.elements[1]!) < 1e-9 &&
          Math.abs(world.elements[9]!) < 1e-9 &&
          world.elements[5]! > 0
        const build = (band?: readonly [number, number]) =>
          definition.build({
            node,
            deps,
            band,
            // i18n-ignore: Geometry detail is a builder enum, not UI text.
            detail: 'high',
            depsVersion: String(document.revision().sequence),
          })
        const finish = (
          result: ReturnType<typeof build>,
          nativeSlice?: (typeof slices)[number],
        ) => {
          let nodeVisible = node.visible !== false
          let visibleParent = node.parentId
          while (visibleParent) {
            const parent = document.get(visibleParent as AnyNodeId)
            if (!parent) break
            if (parent.type !== 'level' && getEffectiveNode(parent).visible === false)
              nodeVisible = false
            visibleParent = parent.parentId
          }
          const state = useViewer.getState()
          const slots = new Map(result.materialSlots.map((slot) => [slot.slotId, slot]))
          builtFrames.set(node.id, world.clone())
          const baseStoreyId = findLevelAncestorId(node.id, document.view().nodes) ?? ''
          const centre = new Vector3(
            (result.bounds[0] + result.bounds[3]) / 2,
            (result.bounds[1] + result.bounds[4]) / 2,
            (result.bounds[2] + result.bounds[5]) / 2,
          ).applyMatrix4(world)
          const storeyId =
            nativeSlice?.levelId ??
            hostedSliceStorey(node, document.view().nodes, state, centre.y) ??
            baseStoreyId
          const primitives: CompilerPrimitive[] = []
          for (const [partIndex, part] of result.parts.entries()) {
            const material = materialForGeometrySlot(slots.get(part.materialSlot)!, part.side, {
              ...state,
              materials: document.view().materials,
            })
            const hash = part.bufferHash ?? geometryBufferHash(part)
            for (
              let index = 0;
              index < (part.instanceMatrices ? part.instanceMatrices.length / 16 : 1);
              index++
            ) {
              const address = part.instanceKeys?.[index] ?? node.id
              const matrix = part.instanceMatrices
                ? new Matrix4().fromArray(part.instanceMatrices, index * 16)
                : new Matrix4()
              if (part.localMatrix) matrix.multiply(new Matrix4().fromArray(part.localMatrix))
              matrix.premultiply(world)
              primitives.push({
                key: `${address}${nativeSlice ? `#slice:${nativeSlice.levelId}` : ''}\0${part.geometryMetadata?.sourcePartId ?? part.partId}\0${part.materialSlot}\0${part.partId}\0${partIndex}`,
                address,
                nodeId: node.id,
                parentId: node.parentId,
                nodeType: node.type,
                nodeVisible,
                frame: world,
                storeyId,
                baseStoreyId: nativeSlice ? baseStoreyId : undefined,
                part: { ...part, visible: nodeVisible && part.visible !== false },
                geometryHash: hash,
                material,
                matrix,
              })
            }
          }
          const dependencies = new Set(
            Object.keys((deps as { nodes?: Record<string, JsonValue> }).nodes ?? {}),
          )
          for (const slot of result.materialSlots) {
            for (const ref of [slot.materialRef, slot.fallbackRef])
              if (ref?.startsWith('scene:')) dependencies.add(`material:${ref.slice(6)}`)
          }
          let ancestor = node.parentId
          while (ancestor) {
            dependencies.add(ancestor)
            ancestor = document.get(ancestor as AnyNodeId)?.parentId ?? null
          }
          if (isElementNode(node) && node.hostedBy) dependencies.add(node.hostedBy.hostId)
          const membership = verticalLevelIndexes(document.view().nodes).members.get(node.id)
          for (const id of membership?.crossed ?? []) dependencies.add(id)
          return {
            primitives: nativeSlice
              ? primitives
              : sliceCompiledPrimitives(primitives, result, slices),
            dependencies: [...dependencies],
          }
        }
        if (nativeBands) {
          const builds = slices.map((slice) =>
            finish(
              build([
                (slice.band[0] - world.elements[13]!) / world.elements[5]!,
                (slice.band[1] - world.elements[13]!) / world.elements[5]!,
              ]),
              slice,
            ),
          )
          return {
            primitives: builds.flatMap((built) => built.primitives),
            dependencies: [...new Set(builds.flatMap((built) => built.dependencies))],
          }
        }
        if (!definition.createWorker || typeof Worker === 'undefined') return finish(build())
        // The pool starts on first use; until it answers, a job would only wait for start-up.
        const pool = workerFor(definition.createWorker)
        // A worker round trip costs milliseconds of messaging and a frame of latency, so builds
        // predicted to take under a millisecond stay on the main thread (within the compiler's
        // task budget). Most element builds cost a fraction of that.
        const rowCount =
          rows?.length ?? (isElementNode(node) ? (node.placements?.rows.length ?? 1) : 1)
        const cost = mainBuildCost.get(definition.createWorker)
        const predicted = cost ? (cost.ms / cost.rows) * Math.max(1, rowCount) : undefined
        if (!pool.ready || (predicted === undefined ? rowCount <= 32 : predicted < MAIN_BUILD_MS)) {
          const started = performance.now()
          const result = build()
          const sample = { ms: performance.now() - started, rows: Math.max(1, rowCount) }
          // Keep a decaying total so the estimate follows the current scene.
          mainBuildCost.set(
            definition.createWorker,
            cost ? { ms: cost.ms * 0.9 + sample.ms, rows: cost.rows * 0.9 + sample.rows } : sample,
          )
          return finish(result)
        }
        return pool
          .run({
            nodeId: stored.id,
            rows,
            override: getEffectiveNode(stored) !== stored ? getEffectiveNode(stored) : undefined,
          })
          .then(
            (output) => finish(output.result),
            (error) => {
              if (error instanceof Error && error.name === 'StaleWorkerResultError') throw error
              return finish(build())
            },
          )
      },
      preview: (node) => {
        if (!isElementNode(node)) {
          const effective = getEffectiveNode(node)
          const pose = useLiveTransforms.getState().get(node.id)
          const live = pose
            ? ({
                ...effective,
                position: pose.position,
                rotation: [
                  'rotation' in effective && Array.isArray(effective.rotation)
                    ? effective.rotation[0]
                    : 0,
                  pose.rotation,
                  'rotation' in effective && Array.isArray(effective.rotation)
                    ? effective.rotation[2]
                    : 0,
                ],
              } as AnyNode)
            : effective
          return compiledAssetMatrix(live, context(live)).multiply(
            compiledAssetMatrix(node, context(node)).invert(),
          )
        }
        const effective = getEffectiveNode(node)
        if (
          effective !== node &&
          Object.keys(effective).some(
            (key) =>
              key !== 'position' &&
              key !== 'rotation' &&
              effective[key as keyof AnyNode] !== node[key as keyof AnyNode],
          )
        )
          return null
        return nodeMatrix(node, true).multiply(
          (builtFrames.get(node.id)?.clone() ?? nodeMatrix(node)).invert(),
        )
      },
      previewDelta: (node, [dx, dy, dz]) => {
        const parent = node.parentId ? document.get(node.parentId as AnyNodeId) : undefined
        if (parent?.type === 'level') {
          const building = parent.parentId ? document.get(parent.parentId as AnyNodeId) : undefined
          const rotY =
            building && 'rotation' in building && Array.isArray(building.rotation)
              ? (building.rotation[1] ?? 0)
              : 0
          if (Math.abs(rotY) > 1e-6) {
            const c = Math.cos(rotY)
            const s = Math.sin(rotY)
            return new Matrix4().makeTranslation(dx * c + dz * s, dy, -dx * s + dz * c)
          }
        }
        return new Matrix4().makeTranslation(dx, dy, dz)
      },
      changed: (ids) => {
        for (const id of ids) {
          const asset = assets.get(id)
          if (!asset) continue
          const node = document.get(id as AnyNodeId)
          if (!node || !canCompileNode(node, engine)) {
            asset.release()
            assets.delete(id)
          }
        }
        const scene = useScene.getState()
        for (const id of scene.dirtyNodes) {
          const node = document.get(id)
          if (
            node &&
            (ownsCompiledNode(node, engine) || engine.compiler.emptyNodes.has(id)) &&
            engine.documentCompiler?.pendingCount === 0 &&
            (!nodeRegistry.get(node.type)?.compiledAsset || assets.has(id))
          )
            scene.clearDirty(id)
        }
        // A publication that moved parts between pages without changing any shadow (a paint)
        // keeps the cached maps.
        if (engine.compiler.takeShadowChange()) engine.invalidateShadows()
        useViewer.getState().bumpGeometryRevision()
      },
    })
    const invalidate = () => {
      appearanceVersion++
      clearAssets()
      engine.documentCompiler?.invalidateAll()
      engine.requestFrame('compiler')
    }
    const invalidateCrossings = () => {
      const ids = new Set(
        [...verticalLevelIndexes(document.view().nodes).crossedLevels.values()].flatMap(
          (members) => [...members],
        ),
      )
      const visit = (id: string) => {
        engine.documentCompiler?.invalidateNode(id as AnyNodeId)
        for (const child of [
          ...document.byParent(id as AnyNodeId),
          ...document.byHost(id as AnyNodeId),
        ]) {
          if (ids.has(child.id)) continue
          ids.add(child.id)
          visit(child.id)
        }
      }
      for (const id of ids) if (isElementNode(document.get(id as AnyNodeId))) visit(id)
      engine.requestFrame('compiler-levels')
    }
    const registry = onRegistryChange(invalidate)
    const appearance = useViewer.subscribe((state, previous) => {
      if (
        state.levelMode !== previous.levelMode ||
        state.hideLevelsAboveSelection !== previous.hideLevelsAboveSelection ||
        state.selection.levelId !== previous.selection.levelId ||
        state.levelsRevealing !== previous.levelsRevealing
      ) {
        const nodes = document.view().nodes
        if (
          (state.levelMode === 'exploded') !== (previous.levelMode === 'exploded') ||
          levelVisibilityKey(nodes, state) !== levelVisibilityKey(nodes, previous)
        )
          invalidateCrossings()
      }
      if (
        state.shading !== previous.shading ||
        state.textures !== previous.textures ||
        state.colorPreset !== previous.colorPreset ||
        state.sceneTheme !== previous.sceneTheme
      )
        invalidate()
    })
    const materials = registerMaterialCacheCleanup(() => {
      invalidate()
    })
    // The legacy level system owns animated floor display. Carry its presentation delta
    // onto compiled storeys without changing semantic placement matrices or page membership.
    const syncFrames = () => {
      const changedStoreys = new Set<string>()
      for (const [id, group] of engine.compiler.storeys) {
        const source = sceneRegistry.nodes.get(id)
        if (!source) continue
        source.updateWorldMatrix(true, false)
        const level = document.get(id as AnyNodeId)
        if (!level) continue
        const synthetic = {
          id: '__compiler_frame__',
          type: 'element',
          parentId: id,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
        } as unknown as AnyNode
        const base = createElementTransformResolver({
          get: (nodeId) => (nodeId === synthetic.id ? synthetic : document.get(nodeId)),
          query: () => document.query({}),
          view: () => document.view(),
        }).resolve({ nodeId: synthetic.id as `element_${string}` })
        const matrix = source.matrixWorld.clone().multiply(new Matrix4().fromArray(base).invert())
        if (!matrix.equals(group.matrix)) {
          group.matrixAutoUpdate = false
          group.matrix.copy(matrix)
          group.matrixWorldNeedsUpdate = true
          changedStoreys.add(id)
        }
        let visible = true
        for (let parent: typeof source | null = source; parent; parent = parent.parent)
          if (!parent.visible) visible = false
        engine.compiler.setVisibility('storey', id, {
          visible,
          mask: sceneMaskIgnoring(source, ['isolated', 'xray']),
        })
      }
      engine.compiler.syncFrames(changedStoreys)
    }
    const pending = pendingPerfWork('compiler')
    const updateTiers = () => {
      for (const [id, entry] of selections) {
        const previous = entry.hash
        select(entry)
        if (previous !== entry.hash) engine.documentCompiler?.invalidateNode(id)
      }
    }
    const unregisterLod = registerVisualOwner(
      async () => {
        captureLoadError = undefined
        updateTiers()
        await engine.documentCompiler?.settle()
        if (captureLoadError) throw captureLoadError
      },
      () => engine.requestFrame('compiler-asset'),
    )
    const sync = engine.onFrame('compile', () => {
      syncFrames()
      updateTiers()
      pending.set((engine.documentCompiler?.pendingCount ?? 0) > 0)
    })
    const stopSync = registerCompiledFrameSync({
      pending: () => engine.documentCompiler?.pendingCount ?? 0,
      settle: async () => {
        await engine.documentCompiler?.settle()
      },
      sync: () => {
        void engine.documentCompiler?.flush(Infinity, true)
        syncFrames()
      },
    })
    let hasFloorLifts = document.byKind('slab').length > 0
    const eligibility = document.subscribe((commit) => {
      for (const id of commit.changedIds)
        if (!document.get(id)) {
          assets.get(id)?.release()
          assets.delete(id)
          selections.delete(id)
          pendingAssets.delete(id)
          builtFrames.delete(id)
        }
      if (
        commit.patch.nodeCreates.length ||
        commit.patch.nodeDeletes.length ||
        commit.kind === 'load'
      ) {
        const next = document.byKind('slab').length > 0
        if (next !== hasFloorLifts) engine.documentCompiler?.invalidateAll()
        hasFloorLifts = next
      }
    })
    return () => {
      unregisterLod()
      disposed = true
      stopCensus()
      stopPlainReader()
      plainRequests.clear()
      geometryWorkers?.dispose()
      engine.compiler.workers = undefined
      engine.compiler.onShadowsChanged = undefined
      for (const pool of workers.values()) pool.dispose()
      clearAssets()
      builtFrames.clear()
      sync()
      pending.set(false)
      stopSync()
      eligibility()
      registry()
      appearance()
      materials()
      detach()
      stopLegacyFollowerPreview()
      disconnectRegistry()
    }
  }, [engine])

  const handlers = useMemo(() => {
    const handlers: EventHandlers = {}
    for (const name of [
      'onPointerDown',
      'onPointerUp',
      'onClick',
      'onPointerEnter',
      'onPointerLeave',
      'onPointerMove',
      'onDoubleClick',
      'onContextMenu',
    ] as const) {
      handlers[name] = (event) => {
        let node = useScene.document.get(event.object.userData.nodeId)
        while (node) {
          createNodeEventHandlers(node, node.type)[name](event as ThreeEvent<PointerEvent>)
          if (event.stopped && name !== 'onPointerLeave') break
          node = node.parentId ? useScene.document.get(node.parentId as AnyNodeId) : undefined
        }
      }
    }
    return handlers
  }, [])
  return (
    <SectionGroup name="compiled-model">
      <primitive object={engine.compiledRoot} {...handlers} />
    </SectionGroup>
  )
}
