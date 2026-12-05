import {
  type AnyNode,
  type AnyNodeId,
  buildWallFinishLayout,
  containsPoint,
  getEffectiveNode,
  getOpeningWallCut,
  getWallFaceOffsets,
  getWallLevelZones,
  getWallPlaneTop,
  isCutterName,
  queryNodes,
  resolveLevelId,
  type SlabNode,
  sceneRegistry,
  spatialGridManager,
  terrainSupportLift,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  type WallMiterData,
  type WallNode,
  type ZoneNode,
  zoneHasWallFinish,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect } from 'react'
import * as THREE from 'three'
import { frameWorkStartedAt } from '../../lib/frame-work'
import { sameGeometryShape } from '../../lib/geometry-shape-hash'
import {
  isWorkerGeometryPending,
  readWorkerGeometry,
  workerBufferGeometry,
} from '../../lib/geometry-workers'
import { registerPerfPendingReader } from '../../lib/perf-pending-work'
import { timeSpan } from '../../lib/perf-tracks'
import { isRevealWaiting } from '../../lib/reveal-pending'
import { cornerFrameStale } from '../window/corner-frame'
import {
  clearLevelMiterCache,
  getCachedLevelMiters,
  getMiterAdjacentWallIds,
} from './level-miter-cache'
import {
  drainStats,
  endInitialBuild,
  initiallyBuiltWalls,
  isWallInitialBuildActive,
  pendingAdjacentByLevel,
  publishWallDrainStats,
} from './wall-build-lifecycle'
import {
  applyWorldPlanarWallUVs,
  generateExtrudedWall,
  WALL_UV_UNIT_SCALE,
  WALL_UV_Y_AXIS,
} from './wall-geometry'
import { sweepUnbuiltWalls, WALL_PLACEHOLDER_SWEEP_INTERVAL } from './wall-placeholder-sweep'
import { notifyWallRebuilt } from './wall-rebuild-notifications'

export { isWallInitialBuildActive } from './wall-build-lifecycle'
export {
  applyWorldPlanarWallUVs,
  generateExtrudedWall,
  mergeWallCutoutBrushes,
  repairDeferredWallTJunctions,
  type WallFinishContext,
  type WallTJunctionMode,
  wallTopYAt,
} from './wall-geometry'
export { drainRebuiltWalls } from './wall-rebuild-notifications'

// ============================================================================
// WALL SYSTEM
// ============================================================================

let useFrameNb = 0

// ─── Drag-throttle state (singleton — one WallSystem mounted globally) ──
//
// Endpoint drags fire `markDirty(wallId)` on every pointermove tick. Without
// throttling, each tick rebuilds the dragged wall (~1 CSG + miter pass) AND
// every adjacent wall sharing a corner (3–4× in a t-junction or room).
// Visible as drag lag, especially on walls with door/window cutouts.
//
// Live previews defer neighbours until the dirty stream pauses. A committed edit
// (including undo) has no preview owner and drains neighbours in the same frame.
const DRAG_FLUSH_MS = 80
const MAX_WALL_REBUILDS_PER_FRAME = 8
const WALL_PROGRESSIVE_TIME_BUDGET_MS = 8
/**
 * The frame budget for rebuilding a committed edit's walls once nothing is being dragged or
 * previewed. At the load budget a moved wall and its neighbours took about ten frames, each
 * also drawing the whole scene and its shadows, so most of the settle went to rendering
 * intermediate states. Still a bounded slice: a large edit keeps frames under 50 ms.
 */
const WALL_SETTLE_TIME_BUDGET_MS = 24
const HEAVY_WALL_OPENINGS = 6
let lastWallDirtyAtMs = 0
let unmountedFrames = 0
let stalledHydrationToken: object | null = null
let budgetStarved = false
const rebuiltInWave = new Set<string>()
let deferredDirtyWalls = new Set<string>()
let waveNodes: object | undefined
let waveOverrides: object | undefined

