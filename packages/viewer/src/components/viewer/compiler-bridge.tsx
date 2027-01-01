'use client'

import {
  type AnyNode,
  type AnyNodeId,
  editRecord,
  findLevelAncestorId,
  getDrawnNode,
  getEffectiveCutterNode,
  getLevelElevations,
  getWallThickness,
  isElementNode,
  isGeneralElement,
  isNativeDoor,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  nodeRegistry,
  onRegistryChange,
  onSceneDirty,
  posedNode,
  queryNodes,
  sceneRegistry,
  shownHosted,
  shownNode,
  subscribeLibraryMaterials,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
  verticalLevelIndexes,
} from '@pascal-app/core'
import {
  type DocumentCommit,
  DocumentWorkerPool,
  type DocumentWorkerPort,
  documentWorkerCount,
  type GeometryWorkerOutput,
  type GeometryWorkerRequest,
} from '@pascal-app/core/document'
import { geometryBufferHash, type JsonValue } from '@pascal-app/core/geometry'
import { getNodePluginId } from '@pascal-app/core/registry'
import type { EventHandlers, ThreeEvent } from '@react-three/fiber'
import { useLayoutEffect, useMemo } from 'react'
import {
  BoxGeometry,
  type Material,
  Matrix4,
  MeshStandardMaterial,
  type Object3D,
  Vector3,
} from 'three'
import type { ViewerEngine } from '../../engine'
import { keepInputs } from '../../engine/compiler/document-compiler'
import type { CompilerPrimitive } from '../../engine/compiler/types'
import { createLease } from '../../engine/residency'
import { resetViewMotion } from '../../engine/view-motion'
import { createNodeEventHandlers } from '../../hooks/use-node-events'
import { AssetTemplates, assetTemplateKey, compiledAssetMatrix } from '../../lib/compiled-asset'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import {
  compiledLevelSlices,
  hostedSliceStorey,
  isRoofOverWalls,
  sliceCompiledPrimitives,
} from '../../lib/compiled-level-slices'
import { provideCompilerCensus } from '../../lib/compiler-census'
import { GeometryTemplates } from '../../lib/geometry-templates'
import {
  connectGeometryWorkers,
  connectPlainWorkerReader,
  WORKER_MAX_PENDING,
} from '../../lib/geometry-workers'
import { groupedGeometryToPlain } from '../../lib/grouped-plain-geometry'
import { attachLegacyIntentFollowerPreview } from '../../lib/intent-follower-preview'
import { registerMaterialCacheCleanup } from '../../lib/materials'
import { pendingPerfWork } from '../../lib/perf-pending-work'
import { materialForGeometrySlot } from '../../lib/plain-geometry'
import { markPureRaycast } from '../../lib/pure-raycast'
import { isRevealWaiting } from '../../lib/reveal-pending'
import { storeyFrame } from '../../lib/scene-matrices'
import { withCompilerShadowSource } from '../../lib/shadow-cache'
import { storeyUrgency, withStorey } from '../../lib/storey-urgency'
import useViewer from '../../store/use-viewer'
import { openGroups, settleOpening } from '../../systems/door/opening-motion'
import { animationsByFrame, attachScriptMotion } from '../../systems/door/script-motion'
import { notifyNodeGeometryRebuilt } from '../../systems/geometry/geometry-rebuild-notifications'
import { levelVisibilityKey } from '../../systems/level/level-utils'
import { wallCompilerHooks } from '../../systems/wall/compiler-hooks'
import {
  aperturePart,
  openingHitMaterial,
  openingPickVolume,
} from '../../systems/wall/opening-pick-volume'
import { prepareScripts, scriptPlaces } from '../../systems/wall/script-inputs'
import type { WallFinishGeometryData } from '../../systems/wall/wall-finish-data'
import type { ResolvedWallCuts } from '../../systems/wall/wall-geometry'
import {
  markWallsForZoneFinishChanges,
  registerPendingNodeReader,
  WallNeighbours,
  wallAssetCutters,
  wallGeometryChildren,
} from '../../systems/wall/wall-inputs'
import {
  resolveWallPalette,
  WallPresentation,
  wallHiddenFromFacing,
} from '../../systems/wall/wall-presentation'
import { notifyWallRebuilt } from '../../systems/wall/wall-rebuild-notifications'
import { RoomShapes } from './room-shapes'
import { SectionGroup } from './section-group'
import { noteStoreysMoved } from './shadow-bounds-fit'
import { createSceneGuard, viewerRenderResources } from './viewer-render-resources'
import { VisualTiers } from './visual-tiers'

/** Predicted main-thread build time above which a compiled build goes to a worker. */
const MAIN_BUILD_MS = 1
/** The same for a step of a drag, which has more to build meanwhile. */
const HAND_BUILD_MS = 8
/** Vertices of scripts a part nobody has built yet may bring to be built with the hand. */
const HAND_VERTICES = 60_000

/** Nobody waits for the build any more: a newer one follows it, or its compiler is gone. */
const isSuperseded = (error: unknown) =>
  error instanceof Error && ['StaleWorkerResultError', 'AbortError'].includes(error.name)

import {
  canCompileNode,
  drawnBeforeCompile,
  drawnNode,
  ownsCompiledNode,
} from '../../lib/compiler-ownership'
import { DocumentSupport } from '../../lib/document-support'
import { documentMatrix, liveFrameNodes, shownIds } from '../../lib/element-group-transform'

export { canCompileNode, ownsCompiledNode, rendersCompiled } from '../../lib/compiler-ownership'
export { viewerRenderResources } from './viewer-render-resources'