function wallRebuildExitReason(
  wallId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  rebuiltThisFrame: number,
  elapsedMs: number,
  initialBuild = false,
  allowProgress = false,
  budgetMs = WALL_PROGRESSIVE_TIME_BUDGET_MS,
): 'cap' | 'budget' | 'heavy' | null {
  if (!initialBuild && rebuiltThisFrame >= MAX_WALL_REBUILDS_PER_FRAME) return 'cap'
  // A producer earlier in the frame must not deny this queue every frame.
  // After a budget-only stall, admit one indivisible build before yielding again.
  if (allowProgress && rebuiltThisFrame === 0) return null
  if (elapsedMs >= budgetMs) return 'budget'
  if (rebuiltThisFrame === 0) return null
  const wall = nodes[wallId as AnyNodeId]
  if (wall?.type !== 'wall') return null
  let cutouts = 0
  for (const childId of getEffectiveWall(wall).children ?? []) {
    const child = nodes[childId]
    let hasCutter = false
    if (child?.type === 'item') {
      sceneRegistry.nodes.get(childId)?.traverse((object) => {
        const mesh = object as THREE.Mesh
        const name = typeof mesh.userData.name === 'string' ? mesh.userData.name : mesh.name
        if (mesh.isMesh && isCutterName(name) && mesh.geometry?.getAttribute('position')?.count)
          hasCutter = true
      })
    }
    if (child?.type === 'door' || child?.type === 'window' || hasCutter) {
      cutouts++
      if (rebuiltThisFrame > 0 && cutouts >= HEAVY_WALL_OPENINGS) return 'heavy'
    }
  }
  // Reserve time before starting an indivisible cutout build; measured costs follow each wall.
  const estimate = Math.max(1 + cutouts * 2, wallBuildCosts.get(wallId) ?? 0)
  if (elapsedMs > 0 && elapsedMs + estimate > budgetMs) return 'budget'
  return null
}

const wallBuildCosts = new Map<string, number>()

export function shouldDeferWallRebuild(
  wallId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  rebuiltThisFrame: number,
  elapsedMs: number,
): boolean {
  return wallRebuildExitReason(wallId, nodes, rebuiltThisFrame, elapsedMs) !== null
}

/** Rebuilds this system still owes — neighbours deferred during a drag. */
export function getPendingWallRebuildCount(): number {
  return drainStats.pendingNeighbours
}

let placeholderSweepCountdown = WALL_PLACEHOLDER_SWEEP_INTERVAL

export type WallGeometryAdapterContext = {
  isLive: (id: AnyNodeId) => boolean
}

export type WallGeometryAdapter = {
  prepareChildren?: (
    wall: WallNode,
    children: readonly AnyNode[],
    context: WallGeometryAdapterContext,
  ) => { envelopeChildren: AnyNode[]; renderChildren: AnyNode[] }
  buildGeometry?: (
    wall: WallNode,
    envelope: THREE.BufferGeometry,
    children: readonly AnyNode[],
  ) => THREE.BufferGeometry
  syncAuxiliaryGeometry?: (wall: WallNode, mesh: THREE.Mesh, geometry: THREE.BufferGeometry) => void
}

export const WallSystem = ({ geometryAdapter }: { geometryAdapter?: WallGeometryAdapter } = {}) => {
  useEffect(
    () => registerPerfPendingReader('wall-rebuilds', () => getPendingWallRebuildCount() > 0),
    [],
  )
  useLiveNodeOverrides((s) => s.overrides)
  useEffect(
    () => () => {
      clearLevelMiterCache()
      levelWallInputs.clear()
      levelWallNodes = undefined
      levelWallOverrides = undefined
      rebuiltInWave.clear()
      deferredDirtyWalls.clear()
      waveNodes = undefined
      waveOverrides = undefined
      budgetStarved = false
      zoneFinishRecords.clear()
      zoneFinishNodes = null
      levelZones.clear()
      levelZonesNodes = null
    },
    [],
  )
  useFrame(() => runWallBuildFrame(geometryAdapter), 4)
  return null
}

export function runWallBuildFrame(geometryAdapter?: WallGeometryAdapter) {
  const initialBuild = isWallInitialBuildActive()
  const token = useScene.getState().hydrationToken
  if (token !== stalledHydrationToken) {
    unmountedFrames = 0
    stalledHydrationToken = token
    wallBuildCosts.clear()
    budgetStarved = false
    rebuiltInWave.clear()
    deferredDirtyWalls.clear()
  }
  drainStats.wallsConsumedThisFrame = 0
  try {
    const allowProgress = budgetStarved
    budgetStarved = false
    consumeWallBuildFrame(initialBuild, frameWorkStartedAt(), geometryAdapter, allowProgress)
  } finally {
    publishWallDrainStats()
  }
}

// Zones per level for the current scene snapshot: a floor's walls rebuild
// together, and each one would otherwise rescan the level's children.
const levelZones = new Map<string, ZoneNode[]>()
let levelZonesNodes: Record<AnyNodeId, AnyNode> | null = null

function getCachedLevelZones(wall: WallNode, nodes: Record<AnyNodeId, AnyNode>): ZoneNode[] {
  if (nodes !== levelZonesNodes) {
    levelZones.clear()
    levelZonesNodes = nodes
  }
  const key = wall.parentId ?? ''
  let zones = levelZones.get(key)
  if (!zones) {
    zones = getWallLevelZones(wall, nodes)
    levelZones.set(key, zones)
  }
  return zones
}

type ZoneFinishRecord = { zone: ZoneNode; signature: string | null }
const zoneFinishRecords = new Map<string, ZoneFinishRecord>()
let zoneFinishNodes: Record<AnyNodeId, AnyNode> | null = null

function zoneFinishSignature(zone: ZoneNode): string | null {
  const painted = zoneHasWallFinish(zone)
  if (!painted && zone.floor?.elevation === undefined) return null
  return JSON.stringify([
    zone.parentId,
    zone.floor?.elevation,
    zone.wallMaterial,
    zone.wallOverrides,
    // A floor-only room reshape does not change the datum of every boundary wall.
    // Endpoint edits already invalidate their walls and queue adjacent miters.
    painted ? zone.polygon : undefined,
    painted ? zone.holes : undefined,
    zone.boundaryWallIds,
  ])
}

/**
 * A room's wall finish lives on its zone, so a zone edit must rebuild the walls
 * bounding it — the old boundary and the new one. Zones without a wall finish
 * never touch their walls, so ordinary room edits cost nothing here.
 */
export function markWallsForZoneFinishChanges(): void {
  const state = useScene.getState()
  const nodes = state.nodes
  if (nodes === zoneFinishNodes) return
  zoneFinishNodes = nodes
  const walls = new Set<string>()
  const seen = new Set<string>()
  const collect = (zone: ZoneNode) => {
    for (const id of zone.boundaryWallIds ?? []) walls.add(id)
    for (const entry of zone.wallOverrides ?? []) walls.add(entry.wallId)
  }
  for (const node of queryNodes<ZoneNode>(nodes, { type: 'zone' })) {
    const id = node.id
    seen.add(id)
    const previous = zoneFinishRecords.get(id)
    if (previous?.zone === node) continue
    const signature = zoneFinishSignature(node)
    if (signature !== (previous?.signature ?? null)) {
      if (previous) collect(previous.zone)
      collect(node)
    }
    zoneFinishRecords.set(id, { zone: node, signature })
  }
  for (const [id, record] of zoneFinishRecords) {
    if (seen.has(id)) continue
    if (record.signature !== null) collect(record.zone)
    zoneFinishRecords.delete(id)
  }
  for (const id of walls) {
    const wall = nodes[id as AnyNodeId]
    if (wall?.type === 'wall') {
      state.markDirty(wall.id)
      for (const child of wall.children) state.markDirty(child)
    }
  }
}