/** The island supplies registry/material policy; the engine owns document compilation and GPU state. */
export function CompilerBridge({
  engine,
  support: provided,
}: {
  engine: ViewerEngine
  support?: DocumentSupport
}) {
  useLayoutEffect(() => {
    const sceneGuard = createSceneGuard(engine)
    const disconnectResources = engine.connectRenderResources?.({
      ...viewerRenderResources,
      readSceneGuard: sceneGuard.read,
    })
    // Detached pick meshes have no scene ancestors for Fiber to bubble through.
    // Route their pointer events through the one island handler, retaining the hit mesh.
    const root = engine.compiledRoot
    const raycast = root.raycast
    root.raycast = (ray, hits) => {
      const start = hits.length
      raycast.call(root, ray, hits)
      for (let i = start; i < hits.length; i++) {
        const object = hits[i]!.object
        if (!Object.hasOwn(object, '__r3f'))
          Object.defineProperty(object, '__r3f', {
            configurable: true,
            get: () => Reflect.get(root, '__r3f'),
          })
      }
      return false
    }
    markPureRaycast(root.raycast)
    const document = useScene.document
    const standing = (id: string | null) => (id ? document.transient.standing(id) : undefined)
    const geometryWorkers =
      typeof Worker === 'undefined' ? undefined : connectGeometryWorkers(document)
    const geometryPool = geometryWorkers?.pool
    /** Finishes what a worker answered on this thread, a frame's share at a time. */
    const admit = async <T,>(run: () => T): Promise<T> =>
      engine.documentCompiler ? engine.documentCompiler.admitResult(run) : run()
    engine.compiler.workers = geometryPool && {
      get available() {
        return geometryPool.available
      },
      get ready() {
        return geometryPool.ready
      },
      async run(input, options) {
        const result = await geometryPool.run(input, options)
        // Merges unblock a page. Walk polls the others under its own frame cursor.
        return input.kind === 'merge' ? admit(() => result) : result
      },
    }
    const invalidateDepth = () => engine.invalidateShadows(storeyUrgency())
    // A publication tells its shadows through `takeShadowChange`. This is previews, material
    // overrides and visibility, even while an upload goes on.
    engine.compiler.onShadowsChanged = () =>
      withCompilerShadowSource('presentation', invalidateDepth)
    engine.compiler.heldTiers.suspended = viewerRenderResources.captureActive
    const disconnectRegistry = engine.compiler.connectRegistry(sceneRegistry)
    const stopLegacyFollowerPreview = attachLegacyIntentFollowerPreview(
      document,
      sceneRegistry,
      engine.compiler,
    )
    const support = provided ?? new DocumentSupport()
    const jointChanges = new Set<string>()
    const assets = new AssetTemplates(support)
    const openings = new GeometryTemplates()
    // Independent of opening reuse. A sweep through new cuts cannot evict the moving leaf.
    const cuts = new GeometryTemplates(8, 1024 * 1024)
    const plates = new GeometryTemplates(4, 512 * 1024)
    // A floor plate reads the whole scene. During a sequence of edits to a single
    // door, only that door can differ. Never keep a snapshot of the whole scene.
    let plateEdit: { revision: DocumentCommit['revision']; door: AnyNode } | undefined
    const tiers = new VisualTiers(engine, {
      world: (node) => compiledAssetMatrix(node, false, support),
      storeyOf: (id) => storeyOf(id),
      madeLevel: (id) => assets.madeLevel(id),
    })
    const cutterModels = new Map<string, object>()
    const mountedItem = (id: string, model?: object) => {
      const item = standing(id)
      if (item?.type !== 'item' || !item.parentId) {
        cutterModels.delete(id)
        return
      }
      const wall = standing(item.parentId)
      if (!isNativeWall(wall) || cutterModels.get(id) === model) return
      if (model) cutterModels.set(id, model)
      else cutterModels.delete(id)
      engine.documentCompiler?.invalidateNode(wall.id)
      engine.requestFrame('wall-cutter')
    }
    const stopMountedItems = sceneRegistry.onMountChange(mountedItem)
    const animations = new Map<string, () => void>()
    const clearAnimations = () => {
      for (const stop of animations.values()) stop()
      animations.clear()
    }
    const neighbours = new WallNeighbours()
    let previewWalls = new Set<string>()
    const rooms = new RoomShapes()
    const walls = new WallPresentation(engine.compiler)
    const stopWalls = walls.connect(() => engine.requestFrame('wall-materials'))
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
    type CompiledDefinition = NonNullable<
      NonNullable<ReturnType<typeof nodeRegistry.forNode>>['compiledGeometry']
    >
    /** What each builder took lately, here or in a worker: ms and rows built, both decaying. */
    const buildCost = new Map<CompiledDefinition, { ms: number; rows: number }>()
    const spent = (definition: CompiledDefinition, rows: number, ms: number) => {
      const cost = buildCost.get(definition) ?? { ms: 0, rows: 0 }
      buildCost.set(definition, { ms: cost.ms * 0.9 + ms, rows: cost.rows * 0.9 + rows })
    }
    const expectedMs = (definition: CompiledDefinition, rows: number) => {
      const cost = buildCost.get(definition)
      return cost && (cost.ms / cost.rows) * rows
    }
    /** What each part takes to build while it is dragged, on average, with scripts of that size. */
    const handMs = new Map<string, { ms: number; size: number }>()
    const rowsOf = (node: AnyNode, rows?: readonly number[]) =>
      Math.max(1, rows?.length ?? (isElementNode(node) ? (node.placements?.rows.length ?? 1) : 1))
    const plainRequests = new Map<
      string,
      { revision: object; result?: GeometryWorkerOutput; failed?: boolean }
    >()
    const pageClaims = new Set<() => void>()
    const unregisterResidency = engine.residency?.register({
      prepareMode(_mode, _pose, epoch) {
        const lease = createLease(epoch.generation)
        engine.workBudget.enqueue(epoch, 0, 0, 0, lease.signal, () => {
          // The currently drawn pages remain pinned by the compiler across camera changes.
          tiers.refresh()
          lease.resolve()
        })
        return lease
      },
      claimResidency(view, handles) {
        const ids = handles.filter((id): id is number => typeof id === 'number')
        if (!ids.length) return undefined
        const lease = createLease(view.epoch.generation, () => pageClaims.delete(check))
        const check = () => {
          if (ids.every((id) => engine.compiler.pages.has(id))) {
            pageClaims.delete(check)
            lease.resolve()
          } else if (!engine.documentCompiler?.pendingCount && !assets.pendingCount)
            lease.fail(new Error('Requested compiler page is missing'))
        }
        pageClaims.add(check)
        check()
        if (!lease.isReady) engine.requestFrame('compiler-residency')
        return lease
      },
    })
    const poolCensus = (pool: DocumentWorkerPool<unknown, unknown>) => ({
      available: pool.available,
      pending: pool.pending,
      ...pool.stats,
    })
    const stopCensus = provideCompilerCensus(() => ({
      ...engine.documentCompiler?.census(),
      pages: engine.compiler.pages.size,
      openings: openings.census(),
      cuts: cuts.census(),
      plates: plates.census(),
      residency: {
        ...engine.residency?.stats,
        ...tiers.stats,
        pendingAssets: assets.pendingCount,
      },
      assetStarts: assets.starts,
      assetFailures: assets.failures,
      fallbackObjects: sceneRegistry.mounted.size,
      ...engine.compiler.stats,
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
    // For each level a compiled wall rises into, whether it was the roof: what that level or
    // another one holds can change the answer without touching the wall.
    const roofLevels = new Map<string, boolean>()
    /** The node each build was made from: with a preview's fields, if there were any. */
    const builtFrom = new Map<string, AnyNode>()
    const wallRevisions = new WeakMap<object, object>()
    const jointRevision = (nodes: ReturnType<typeof liveFrameNodes>) => {
      const stored = document.retainedView().nodes
      if (nodes === stored) return stored
      const known = wallRevisions.get(nodes)
      if (known) return known
      const revision = shownIds().some((id) => {
        const kind = nodes[id as AnyNodeId]?.type
        return kind === 'wall' || kind === 'level' || kind === 'zone'
      })
        ? nodes
        : stored
      wallRevisions.set(nodes, revision)
      return revision
    }
    /** The host a node opens where it hangs. */
    const cutHostOf = (node: AnyNode | undefined) =>
      isElementNode(node) && node.hostedBy?.cutMode === 'through' ? node.hostedBy.hostId : undefined
    const posed = (id: string | null) => {
      const stored = standing(id)
      return stored && getEffectiveCutterNode(stored)
    }
    const context = (node: AnyNode) => ({
      resolve: <N = AnyNode>(id: AnyNodeId) => posed(id) as N | undefined,
      children: queryNodes(liveFrameNodes(), { parentId: node.id }).map(getEffectiveCutterNode),
      siblings: [],
      parent: posed(node.parentId) ?? null,
      hosted: shownHosted,
      sceneNodes: liveFrameNodes(),
      materials: document.view().materials,
      extensions: {
        'pascal:viewer': { ...useViewer.getState(), renderer: engine.renderer },
        'pascal:held': shownIds().length > 0,
      },
    })
    let reportingCut: string | undefined
    const fallbackMaterial = new MeshStandardMaterial({ color: 0xb9b7b1 })
    /** All a build is made from. Reads only: the compiler asks again to see what has changed. */
    const resolveInputs = (
      stored: AnyNode,
      definition: CompiledDefinition,
      rows?: readonly number[],
    ) => {
      let { node } = drawnNode(stored)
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
      const ctx = context(node)
      if (isNativeWall(node)) {
        // Opening overrides affect cuts but not the level-wide joint solution.
        Object.assign(ctx.extensions, { 'pascal:wallRevision': jointRevision(ctx.sceneNodes) })
        const children = wallGeometryChildren(node, ctx.sceneNodes)
        if (children.length !== node.children.length)
          node = { ...node, children: children.map((child) => child.id) as typeof node.children }
        const changes = children.filter((child) => child !== ctx.sceneNodes[child.id])
        if (changes.length) {
          ctx.sceneNodes = editRecord(ctx.sceneNodes)
          for (const child of changes) ctx.sceneNodes[child.id] = child
        }
      }
      const deps = definition.dependencies(node, ctx)
      const authored = new Map<string, Material>()
      const workerInputs = (deps as { workerInputs?: JsonValue }).workerInputs
      if (isNativeWall(node) && workerInputs) {
        const input = workerInputs as unknown as {
          children: AnyNode[]
          cuts: ResolvedWallCuts
          deferTJunctions: boolean
          opaqueGlass: boolean
          live?: boolean
          deferShadow?: boolean
        }
        input.deferTJunctions = true
        let deferredShadow = false
        if (node.wallType === 'curtain') {
          input.children = input.children.map((child) => {
            if (!isNativeDoor(child) && !isNativeWindow(child)) return child
            const patch = useDrawnOverrides.getState().get(child.id)
            const pose = useDrawnTransforms.getState().get(child.id)
            if (!patch && !pose) return child
            input.live = true
            if (
              (patch?.metadata as { deferParentRebuild?: boolean } | undefined)?.deferParentRebuild
            )
              deferredShadow = true
            return pose || (patch && ('width' in patch || 'height' in patch || 'position' in patch))
              ? { ...child, openingShape: 'rectangle' }
              : child
          })
          input.deferShadow = deferredShadow && engine.compiler.identity.nodes.has(node.id)
          const glass = resolveWallPalette(node).visible[1]
          input.opaqueGlass = !!glass && (!glass.transparent || glass.opacity >= 1)
        }
        for (const child of input.children)
          if (child.type === 'item') {
            const cutters = wallAssetCutters(node, child)
            if (cutters.length) input.cuts.cutters[child.id] = cutters
          }
      }
      const world = documentMatrix(stored.id, true, false, false, support)
      const opening = isNativeDoor(node) || isNativeWindow(node) ? node : undefined
      const cellAnchor =
        opening?.parentId && ctx.parent?.type !== 'level'
          ? documentMatrix(opening.parentId as AnyNodeId, true, false, false, support)
          : undefined
      const storedNodes = document.retainedView().nodes
      const slices = compiledLevelSlices(node, storedNodes, useViewer.getState())
      const crossed = verticalLevelIndexes(storedNodes).members.get(node.id)?.crossed ?? []
      if (isNativeWall(node))
        for (const id of crossed)
          if (!roofLevels.has(id)) roofLevels.set(id, isRoofOverWalls(storedNodes, id))
      const nativeBands =
        definition.supportsBand &&
        slices.length > 0 &&
        Math.abs(world.elements[1]!) < 1e-9 &&
        Math.abs(world.elements[9]!) < 1e-9 &&
        world.elements[5]! > 0
      return {
        node,
        ctx,
        deps,
        workerInputs,
        places: scriptPlaces(
          node,
          ctx.sceneNodes,
          (workerInputs as { children?: AnyNode[] })?.children,
        ),
        authored,
        world,
        opening,
        cellAnchor,
        slices,
        nativeBands,
        crossed,
      }
    }
    type Resolved = ReturnType<typeof resolveInputs>
    /** Nothing for a builder that did not declare that this is all it reads. */
    const inputsOf = (
      definition: Parameters<typeof resolveInputs>[1],
      { node, deps, places, world, cellAnchor, slices, crossed }: Resolved,
    ) => {
      if (!definition.pure) return
      const hostId = (isElementNode(node) && node.hostedBy?.hostId) || node.parentId
      const host = shownNode(hostId)
      return {
        node,
        deps,
        places,
        world: world.elements,
        cell: cellAnchor?.elements,
        slices,
        crossed,
        above: ancestry(node),
        // What stands on a host drawn storey by storey belongs to one of its slices.
        hostSlices:
          host && compiledLevelSlices(host, document.retainedView().nodes, useViewer.getState()),
      }
    }
    /** The build that follows starts from what was just resolved to tell whether it is needed. */
    const resolvedFor = new WeakMap<object, Resolved>()
    /** What a node hangs under, and whether each of them is shown. */
    const ancestry = (node: AnyNode) => {
      const above: [string, boolean][] = []
      let parent = shownNode(node.parentId)
      while (parent) {
        above.push([parent.id, getDrawnNode(parent).visible !== false])
        parent = shownNode(parent.parentId)
      }
      return above
    }
    const storeyOf = (id: string) => findLevelAncestorId(id, liveFrameNodes()) ?? ''
    const assetInputs = (stored: AnyNode, asset: Parameters<typeof assets.inputs>[1]) => {
      const node = shownNode(stored.id) ?? stored
      return {
        ...assets.inputs(node, asset, context(node), storeyOf(node.id), tiers.selected(node)),
        above: ancestry(node),
      }
    }
    const detach = engine.compileDocument(document, {
      wake: () => engine.requestFrame('compiler-work'),
      owns: (node) => canCompileNode(node, engine),
      pluginOf: getNodePluginId,
      drawnBefore: drawnBeforeCompile,
      order: tiers.order,
      isVisualTierOnly: tiers.isTierOnly,
      hydrating: () => useScene.getState().hydrationToken !== null,
      reset: () => {
        walls.reset()
        clearAnimations()
        neighbours.clear()
        rooms.clear()
        jointChanges.clear()
        roofLevels.clear()
        cutterModels.clear()
        assets.clear()
        openings.clear()
        cuts.clear()
        plates.clear()
        plateEdit = undefined
        tiers.reset()
        support.reset()
        builtFrom.clear()
      },
      cost: (stored) => {
        const { node, definition } = drawnNode(stored)
        const geometry = definition?.compiledGeometry
        return handMs.get(stored.id)?.ms ?? (geometry && expectedMs(geometry, rowsOf(node)))
      },
      build: (stored, rows, told, atOnce) => {
        const { compiledGeometry: definition, compiledAsset } = drawnNode(stored).definition!
        support.track(stored)
        builtFrom.set(stored.id, drawnNode(stored).node)
        if (!definition) {
          const dependencies: string[] = []
          let parent = shownNode(stored.id)?.parentId ?? null
          while (parent) {
            dependencies.push(parent)
            parent = shownNode(parent)?.parentId ?? null
          }
          for (const ref of Object.values('slots' in stored ? (stored.slots ?? {}) : {}))
            if (ref.startsWith('scene:')) dependencies.push(`material:${ref.slice(6)}`)
          const node = shownNode(stored.id) ?? stored
          const tier = tiers.select(node)
          return assets.build(
            node,
            compiledAsset!,
            context(node),
            assetInputs(stored, compiledAsset!),
            dependencies,
            tier,
          )
        }
        const resolved = resolvedFor.get(told as object) ?? resolveInputs(stored, definition, rows)
        // Kept now: a script adds its surfaces to the inputs later on.
        let inputs = keepInputs(told ?? inputsOf(definition, resolved))
        const {
          node,
          ctx,
          deps,
          workerInputs,
          places,
          authored,
          world,
          opening,
          cellAnchor,
          slices,
          nativeBands,
          crossed,
        } = resolved
        const rowCount = rowsOf(node)
        const scriptSize = () =>
          ((workerInputs ?? {}) as { scripts?: { positions: number[] }[] }).scripts?.reduce(
            (sum, { positions }) => sum + positions.length / 3,
            0,
          ) ?? 0
        // Another finish is another part: what the last one took says nothing.
        const handTime = (size: number) => {
          const known = handMs.get(stored.id)
          return known?.size === size ? known.ms : undefined
        }
        const took = (ms: number) => {
          // A load is slow and only a guess. In a drag the first time counts for half.
          const size = scriptSize()
          const known = handTime(size)
          if (atOnce) handMs.set(stored.id, { ms: ((known ?? 0) + ms) / 2, size })
          else if (known === undefined) handMs.set(stored.id, { ms: ms / 4, size })
          spent(definition, rowCount, ms)
        }
        const build = (band?: readonly [number, number]) => {
          const started = performance.now()
          const result = definition.build({
            node,
            deps,
            band,
            // i18n-ignore: Geometry detail is a builder enum, not UI text.
            detail: 'high',
            depsVersion: String(document.revision().sequence),
          })
          took(performance.now() - started)
          return result
        }
        // The worker builds the same node with the same builder: it is sent what is drawn now.
        const drawn = drawnNode(stored).node
        const away = {
          nodeId: stored.id,
          override: drawn !== document.get(stored.id) ? drawn : undefined,
          // And what is shown around it, a room it is finished by or a host that is not there yet.
          shown: shownIds().flatMap((id) => {
            const one = standing(id)
            return one ? posedNode(one) : []
          }),
        }
        const options = {
          acrossAppends: true,
          spent: took,
        }
        const openingTemplate =
          opening && !opening.source && definition.pure && !nativeBands
            ? wallCompilerHooks(opening.type)?.openingTemplate?.(node)
            : undefined
        const finish = (
          result: ReturnType<typeof build>,
          nativeSlice?: (typeof slices)[number],
        ) => {
          let nodeVisible = node.visible !== false
          let visibleParent = node.parentId
          while (visibleParent) {
            const parent = shownNode(visibleParent)
            if (!parent) break
            if (parent.type !== 'level' && getDrawnNode(parent).visible === false)
              nodeVisible = false
            visibleParent = parent.parentId
          }
          const state = useViewer.getState()
          const slots =
            openingTemplate?.slots ??
            new Map(result.materialSlots.map((slot) => [slot.slotId, slot]))
          const baseStoreyId = findLevelAncestorId(node.id, liveFrameNodes()) ?? ''
          const centre = new Vector3(
            (result.bounds[0] + result.bounds[3]) / 2,
            (result.bounds[1] + result.bounds[4]) / 2,
            (result.bounds[2] + result.bounds[5]) / 2,
          ).applyMatrix4(world)
          const storeyId =
            nativeSlice?.levelId ??
            hostedSliceStorey(
              node,
              liveFrameNodes(),
              state,
              isNativeDoor(node) || isNativeWindow(node) ? world.elements[13]! : centre.y,
            ) ??
            baseStoreyId
          const palette = isNativeWall(node)
            ? resolveWallPalette(
                node,
                result.parts[0]?.metadata?.wallFinish as WallFinishGeometryData | undefined,
              )
            : undefined
          // Walls that can switch to the cutaway film as the camera turns keep
          // their alternate batch. Other opaque faces can share a static draw.
          const cutaway =
            isNativeWall(node) &&
            (wallHiddenFromFacing(node, 'cutaway', true) ||
              wallHiddenFromFacing(node, 'cutaway', false))
          const primitives: CompilerPrimitive[] = []
          const swung = opening ? openGroups(result.groups) : undefined
          const volume = opening
            ? openingPickVolume(
                opening,
                (workerInputs as { wallThickness?: number })?.wallThickness,
                (deps as { onWall?: boolean }).onWall,
              )
            : undefined
          const parts = volume && !result.parts.length ? [aperturePart(volume.box)] : result.parts
          for (const [partIndex, part] of parts.entries()) {
            const slot = slots.get(part.materialSlot)!
            const paletteIndex = part.metadata?.paletteIndex as number | undefined
            const material =
              (!result.parts.length ? openingHitMaterial : undefined) ??
              authored.get(part.metadata?.authoredMaterial as string) ??
              (paletteIndex !== undefined ? palette?.visible[paletteIndex] : undefined) ??
              definition.material?.(node, slot, ctx) ??
              materialForGeometrySlot(slot, part.side, {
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
                cellAnchor,
                pickOnly: !result.parts.length,
                pickVolume: partIndex === 0 && index === 0 ? volume : undefined,
                storeyId,
                baseStoreyId: nativeSlice ? baseStoreyId : undefined,
                part: { ...part, visible: nodeVisible && part.visible !== false },
                geometryHash: hash,
                groups: result.groups,
                swingOpen: part.parentId ? swung?.has(part.parentId) : false,
                repeated: !!part.parentId || (paletteIndex !== undefined && cutaway),
                alternateMaterial:
                  paletteIndex !== undefined ? palette?.invisible[paletteIndex] : undefined,
                material,
                matrix,
              })
            }
          }
          if ((workerInputs as { deferShadow?: boolean })?.deferShadow) {
            for (const key of engine.compiler.identity.nodes.get(node.id) ?? []) {
              const previous = engine.compiler.identity.slots.get(key)!.primitive
              if (previous.storeyId === storeyId && previous.part.metadata?.shadowOnly)
                primitives.push(previous)
            }
          }
          const dependencies = new Set(
            Object.keys((deps as { nodes?: Record<string, JsonValue> }).nodes ?? {}),
          )
          for (const id of (deps as { dependencyIds?: string[] }).dependencyIds ?? [])
            dependencies.add(id)
          for (const slot of slots.values()) {
            for (const ref of [slot.materialRef, slot.fallbackRef])
              if (ref?.startsWith('scene:')) dependencies.add(`material:${ref.slice(6)}`)
          }
          let ancestor = node.parentId
          while (ancestor) {
            dependencies.add(ancestor)
            ancestor = shownNode(ancestor)?.parentId ?? null
          }
          if (isElementNode(node) && node.hostedBy) dependencies.add(node.hostedBy.hostId)
          for (const id of crossed) dependencies.add(id)
          return {
            primitives: nativeSlice
              ? primitives
              : sliceCompiledPrimitives(primitives, result, slices),
            dependencies: [...dependencies],
            inputs,
          }
        }
        const predicted = expectedMs(definition, rowCount)
        const heavy = () => {
          const size = scriptSize()
          const known = handTime(size)
          return known === undefined ? size > HAND_VERTICES : known >= HAND_BUILD_MS
        }
        // A wall's cuts, trim and openings must stay off the frame loop, including
        // the first load while the worker is still receiving its document.
        if (workerInputs && (isNativeWall(node) || isNativeDoor(node) || isNativeWindow(node))) {
          const pool =
            definition.createWorker && typeof Worker !== 'undefined'
              ? workerFor(definition.createWorker)
              : undefined
          let scriptsReady: void | Promise<void>
          try {
            scriptsReady = prepareScripts(
              node,
              places,
              workerInputs as never,
              engine.renderer,
              authored,
              world,
            )
          } catch (error) {
            scriptsReady = Promise.reject(error)
          }
          // Only retain a host once it is edited. Cold loads of large projects should
          // not fill this cache with one-off walls or retain scripted asset inputs.
          const reuseCut =
            definition.pure &&
            !scriptsReady &&
            !places &&
            isNativeWall(node) &&
            engine.compiler.identity.nodes.has(node.id) &&
            wallCompilerHooks(node.type)?.reuseCut?.(node, workerInputs)
          const template = (
            band: readonly [number, number] | undefined,
            make: () => ReturnType<typeof build> | Promise<ReturnType<typeof build>>,
          ) => {
            if (reuseCut) return cuts.get(definition, { node, workerInputs, band }, make)
            if (openingTemplate && !scriptsReady)
              return openings.get(definition, { shape: openingTemplate.shape, workerInputs }, make)
            return make()
          }
          // A step of a drag that asks for little is built at once: the wall stays with the hand.
          if (atOnce && !nativeBands && !scriptsReady && !heavy())
            try {
              const shape = template(undefined, () => build())
              if (!(shape instanceof Promise)) return finish(shape)
              // Already in flight. Join it below with the usual worker error handling.
            } catch {
              // Told below, where the last good shape is kept.
            }
          const compile = async (slice?: (typeof slices)[number]) => {
            const band = slice?.band.map((y) => (y - world.elements[13]!) / world.elements[5]!) as
              | [number, number]
              | undefined
            try {
              if (scriptsReady || !(openingTemplate || reuseCut)) await scriptsReady
            } catch {
              inputs = undefined
              // An unavailable script still leaves the native opening and host.
              delete (workerInputs as { scripts?: unknown }).scripts
            }
            if (pool?.available) {
              try {
                const shape = await template(band, () =>
                  pool
                    .run(
                      {
                        ...away,
                        // With the openings it is cut by, which may be fewer than it lists.
                        override: node !== stored ? node : undefined,
                        dependencies: band
                          ? { ...(workerInputs as Record<string, JsonValue>), band }
                          : workerInputs,
                      },
                      options,
                    )
                    .then((output) => output.result),
                )
                return await admit(() => finish(shape, slice))
              } catch (error) {
                if (isSuperseded(error)) throw error
              }
            }
            try {
              if (reuseCut || (openingTemplate && !scriptsReady)) {
                const shape = await template(band, () => admit(() => build(band)))
                return await admit(() => finish(shape, slice))
              }
              return await admit(() => finish(build(band), slice))
            } catch (error) {
              if (isSuperseded(error)) throw error
              inputs = undefined
              // A failed band or malformed recipe has no legacy renderer to take
              // ownership. Preserve the last good draws, including their hit chart.
              const previous = Array.from(
                engine.compiler.identity.nodes.get(node.id) ?? [],
                (key) => engine.compiler.identity.slots.get(key)!.primitive,
              ).filter((entry) => !slice || entry.storeyId === slice.levelId)
              if (previous.length)
                return {
                  primitives: previous,
                  dependencies: [
                    ...new Set([
                      ...(node.parentId ? [node.parentId] : []),
                      ...((deps as { dependencyIds?: string[] }).dependencyIds ?? []),
                    ]),
                  ],
                }
              // Cold load: keep a selectable, dimensioned body until the next edit.
              if (!isNativeWall(node) && !isNativeDoor(node) && !isNativeWindow(node)) throw error
              const width = isNativeWall(node)
                ? Math.hypot(node.end[0] - node.start[0], node.end[1] - node.start[1])
                : node.width
              const height = node.height ?? 3
              // The lowest and highest bands are open-ended: the body still ends with the node.
              const y0 = Math.max(band?.[0] ?? 0, 0),
                y1 = Math.min(band?.[1] ?? height, height)
              const body = new BoxGeometry(
                width,
                Math.max(y1 - y0, 0.001),
                isNativeWall(node) ? getWallThickness(node) : 0.08,
              )
              if (isNativeWall(node)) body.translate(width / 2, (y0 + y1) / 2, 0)
              body.clearGroups()
              authored.set('fallback', fallbackMaterial)
              try {
                return finish(
                  groupedGeometryToPlain(
                    body,
                    // i18n-ignore: geometry detail level, not user-visible
                    { node, deps: {}, detail: 'high', depsVersion: 'fallback' },
                    [{ slotId: 'body' }],
                    () => ({
                      metadata: (isNativeWall(node)
                        ? { paletteIndex: 1 }
                        : { authoredMaterial: 'fallback' }) as Record<string, JsonValue>,
                    }),
                  ),
                  slice,
                )
              } finally {
                body.dispose()
              }
            }
          }
          if (!nativeBands) return compile()
          return Promise.all(slices.map(compile)).then((builds) => ({
            primitives: builds.flatMap((built) => built.primitives),
            dependencies: [...new Set(builds.flatMap((built) => built.dependencies))],
            inputs,
          }))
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
            inputs,
          }
        }
        const make = () => {
          if (!definition.createWorker || typeof Worker === 'undefined') return build()
          // The pool starts on first use; until it answers, a job would only wait for start-up.
          const pool = workerFor(definition.createWorker)
          // A worker round trip costs milliseconds of messaging and a frame of latency, so builds
          // predicted to take under a millisecond stay on the main thread (within the compiler's
          // task budget). Most element builds cost a fraction of that.
          if (atOnce && !heavy()) return build()
          if (!pool.ready || (predicted === undefined ? rowCount <= 32 : predicted < MAIN_BUILD_MS))
            return build()
          return pool
            .run(
              {
                ...away,
                rows,
                dependencies: (deps as { workerInputs?: JsonValue }).workerInputs,
              },
              options,
            )
            .then(
              (output) => output.result,
              (error) => {
                if (isSuperseded(error)) throw error
                return admit(() => build())
              },
            )
        }
        const revision = document.revision()
        const plateInputs = deps as { replayDoorCuts?: boolean; scene?: unknown }
        const reusePlate =
          isNativeSlab(node) &&
          plateEdit &&
          plateEdit.revision.epoch === revision.epoch &&
          plateEdit.revision.sequence === revision.sequence &&
          plateInputs?.replayDoorCuts &&
          plateInputs.scene === document.retainedView().nodes &&
          engine.compiler.identity.nodes.has(node.id)
        const result =
          reusePlate && plateEdit
            ? plates.get(definition, { node, door: plateEdit.door }, make)
            : make()
        return result instanceof Promise
          ? result.then((output) => admit(() => finish(output)))
          : finish(result)
      },
      inputs: (stored, rows) => {
        const { compiledGeometry, compiledAsset } = drawnNode(stored).definition!
        if (!compiledGeometry) return assetInputs(stored, compiledAsset!)
        const resolved = resolveInputs(stored, compiledGeometry, rows)
        const inputs = inputsOf(compiledGeometry, resolved)
        if (inputs) resolvedFor.set(inputs, resolved)
        return inputs
      },
      previewDependents: (ids) => {
        const nodes = liveFrameNodes()
        previewWalls = neighbours.preview(ids, nodes)
        const affected = support.preview(ids, nodes)
        for (const id of affected) if (isNativeWall(nodes[id])) previewWalls.add(id)
        // What is held over another host may open it.
        const hosts = [...ids].map((id) => nodes[id]).flatMap((node) => cutHostOf(node) ?? [])
        return [...affected, ...previewWalls, ...hosts]
      },
      preview: (node, changed, published) => {
        if (!published && previewWalls.has(node.id)) return null
        if (!published && (isNativeWindow(node) || isNativeDoor(node)) && changed.has(node.id)) {
          const current = getDrawnNode(node)
          // A normal offset is not a rigid move of the hit chart: the opening
          // moves but the chart must remain on the host body.
          if (current.position[2] !== node.position[2] || current.rotation !== node.rotation)
            return null
        }
        // A thickness drag changes both the frame geometry and the proud hit volume.
        if (
          !published &&
          (isNativeDoor(node) || isNativeWindow(node)) &&
          node.parentId &&
          changed.has(node.parentId)
        ) {
          const host = standing(node.parentId)
          if (isNativeWall(host) && getWallThickness(host) !== getWallThickness(getDrawnNode(host)))
            return null
        }
        if (
          !published &&
          node.type === 'ceiling' &&
          ((node.zoneId && changed.has(node.zoneId)) || node.children.some((id) => changed.has(id)))
        )
          return null
        if (
          !published &&
          isNativeWall(node) &&
          getDrawnNode(node).children.some((id) => changed.has(id))
        )
          return null
        if (!published && shownHosted(node.id).some((one) => cutHostOf(one) && changed.has(one.id)))
          return null
        const effective = getDrawnNode(node)
        const built = builtFrom.get(node.id) ?? node
        const rebuild =
          !published &&
          effective !== built &&
          Object.keys(effective).some(
            (key) =>
              key !== 'position' &&
              key !== 'rotation' &&
              effective[key as keyof AnyNode] !== built[key as keyof AnyNode],
          )
        if (rebuild && !nodeRegistry.forNode(effective)?.compiledAsset) return null
        const first = engine.compiler.identity.nodes.get(node.id)?.values().next().value
        const frame = first ? engine.compiler.identity.slots.get(first)?.primitive.frame : undefined
        const next = nodeRegistry.forNode(node)?.compiledAsset
          ? compiledAssetMatrix(node, true, support)
          : documentMatrix(node.id, true, false, true, support)
        const delta = next.multiply(
          (frame?.clone() ?? documentMatrix(node.id, false, false, false, support)).invert(),
        )
        // It stays with the hand while it is built for its new place.
        return rebuild ? { delta, rebuild } : delta
      },
      previewDelta: (node, [dx, dy, dz]) => {
        const parent = node.parentId ? standing(node.parentId) : undefined
        if (parent?.type === 'level') {
          const building = parent.parentId ? standing(parent.parentId) : undefined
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
      ready: (id) => {
        const node = standing(id)
        const dirty = useScene.getState().dirtyNodes
        if (
          (isNativeDoor(node) || isNativeWindow(node)) &&
          node.parentId &&
          dirty.has(id) &&
          standing(node.parentId)?.type === 'wall'
        ) {
          // The host rebuild is already queued in this publication. Expose the
          // outstanding cut to room consumers without scheduling it a second time.
          if (!engine.documentCompiler?.isPending(node.parentId as AnyNodeId)) return
          reportingCut = node.parentId
          try {
            dirty.add(node.parentId as AnyNodeId)
          } finally {
            reportingCut = undefined
          }
        }
      },
      stood: (id) => useScene.getState().clearDirty(id),
      changed: (ids) => {
        const scene = useScene.getState()
        const isWall = (id: AnyNodeId) => standing(id)?.type === 'wall'
        let posedOnly = ids.length > 0
        for (const id of [...ids.filter((id) => !isWall(id)), ...ids.filter(isWall)]) {
          const node = standing(id)
          if (node && ownsCompiledNode(node, engine)) scene.clearDirty(id)
          if (node?.type === 'item') {
            const first = engine.compiler.identity.nodes.get(id)?.values().next().value
            mountedItem(
              id,
              first
                ? engine.compiler.identity.slots.get(first)?.primitive.cutterModel
                : sceneRegistry.mounted.get(id),
            )
          } else cutterModels.delete(id)
          walls.changed(id, node)
          neighbours.track(id, node, document.retainedView().nodes)
          animations.get(id)?.()
          animations.delete(id)
          if (node && (isNativeDoor(node) || isNativeWindow(node)) && node.source) {
            const first = engine.compiler.identity.nodes.get(id)?.values().next().value
            const frame = first
              ? engine.compiler.identity.slots.get(first)?.primitive.frame
              : undefined
            const animation = frame && animationsByFrame.get(frame)
            const stop = animation && attachScriptMotion(engine, node.id, animation)
            if (stop) animations.set(id, stop)
          }
          if (isNativeDoor(node) || isNativeWindow(node))
            settleOpening(engine.compiler.standIns.get(id))
          if (isNativeWall(node) || isNativeDoor(node) || isNativeWindow(node)) {
            const { nodes, slots } = engine.compiler.identity
            const seen = rooms.read(
              node,
              Array.from(nodes.get(id) ?? [], (key) => slots.get(key)!.primitive),
            )
            const change = jointChanges.delete(id) ? 'room' : seen
            if (change !== 'pose') posedOnly = false
            if (isNativeWall(node)) notifyWallRebuilt(id, change === 'room')
            else notifyNodeGeometryRebuilt(id, change === 'room', change === 'pose')
          } else {
            posedOnly = false
            jointChanges.delete(id)
            rooms.forget(id)
          }
          if (node && isRevealWaiting(node.id))
            engine.compiler.setVisibility('node', node.id, { visible: false })
          if (node && (ownsCompiledNode(node, engine) || engine.compiler.emptyNodes.has(id))) {
            scene.clearDirty(id)
          } else {
            assets.release(id)
            tiers.remove(id)
            support.remove(id)
            if (node) scene.markDirty(id)
          }
        }
        tiers.published(ids, posedOnly)
      },
    })
    const invalidate = () => {
      // All is read again, with the kinds there are now.
      roofLevels.clear()
      assets.clear()
      openings.clear()
      cuts.clear()
      plates.clear()
      plateEdit = undefined
      tiers.reset()
      engine.documentCompiler?.invalidateAll()
      engine.requestFrame('compiler')
    }
    /** These nodes and everything that stands on them. */
    const invalidateTrees = (roots: Iterable<string>) => {
      const ids = new Set(roots)
      const visit = (id: string) => {
        const member = standing(id)
        if (member && canCompileNode(member, engine))
          engine.documentCompiler?.invalidateNode(member.id)
        for (const child of [
          ...document.byParent(id as AnyNodeId),
          ...document.byHost(id as AnyNodeId),
        ]) {
          if (ids.has(child.id)) continue
          ids.add(child.id)
          visit(child.id)
        }
      }
      for (const id of [...ids]) visit(id)
      engine.requestFrame('compiler-levels')
    }
    const invalidateCrossings = () =>
      invalidateTrees(
        [...verticalLevelIndexes(document.retainedView().nodes).crossedLevels.values()].flatMap(
          (members) => [...members],
        ),
      )
    const registry = onRegistryChange(invalidate)
    const library = subscribeLibraryMaterials(invalidate)
    const appearance = useViewer.subscribe((state, previous) => {
      if (state.ceilingGrids !== previous.ceilingGrids) {
        for (const id of new Set([
          ...(state.ceilingGrids?.keys() ?? []),
          ...(previous.ceilingGrids?.keys() ?? []),
        ])) {
          if (state.ceilingGrids?.get(id) === previous.ceilingGrids?.get(id)) continue
          const node = standing(id)
          if (node && canCompileNode(node, engine)) engine.documentCompiler?.invalidateNode(node.id)
        }
        engine.requestFrame('ceiling-grid')
      }
      if (state.showCeilingTops !== previous.showCeilingTops) {
        for (const ceiling of document.byKind('ceiling'))
          if (canCompileNode(ceiling, engine)) engine.documentCompiler?.invalidateNode(ceiling.id)
        engine.requestFrame('compiler-ceiling')
      }
      if (
        state.levelMode !== previous.levelMode ||
        state.hideLevelsAboveSelection !== previous.hideLevelsAboveSelection ||
        state.selection.levelId !== previous.selection.levelId ||
        state.levelsRevealing !== previous.levelsRevealing
      ) {
        const nodes = document.retainedView().nodes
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
    const frames = new WeakMap<Object3D, ReturnType<typeof storeyFrame>>()
    const changedStoreys = new Set<string>()
    let revision = document.revision()
    const syncStorey = (group: Object3D, id: string) => {
      const source = sceneRegistry.nodes.get(id)
      if (!source) return
      let frame = frames.get(group)
      if (frame?.revision !== revision || frame.source !== source) {
        const level = standing(id)
        if (!level) return
        frame = storeyFrame(source, revision, documentMatrix(level.id).invert(), (state) => {
          if (group.visible !== state.visible) changedStoreys.add(id)
          withStorey(() => engine.compiler.setVisibility('storey', id, state))
        })
        frames.set(group, frame)
      }
      if (frame.sync(group)) {
        changedStoreys.add(id)
        return true
      }
    }
    const syncFrames = () => {
      revision = document.revision()
      let moved = false
      for (const [id, group] of engine.compiler.storeys) if (syncStorey(group, id)) moved = true
      if (!changedStoreys.size) return
      engine.compiler.syncFrames(changedStoreys)
      changedStoreys.clear()
      if (!moved) return
      noteStoreysMoved()
      tiers.refresh()
      withCompilerShadowSource('storey', invalidateDepth)
    }
    const pending = pendingPerfWork('compiler')
    const sync = engine.onFrame('compile', () => {
      syncFrames()
      for (const check of pageClaims) check()
      tiers.update()
      walls.update(engine.camera)
      pending.set((engine.documentCompiler?.pendingCount ?? 0) > 0)
    })
    const stopSync = registerCompiledFrameSync({
      pending: () => engine.documentCompiler?.pendingCount ?? 0,
      pendingBesideDrag: () => engine.documentCompiler?.pendingBesideDrag ?? 0,
      settle: (signal) => tiers.settle(signal),
      sync: () => {
        void engine.documentCompiler?.flush(Infinity, true)
        syncFrames()
        walls.update(engine.camera)
      },
      storeyGroup: (levelId) => engine.compiler.storeys.get(levelId),
      compiledRoot: () => engine.compiledRoot,
    })
    const stopPendingReader = registerPendingNodeReader(
      (id) => engine.documentCompiler?.isPending(id) ?? false,
    )
    const dirty = onSceneDirty((id) => {
      if (id === reportingCut) return
      tiers.forget(id)
      const node = standing(id)
      if (node?.type === 'item' && node.parentId) {
        const wall = standing(node.parentId)
        if (isNativeWall(wall)) engine.documentCompiler?.invalidateNode(wall.id)
      }
      if (node && !isGeneralElement(node) && canCompileNode(node, engine)) {
        // An edit marks its node a frame later, when it may be drawn anew already. An asset tells
        // all it is made from, so it is only built again where that has changed since.
        if (nodeRegistry.forNode(node)?.compiledAsset) engine.documentCompiler?.recheckNodes([id])
        else engine.documentCompiler?.invalidateNode(id)
        engine.requestFrame('compiler-dirty')
      }
    })
    const currentAssetKey = (node: AnyNode) => {
      const asset = nodeRegistry.forNode(node)?.compiledAsset
      if (asset && canCompileNode(node, engine))
        return assetTemplateKey(node, asset, context(node), tiers.selected(node))
      return undefined
    }
    /**
     * What is built stands at its storey, and is cut at the storeys it rises into. Both hang on where
     * each level stands, on whether there is one, and on whether it is the roof. An edit elsewhere can
     * change that: a floor that raises the storey over it, a storey added on top, a later packet.
     */
    let storeyHeights = getLevelElevations(document.retainedView().nodes)
    const followStoreys = ({ base, revision, changedIds }: DocumentCommit) => {
      const { nodes } = document.retainedView()
      const before = storeyHeights
      storeyHeights = getLevelElevations(nodes)
      if (base.epoch !== revision.epoch) return
      const changed = new Set<string>()
      const moved: string[] = []
      if (storeyHeights !== before)
        for (const [id, { baseY }] of storeyHeights) {
          if (before.get(id)?.baseY === baseY) continue
          changed.add(id)
          if (before.has(id)) moved.push(id)
        }
      // A level's role is read from the levels, and from which of their roofs and items are roofs.
      const types = ['level', 'roof', 'item']
      if (
        roofLevels.size &&
        [...changedIds].some((id) => types.includes(nodes[id]?.type ?? 'level'))
      )
        for (const [id, was] of roofLevels) {
          const is = isRoofOverWalls(nodes, id)
          if (is === was) continue
          roofLevels.set(id, is)
          changed.add(id)
        }
      if (moved.length) invalidateTrees(moved)
      if (!changed.size) return
      const { crossedLevels } = verticalLevelIndexes(nodes)
      // What was cut at one that moved may not reach it any more: it still reads it.
      const cut = [...changed].flatMap((id) => [...(crossedLevels.get(id) ?? [])])
      engine.documentCompiler?.recheckNodes([...moved, ...cut] as AnyNodeId[])
    }
    const eligibility = document.subscribe((commit) => {
      const { changedIds, base, revision, patch } = commit
      const id = changedIds.size === 1 ? changedIds.values().next().value : undefined
      const door = id && document.get(id)
      if (
        !door ||
        !isNativeDoor(door) ||
        base.epoch !== revision.epoch ||
        patch.nodeCreates.length ||
        patch.nodeDeletes.length ||
        patch.materialChanges.length ||
        patch.orderChanges?.length ||
        patch.childOrders?.length ||
        patch.rootNodeIds
      ) {
        plateEdit = undefined
        plates.clear()
      } else {
        if (
          plateEdit?.door.id !== door.id ||
          plateEdit.revision.epoch !== base.epoch ||
          plateEdit.revision.sequence !== base.sequence
        )
          plates.clear()
        plateEdit = { revision, door }
      }
      tiers.commit(commit)
      followStoreys(commit)
      if (commit.patch.materialChanges.length) assets.cancelPending()
      if (commit.base.epoch === commit.revision.epoch) {
        markWallsForZoneFinishChanges()
        for (const id of neighbours.related(commit.changedIds, document.retainedView().nodes)) {
          // A capped mixed snapshot may still be using the old joint even when
          // this neighbour's own mesh (for example a railing) stayed identical.
          jointChanges.add(id)
          engine.documentCompiler?.invalidateNode(id as AnyNodeId)
        }
      }
      for (const id of commit.changedIds) {
        assets.cancelStale(id, standing(id), currentAssetKey)
        if (!standing(id)) builtFrom.delete(id)
      }
      if (commit.base.epoch === commit.revision.epoch) {
        engine.documentCompiler?.recheckNodes(support.update(commit.changedIds))
      }
    })
    return () => {
      resetViewMotion()
      tiers.dispose()
      unregisterResidency?.()
      pageClaims.clear()
      fallbackMaterial.dispose()
      stopMountedItems()
      dirty()
      clearAnimations()
      stopWalls()
      stopCensus()
      stopPlainReader()
      plainRequests.clear()
      geometryWorkers?.dispose()
      engine.compiler.workers = undefined
      engine.compiler.onShadowsChanged = undefined
      for (const pool of workers.values()) pool.dispose()
      assets.clear()
      openings.clear()
      cuts.clear()
      plates.clear()
      plateEdit = undefined
      sync()
      pending.set(false)
      root.raycast = raycast
      stopSync()
      stopPendingReader()
      eligibility()
      library()
      registry()
      appearance()
      materials()
      detach()
      stopLegacyFollowerPreview()
      disconnectRegistry()
      disconnectResources?.()
      sceneGuard.clear()
    }
  }, [engine, provided])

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
        let node = shownNode(event.object.userData.nodeId)
        while (node) {
          const root = engine.compiler.standIns.get(node.id)
          if (root?.userData.wallHidden) {
            const extension = wallCompilerHooks(node.type)
            if (
              extension?.suppress?.(node.id, event, root, useViewer.getState().hoverHighlightMode)
            )
              return
          }
          createNodeEventHandlers(node, node.type)[name](event as ThreeEvent<PointerEvent>)
          if (event.stopped && name !== 'onPointerLeave') break
          node = shownNode(node.parentId)
        }
      }
    }
    return handlers
  }, [engine])
  return (
    <SectionGroup name="compiled-model">
      <primitive object={engine.compiledRoot} {...handlers} />
    </SectionGroup>
  )
}