function consumeWallBuildFrame(
  initialBuild: boolean,
  rebuildFrameStartedAt: number,
  geometryAdapter?: WallGeometryAdapter,
  allowProgress = false,
) {
  const settling =
    !initialBuild &&
    useLiveNodeOverrides.getState().overrides.size === 0 &&
    useLiveTransforms.getState().transforms.size === 0
  const budgetMs = settling ? WALL_SETTLE_TIME_BUDGET_MS : WALL_PROGRESSIVE_TIME_BUDGET_MS
  // Producers earlier in the frame share it: stop short of the budget before starting.
  const frameLimitMs = budgetMs - 2
  if (!allowProgress && performance.now() - rebuildFrameStartedAt >= frameLimitMs) {
    budgetStarved = true
    return
  }
  markWallsForZoneFinishChanges()
  const clearDirty = useScene.getState().clearDirty
  // Self-heal: any registered wall still on its mount-time placeholder
  // geometry with NO dirty mark gets re-marked, so a lost mark (system
  // mounted late, suspense remount, mark consumed elsewhere) can never
  // strand a wall as a degenerate point forever (QA f2 probe5/probe6 —
  // scene loaded with the X-ray active never built any of its 24 walls).
  placeholderSweepCountdown -= 1
  if (placeholderSweepCountdown <= 0) {
    placeholderSweepCountdown = WALL_PLACEHOLDER_SWEEP_INTERVAL
    const sceneState = useScene.getState()
    sweepUnbuiltWalls({
      wallIds: sceneRegistry.byType.wall ?? [],
      geometryOf: (wallId) =>
        (sceneRegistry.nodes.get(wallId) as THREE.Mesh | undefined)?.geometry ?? null,
      isDirty: (wallId) => sceneState.dirtyNodes.has(wallId as AnyNodeId),
      markDirty: (wallId) => sceneState.markDirty(wallId as AnyNodeId),
    })
  }

  const dirtyNodes = useScene.getState().dirtyNodes
  const hasDirty = dirtyNodes.size > 0
  const hasPending = pendingAdjacentByLevel.size > 0
  if (!(hasDirty || hasPending)) {
    endInitialBuild()
    return
  }

  const nodes = useScene.document.view().nodes
  const now = performance.now()

  // Collect dirty walls and their levels
  const dirtyWallsByLevel = new Map<string, Set<string>>()
  let dirtyWallCount = 0
  let unmountedWallCount = 0

  useFrameNb += 1
  if (hasDirty) {
    dirtyNodes.forEach((id) => {
      const node = nodes[id]
      if (node?.type !== 'wall') return

      dirtyWallCount += 1
      if (!sceneRegistry.nodes.has(id)) unmountedWallCount++
      const levelId = node.parentId
      if (!levelId) return

      if (!dirtyWallsByLevel.has(levelId)) {
        dirtyWallsByLevel.set(levelId, new Set())
      }
      dirtyWallsByLevel.get(levelId)?.add(id)
    })
  }

  // Keep a completed wall out of later waves of this same input snapshot.
  // New dirty arrivals or changed preview/document inputs start a fresh wave.
  const overrides = useLiveNodeOverrides.getState().overrides
  const currentDirtyWalls = new Set<string>()
  for (const ids of dirtyWallsByLevel.values()) for (const id of ids) currentDirtyWalls.add(id)
  if (
    nodes !== waveNodes ||
    overrides !== waveOverrides ||
    [...currentDirtyWalls].some((id) => !deferredDirtyWalls.has(id))
  )
    rebuiltInWave.clear()
  waveNodes = nodes
  waveOverrides = overrides
  deferredDirtyWalls = currentDirtyWalls

  const hasDirtyWalls = dirtyWallCount > unmountedWallCount
  if (hasDirtyWalls) {
    lastWallDirtyAtMs = now
  }

  const previewing =
    useLiveNodeOverrides.getState().overrides.size > 0 ||
    useLiveTransforms.getState().transforms.size > 0
  const progressive = initialBuild || !previewing || dirtyWallCount > MAX_WALL_REBUILDS_PER_FRAME
  let rebuiltWallsThisFrame = 0
  let deferWallRebuilds = false
  let exitReason: 'cap' | 'budget' | 'heavy' | null = null

  // Process each level that has dirty walls
  for (const [levelId, dirtyWallIds] of dirtyWallsByLevel) {
    if (!initialBuild && rebuiltWallsThisFrame >= MAX_WALL_REBUILDS_PER_FRAME) {
      exitReason = 'cap'
      break
    }
    const levelWalls = getLevelWalls(levelId)
    const miterData = timeSpan('wall-miter', () => readLevelMiters(levelId, levelWalls))
    if (miterData === 'pending') {
      deferWallRebuilds = true
      continue
    }
    const rebuiltWallIds = new Set<string>()

    // Dirty walls take priority over deferred neighbours within the shared frame budget.
    for (const wallId of dirtyWallIds) {
      exitReason = progressive
        ? wallRebuildExitReason(
            wallId,
            nodes,
            rebuiltWallsThisFrame,
            performance.now() - rebuildFrameStartedAt,
            initialBuild,
            allowProgress,
            budgetMs,
          )
        : null
      if (exitReason) {
        deferWallRebuilds = true
        break
      }

      const mesh = sceneRegistry.nodes.get(wallId) as THREE.Mesh
      if (mesh) {
        const buildStartedAt = performance.now()
        const roomShape = timeSpan(
          'wall-rebuild',
          () => updateWallGeometry(wallId, miterData, geometryAdapter),
          {
            properties: [['node', wallId]],
          },
        )
        if (roomShape === 'pending') {
          if (performance.now() - rebuildFrameStartedAt >= frameLimitMs) {
            exitReason = 'budget'
            deferWallRebuilds = true
            break
          }
          continue
        }
        wallBuildCosts.set(wallId, performance.now() - buildStartedAt)
        rebuiltInWave.add(wallId)
        deferredDirtyWalls.delete(wallId)
        clearDirty(wallId as AnyNodeId)
        if (pendingAdjacentByLevel.get(levelId)?.delete(wallId)) drainStats.pendingNeighbours--
        notifyWallRebuilt(wallId, roomShape ?? false)
        const firstBuild = !initiallyBuiltWalls.has(wallId)
        if (firstBuild) {
          initiallyBuiltWalls.add(wallId)
          drainStats.firstBuilds++
        } else {
          drainStats.reinvalidationBuilds++
        }
        if (!(initialBuild && firstBuild)) rebuiltWallIds.add(wallId)
        rebuiltWallsThisFrame += 1
        drainStats.wallsConsumedThisFrame++
        if (initialBuild && wallRebuildExitReason(wallId, nodes, 1, 0, true) === 'heavy') {
          exitReason = 'heavy'
          deferWallRebuilds = true
          break
        }
      }
      // If mesh not found, keep it dirty for next frame
    }

    if (rebuiltWallIds.size === 0) {
      if (deferWallRebuilds) break
      continue
    }

    // First builds use the same hydrated inputs as every queued neighbour.
    // Only subsequent invalidations need the adjacency scan and trailing flush.
    // Adjacent walls sharing junctions — *defer* during active drag
    // (dirty arrived this frame), flush on the trailing edge.
    const adjacentWallIds = getMiterAdjacentWallIds(miterData, rebuiltWallIds)
    let pending = pendingAdjacentByLevel.get(levelId)
    if (!pending) {
      pending = new Set()
      pendingAdjacentByLevel.set(levelId, pending)
    }
    for (const wallId of adjacentWallIds) {
      if (rebuiltInWave.has(wallId)) continue
      if (!(dirtyWallIds.has(wallId) || pending.has(wallId))) {
        pending.add(wallId)
        drainStats.pendingNeighbours++
        drainStats.neighbourEnqueues++
      }
    }
    if (pending.size === 0) pendingAdjacentByLevel.delete(levelId)
    if (deferWallRebuilds) break
  }

  // Never flush neighbours ahead of dirty walls deferred by the shared budget.
  const quiet =
    (!initialBuild && !previewing) || (!hasDirtyWalls && now - lastWallDirtyAtMs >= DRAG_FLUSH_MS)
  if (!deferWallRebuilds && quiet && pendingAdjacentByLevel.size > 0) {
    let rebuiltAdjacentThisFrame = rebuiltWallsThisFrame
    let deferAdjacentRebuilds = false

    for (const [levelId, pendingIds] of pendingAdjacentByLevel) {
      if (pendingIds.size === 0) continue
      const levelWalls = getLevelWalls(levelId)
      const miterData = timeSpan('wall-miter', () => readLevelMiters(levelId, levelWalls))
      if (miterData === 'pending') {
        deferAdjacentRebuilds = true
        continue
      }
      for (const wallId of Array.from(pendingIds)) {
        exitReason = wallRebuildExitReason(
          wallId,
          nodes,
          rebuiltAdjacentThisFrame,
          performance.now() - rebuildFrameStartedAt,
          initialBuild,
          allowProgress,
          budgetMs,
        )
        if (exitReason) {
          deferAdjacentRebuilds = true
          break
        }

        const mesh = sceneRegistry.nodes.get(wallId) as THREE.Mesh
        if (mesh) {
          const buildStartedAt = performance.now()
          const roomShape = timeSpan(
            'wall-rebuild',
            () => updateWallGeometry(wallId, miterData, geometryAdapter),
            {
              properties: [['node', wallId]],
            },
          )
          if (roomShape === 'pending') {
            if (performance.now() - rebuildFrameStartedAt >= frameLimitMs) {
              exitReason = 'budget'
              deferAdjacentRebuilds = true
              break
            }
            continue
          }
          wallBuildCosts.set(wallId, performance.now() - buildStartedAt)
          rebuiltInWave.add(wallId)
          deferredDirtyWalls.delete(wallId)
          notifyWallRebuilt(wallId, roomShape ?? false)
          drainStats.wallsConsumedThisFrame++
          if (initiallyBuiltWalls.has(wallId)) drainStats.reinvalidationBuilds++
          else {
            initiallyBuiltWalls.add(wallId)
            drainStats.firstBuilds++
          }
        }
        pendingIds.delete(wallId)
        drainStats.pendingNeighbours--
        rebuiltAdjacentThisFrame += 1
        if (initialBuild && wallRebuildExitReason(wallId, nodes, 1, 0, true) === 'heavy') {
          exitReason = 'heavy'
          deferAdjacentRebuilds = true
          break
        }
      }

      if (pendingIds.size === 0) {
        pendingAdjacentByLevel.delete(levelId)
      }

      if (
        deferAdjacentRebuilds ||
        (!initialBuild && rebuiltAdjacentThisFrame >= MAX_WALL_REBUILDS_PER_FRAME)
      ) {
        break
      }
    }
  }
  if (initialBuild && drainStats.wallsConsumedThisFrame === 0 && unmountedWallCount > 0) {
    unmountedFrames++
    if (unmountedFrames >= WALL_PLACEHOLDER_SWEEP_INTERVAL) {
      useScene.getState().invalidateHydration()
    }
  } else unmountedFrames = 0
  budgetStarved = exitReason === 'budget' && drainStats.wallsConsumedThisFrame === 0
  if (exitReason === 'budget') drainStats.budgetExits++
  else if (exitReason === 'heavy') drainStats.heavyExits++
  else if (exitReason === 'cap') drainStats.capExits++
  if (dirtyWallCount === rebuiltWallsThisFrame && drainStats.pendingNeighbours === 0) {
    if (drainStats.wallsConsumedThisFrame > 0 || drainStats.initialBuildActive)
      drainStats.drainedExits++
    endInitialBuild()
  }
}

/**
 * Merge any live override for a wall into the scene record. Lets the
 * 2D move handler publish `{ start, end, curveOffset }` to
 * `useLiveNodeOverrides` and have the geometry / miter pipeline use
 * those values without zustand churn during the drag. When no
 * override is set, the wall is returned unchanged.
 */
function getEffectiveWall(wall: WallNode): WallNode {
  const override = useLiveNodeOverrides.getState().get(wall.id)
  if (!override || Object.keys(override).length === 0) return wall
  return { ...wall, ...override } as WallNode
}

/**
 * Gets all walls that belong to a level, with any live overrides
 * merged in so miters compute against the cursor-driven positions
 * (not the pre-drag scene state).
 */
const levelWallInputs = new Map<string, WallNode[]>()
const workerLevelMiters = new WeakMap<object, Map<string, WallMiterData>>()
let levelWallNodes: object | undefined
let levelWallOverrides: object | undefined

function readLevelMiters(levelId: string, walls: WallNode[]): WallMiterData | 'pending' {
  if (
    useLiveNodeOverrides.getState().overrides.size ||
    useLiveTransforms.getState().transforms.size
  )
    return getCachedLevelMiters(levelId, walls)
  const nodes = useScene.document.view().nodes
  let levels = workerLevelMiters.get(nodes)
  const cached = levels?.get(levelId)
  if (cached) return cached
  const output = readWorkerGeometry(levelId, 'miters', {
    kind: 'miters',
    nodeId: levelId as AnyNodeId,
  })
  if (output === 'pending') return 'pending'
  if (!output?.miters) return getCachedLevelMiters(levelId, walls)
  const data = output.miters
  if (!levels) {
    levels = new Map()
    workerLevelMiters.set(nodes, levels)
  }
  levels.set(levelId, data)
  return data
}

function getLevelWalls(levelId: string): WallNode[] {
  const { nodes } = useScene.getState()
  const overrides = useLiveNodeOverrides.getState().overrides
  if (nodes !== levelWallNodes || overrides !== levelWallOverrides) {
    levelWallInputs.clear()
    levelWallNodes = nodes
    levelWallOverrides = overrides
  }
  const cached = levelWallInputs.get(levelId)
  if (cached) return cached
  const level = nodes[levelId as AnyNodeId]

  if (level?.type !== 'level') return []

  const walls: WallNode[] = []
  for (const childId of level.children) {
    const child = nodes[childId]
    if (child?.type === 'wall') {
      walls.push(getEffectiveWall(child as WallNode))
    }
  }

  levelWallInputs.set(levelId, walls)
  return walls
}

/**
 * Updates the geometry for a single wall. Reads the effective node
 * (override-merged) so a 2D drag visibly moves the 3D mesh without
 * having touched `useScene` mid-drag.
 */
function updateWallGeometry(
  wallId: string,
  miterData: WallMiterData,
  geometryAdapter?: WallGeometryAdapter,
) {
  const nodes = useScene.document.view().nodes
  const sceneNode = nodes[wallId as WallNode['id']]
  if (sceneNode?.type !== 'wall') return
  if (
    !useLiveNodeOverrides.getState().overrides.size &&
    !useLiveTransforms.getState().transforms.size &&
    isWorkerGeometryPending(wallId)
  )
    return 'pending'
  const node = getEffectiveWall(sceneNode as WallNode)

  const mesh = sceneRegistry.nodes.get(wallId) as THREE.Mesh
  if (!mesh) return

  const levelId = resolveLevelId(node, nodes)
  // Covering-clamped plane: a flush/thick slab on the level above shortens
  // the plane-bound walls below it.
  const planeTop = getWallPlaneTop(node, levelId, nodes)
  const slabSupport = spatialGridManager.getSlabSupportForWall(
    levelId,
    node.start,
    node.end,
    node.curveOffset ?? 0,
    node.thickness,
    node.supportSlabId,
    undefined,
    node.supportOffset,
    node.justification,
  )
  const slabElevation = slabSupport.elevation

  const childrenNodes = wallGeometryChildren(node, nodes)
  const prepared = geometryAdapter?.prepareChildren?.(node, childrenNodes, {
    isLive: (id) =>
      useLiveNodeOverrides.getState().get(id) !== undefined ||
      useLiveTransforms.getState().get(id) !== undefined,
  }) ?? {
    envelopeChildren: childrenNodes,
    renderChildren: childrenNodes,
  }

  const fillMasks = node.fillToTerrain
    ? [
        ...(queryNodes(nodes, { type: 'slab', parentId: levelId }) as SlabNode[]).flatMap((slab) =>
          slab.support !== 'open' ? [{ outer: slab.polygon, holes: slab.holes }] : [],
        ),
        ...childrenNodes.flatMap((child) =>
          child.type === 'door' || child.type === 'window'
            ? getOpeningWallCut(node, child, nodes, slabSupport, miterData).aperture
            : [],
        ),
      ]
    : []
  const terrainBottomAt = node.fillToTerrain
    ? (x: number, z: number) =>
        containsPoint(fillMasks, [x, z]) ? slabElevation : terrainSupportLift(nodes, levelId, x, z)
    : undefined

  const finishLayout = buildWallFinishLayout(node, getCachedLevelZones(node, nodes))
  const workerResult =
    !node.fillToTerrain &&
    node === sceneNode &&
    prepared.envelopeChildren.every(
      (child) => (child.type === 'door' || child.type === 'window') && !child.source,
    ) &&
    !useLiveNodeOverrides.getState().overrides.size &&
    !useLiveTransforms.getState().transforms.size
      ? readWorkerGeometry(
          node.id,
          JSON.stringify({
            children: prepared.envelopeChildren,
            support: slabSupport,
            planeTop,
            finish: finishLayout,
          }),
          {
            kind: 'wall',
            nodeId: node.id,
            support: slabSupport,
            planeTop,
            children: prepared.envelopeChildren,
            finish: finishLayout,
          },
        )
      : undefined
  if (workerResult === 'pending') return 'pending'
  const builtGeo = workerResult?.wall
    ? workerBufferGeometry(workerResult.wall)
    : generateExtrudedWall(
        node,
        prepared.envelopeChildren,
        miterData,
        slabElevation,
        slabSupport.baseElevation,
        slabSupport.baseSegments,
        planeTop,
        terrainBottomAt,
        slabSupport.faceDatum,
        buildWallFinishLayout(node, getCachedLevelZones(node, nodes)),
        nodes,
        'deferred',
      )
  const wallAngle = Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0])
  // World transform the render mesh will apply (position + Y-rotation below).
  // Reproduce it here so the UVs can be projected in WORLD space — see
  // `applyWorldPlanarWallUVs`.
  const wallWorldMatrix = new THREE.Matrix4().compose(
    new THREE.Vector3(node.start[0], slabElevation, node.start[1]),
    new THREE.Quaternion().setFromAxisAngle(WALL_UV_Y_AXIS, -wallAngle),
    WALL_UV_UNIT_SCALE,
  )
  const renderedGeo =
    geometryAdapter?.buildGeometry?.(node, builtGeo, prepared.renderChildren) ?? builtGeo
  const newGeo = applyWorldPlanarWallUVs(renderedGeo, wallWorldMatrix)

  const roomShape =
    !sameGeometryShape(mesh.geometry, newGeo) ||
    mesh.position.x !== node.start[0] ||
    mesh.position.y !== slabElevation ||
    mesh.position.z !== node.start[1] ||
    mesh.rotation.y !== -wallAngle
  mesh.geometry.dispose()
  // A degenerate rebuild (zero-length or fully cut wall) yields as few vertices
  // as the mount-time placeholder; the stamp keeps the sweep from re-marking it.
  newGeo.userData.built = true
  mesh.geometry = newGeo
  geometryAdapter?.syncAuxiliaryGeometry?.(node, mesh, newGeo)
  // Update collision mesh
  const collisionMesh = mesh.getObjectByName('collision-mesh') as THREE.Mesh
  if (collisionMesh) {
    const collisionGeo = workerResult?.collision
      ? workerBufferGeometry(workerResult.collision)
      : generateExtrudedWall(
          node,
          [],
          miterData,
          slabElevation,
          slabSupport.baseElevation,
          slabSupport.baseSegments,
          planeTop,
          terrainBottomAt,
          slabSupport.faceDatum,
          undefined,
          nodes,
          'deferred',
        )
    collisionMesh.geometry.dispose()
    collisionMesh.geometry = collisionGeo
  }

  mesh.position.set(node.start[0], slabElevation, node.start[1])
  const angle = Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0])
  mesh.rotation.y = -angle

  const offsets = getWallFaceOffsets(node)
  const frameKey = `${offsets.a}:${offsets.b}`
  // Child systems otherwise only see their own edits. Invalidate on a frame
  // change once, avoiding a wall → opening → wall rebuild loop.
  if (mesh.userData.wallFrameKey !== undefined && mesh.userData.wallFrameKey !== frameKey) {
    for (const child of childrenNodes) useScene.getState().markDirty(child.id)
  }
  mesh.userData.wallFrameKey = frameKey
  // A wall moved apart from the other wall of a corner window, or back, makes or breaks the pair:
  // its windows rebuild their frames once (they read the pair only then).
  for (const child of childrenNodes)
    if (cornerFrameStale(child, nodes)) useScene.getState().markDirty(child.id)
  return roomShape
}

/**
 * The children a wall builds around, as they stand live: an opening still waiting for its
 * construction reveal is left out, so the wall rises whole and is cut at the opening's turn.
 */
export function wallGeometryChildren(
  node: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): AnyNode[] {
  return (node.children ?? [])
    .map((childId) => nodes[childId])
    .filter((child): child is AnyNode => child !== undefined && !isRevealWaiting(child.id))
    .map((child) => {
      if (child.type !== 'door' && child.type !== 'window') return child
      const effective = getEffectiveNode(child)
      const live = useLiveTransforms.getState().get(child.id)
      return live?.position ? { ...effective, position: live.position } : effective
    })
}
