import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  furnishingKinds,
  furnishingOf,
  getRegistryVersion,
  type LevelNode,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTransforms,
  useInteractive,
} from '@pascal-app/core'
import * as THREE from 'three'
import {
  buildPortalGraph,
  type PortalGraph,
  type StructuralRecord,
} from '../../engine/portal-graph'
import { sceneContents, VisibilityDrawIndex } from '../../engine/visibility-plan'
import { compiledStoreyGroups } from '../../lib/compiled-frame-sync'
import { getLayoutRevision, isLayoutObserved } from '../../lib/layer-pass'
import { readPerfBatchStats } from '../../lib/perf-panel-store'
import { heldReasons, traverseSceneVisibility } from '../../lib/scene-visibility'
import type { InteriorCullViewerState } from './interior-cull/cull-view'
import { getItemPlaybackRevision, isStaticFurnishing } from './interior-cull/furnishings'
import { isLevelGlazingProtected } from './interior-cull/glazing'
import type { CachedInteriorItem } from './interior-cull/interior-item'
import { collectDraws, isStandInObject } from './interior-cull/item-draws'
import { addLevelCells } from './interior-cull/level-cells'
import { isEntireLevelOpenFromAbove } from './interior-cull/level-cover'
import { computeLevelWorldHullBox } from './interior-cull/level-hull'
import { getLevelCullMetadata } from './interior-cull/level-metadata'
import { packedFloorDetail } from './interior-cull/packed-floor-detail'
import { isEnvelopeProp } from './interior-cull/storey-envelopes'
import {
  _hashA,
  _hashB,
  computeAncestorTransformHash,
  computeObjectStructureHash,
} from './interior-cull/structure-hash'
import { sameLiveOpen } from './opening-state'
import { addStoreyCells } from './portal-room-certificate'

type Nodes = Readonly<Record<string, AnyNode>>
type Tiers = ReadonlyMap<string, number> | undefined

/** One face of a sealed room and whether it still holds. */
export type RoomProof = {
  id: string
  box: THREE.Box3
  valid: () => boolean
  /** Whether bounds within the box are in the room itself. Absent when the room fills its box. */
  holds?: (bounds: THREE.Box3) => boolean
  /** Whether world points reach into a wall or plate of the storey. On its first proof only. */
  reaches?: (points: readonly THREE.Vector3[]) => boolean
}

/** The inputs a structure was read from. */
export type StructureEpoch = {
  nodes: Nodes
  registry: number
  kinds: number
  geometry: number | undefined
  layout: number
  transforms: unknown
  doors: ReturnType<typeof useInteractive.getState>['doors']
  windows: ReturnType<typeof useInteractive.getState>['windows']
  animations: number
  overrides: unknown
  batch: ReturnType<typeof readPerfBatchStats>
}

/** Everything the eye-only pass reads and an eye cannot change. */
export type InteriorStructure = {
  epoch: StructureEpoch
  /** Storeys indexed by complete draws. The others are indexed by item. */
  storeys: ReadonlySet<string>
  graph: PortalGraph | undefined
  roomProofs: Map<string, RoomProof[]>
  metrics: Map<string, CachedInteriorItem>
  transforms: Map<string, { mounted: boolean; a: number; b: number }>
  protectedLevels: Map<string, boolean>
  hulls: Map<string, THREE.Box3>
  walkBases: Map<string, number>
  items: {
    id: string
    node: AnyNode
    levelId: string
    /** Small enough to leave by its distance alone. */
    prop: boolean
    floorCandidate: boolean
  }[]
  draws: VisibilityDrawIndex
}

export type InteriorStructureInput = {
  nodes: Nodes
  viewer: InteriorCullViewerState
  tiers: Tiers
  portalEpoch: number
  isCamera: boolean
  indoor: boolean
  walk: boolean
  fullFloorView: boolean
  envelopeOnly: boolean
  scene?: THREE.Scene
  /** Measurements to keep when their objects have not changed since. */
  carry?: ReadonlyMap<string, CachedInteriorItem>
}

export type StructureDelta = 'current' | 'derived' | 'edited'

/**
 * `derived`: only meshes arrived or were rebuilt under the same document. The previous structure
 * can still reveal safely while its successor is read. An edit cannot wait.
 */
export function structureDelta(
  structure: InteriorStructure | undefined,
  nodes: Nodes,
  viewer: InteriorCullViewerState,
  checkProofs: boolean,
): StructureDelta {
  const last = structure?.epoch
  if (!last || last.nodes !== nodes || last.kinds !== getRegistryVersion()) return 'edited'
  const interactive = useInteractive.getState()
  if (
    last.transforms !== useDrawnTransforms.getState().transforms ||
    !sameLiveOpen(last.doors, interactive.doors) ||
    !sameLiveOpen(last.windows, interactive.windows) ||
    last.animations !== getItemPlaybackRevision() ||
    last.overrides !== useDrawnOverrides.getState().overrides
  )
    return 'edited'
  if (checkProofs)
    for (const cells of structure.roomProofs.values())
      if (cells.some((cell) => !cell.valid())) return 'edited'
  return last.registry === sceneRegistry.revision && last.geometry === viewer.geometryRevision
    ? 'current'
    : 'derived'
}

export function sameStoreys(storeys: ReadonlySet<string>, tiers: Tiers) {
  if (storeys.size !== (tiers?.size ?? 0)) return false
  for (const id of storeys) if (!tiers!.has(id)) return false
  return true
}

/** Yields between storeys and between items. Nothing it reads is published before it returns. */
export function* buildInteriorStructure({
  nodes,
  viewer,
  tiers,
  portalEpoch,
  isCamera,
  indoor,
  walk,
  fullFloorView,
  envelopeOnly,
  scene,
  carry,
}: InteriorStructureInput): Generator<void, InteriorStructure> {
  const interactive = useInteractive.getState()
  const contents = scene && isLayoutObserved(scene) ? sceneContents(scene) : undefined
  const startedAt = contents?.revision
  const epoch: StructureEpoch = {
    nodes,
    registry: sceneRegistry.revision,
    kinds: getRegistryVersion(),
    geometry: viewer.geometryRevision,
    layout: getLayoutRevision(),
    transforms: useDrawnTransforms.getState().transforms,
    doors: interactive.doors,
    windows: interactive.windows,
    animations: getItemPlaybackRevision(),
    overrides: useDrawnOverrides.getState().overrides,
    batch: readPerfBatchStats(),
  }
  const meta = getLevelCullMetadata(nodes)
  const structural: StructuralRecord[] = []
  const roomProofs: InteriorStructure['roomProofs'] = new Map()
  const metrics: InteriorStructure['metrics'] = new Map()
  const transforms: InteriorStructure['transforms'] = new Map()
  const protectedLevels: InteriorStructure['protectedLevels'] = new Map()
  const hulls: InteriorStructure['hulls'] = new Map()
  const walkBases: InteriorStructure['walkBases'] = new Map()
  const items: InteriorStructure['items'] = []
  const draws = new VisibilityDrawIndex(
    {
      groups: compiledStoreyGroups,
      measure(root, levelId, id) {
        const ids: string[] | undefined = id
          ? [id]
          : (root.userData.templateNodeIds ?? root.userData.nodeIds)
        if (!ids?.length || !ids.every((key) => isEnvelopeProp(nodes[key], levelId, nodes))) return
        const targets: THREE.Mesh[] = []
        const bounds = collectDraws(root, new THREE.Box3(), id, id ? targets : undefined)
        if (!id) targets.push(root as THREE.Mesh)
        if (targets.length && !bounds.isEmpty()) return { levelId, ids, targets, bounds }
      },
      packed: (mesh, levelId) => packedFloorDetail(mesh, levelId, nodes)?.ids,
      loose(root) {
        let packed = false,
          loose = false
        traverseSceneVisibility(root, (target) => {
          if (!(target instanceof THREE.Mesh)) return
          if (heldReasons(target)?.has('batched')) packed = true
          else loose = true
        })
        return !packed || loose
      },
      invalidate: (id) => metrics.delete(id),
    },
    contents,
  )
  const rememberLevel = (levelId: string) => {
    const level = sceneRegistry.nodes.get(levelId)
    if (level) computeAncestorTransformHash(level)
    transforms.set(levelId, { mounted: !!level, a: _hashA, b: _hashB })
  }
  for (const levelId of tiers?.keys() ?? []) {
    const level = sceneRegistry.nodes.get(levelId)
    if (!level) continue
    addStoreyCells(structural, roomProofs, nodes[levelId] as LevelNode, level, nodes, meta)
    if (!(nodes[levelId] as LevelNode).instanceOf) {
      rememberLevel(levelId)
      draws.floor(level, levelId, true)
    }
    yield
  }
  // A mounted slab can be the only authored enclosure on a sky deck.
  const levelIds = fullFloorView
    ? new Set([...meta.rooms.keys(), ...meta.floorPlates.keys()])
    : meta.rooms.keys()
  for (const levelId of levelIds) {
    if (tiers?.has(levelId) || envelopeOnly) continue
    // The eye's room and intermediate cells can be empty.
    if (indoor) {
      rememberLevel(levelId)
      addLevelCells(structural, levelId, nodes, viewer, meta, true, walk)
    }
    const level = sceneRegistry.nodes.get(levelId)
    if (level && fullFloorView)
      draws.floor(level, levelId, false, meta.linkedPrototypeLevelIds.has(levelId))
    yield
  }
  const furnishing = furnishingKinds()
  for (const type of furnishing) {
    const ids = sceneRegistry.byType[type]
    if (!ids) continue
    for (const id of ids) {
      const node = nodes[id as AnyNodeId]
      if (!node || !furnishing.has(node.type) || (node as { transversal?: unknown }).transversal)
        continue
      const levelId = findLevelAncestorId(node.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
      if (!levelId) continue
      const root = sceneRegistry.nodes.get(id)
      if (tiers?.has(levelId)) {
        if (root && !isStandInObject(root) && isEnvelopeProp(node, levelId, nodes)) {
          draws.owner(id, root, levelId, true)
          draws.refresh(true)
        }
        yield
        continue
      }
      if (envelopeOnly) continue
      if (!protectedLevels.has(levelId)) {
        const bounds = meta.enclosureBounds.get(levelId)
        const protectedLevel =
          !bounds ||
          isEntireLevelOpenFromAbove(levelId, nodes, viewer, meta) ||
          (!indoor && isLevelGlazingProtected(levelId, meta))
        protectedLevels.set(levelId, protectedLevel)
        if (!transforms.has(levelId)) rememberLevel(levelId)
        if (fullFloorView && !bounds && meta.floorPlates.has(levelId)) {
          const level = sceneRegistry.nodes.get(levelId)
          if (level) {
            level.updateWorldMatrix(true, false)
            walkBases.set(levelId, level.matrixWorld.elements[13])
          }
        }
        if (bounds && (!protectedLevel || isCamera)) {
          const mode = viewer.levelMode ?? 'stacked'
          const box = computeLevelWorldHullBox(levelId, bounds, nodes, mode, new THREE.Box3())
          if (!box.isEmpty()) {
            hulls.set(levelId, box)
            if (walk || fullFloorView) walkBases.set(levelId, box.min.y)
            if (isCamera && !indoor) addLevelCells(structural, levelId, nodes, viewer, meta, false)
          }
        }
      }
      const { still, prop } = furnishingOf(node) ?? {}
      if (walk && !still) continue
      const floorCandidate =
        fullFloorView &&
        meta.floorPlates.has(levelId) &&
        isStaticFurnishing(node, levelId, nodes) &&
        !(node as { children?: unknown[] }).children?.length
      if (root) {
        draws.owner(id, root, levelId, false)
        draws.refresh(true)
        const known = carry?.get(id)
        if (known) {
          computeObjectStructureHash(root, id)
          if (known.sigA === _hashA && known.sigB === _hashB) metrics.set(id, known)
        }
      }
      items.push({ id, node, levelId, prop: !!prop, floorCandidate })
      yield
    }
  }
  draws.refresh(true)
  // Pages that arrived behind the walk are in no list. Ask for another reading.
  if (contents && contents.revision !== startedAt) epoch.registry = -1
  return {
    epoch,
    storeys: new Set(tiers?.keys()),
    graph: isCamera ? buildPortalGraph(portalEpoch, structural) : undefined,
    roomProofs,
    metrics,
    transforms,
    protectedLevels,
    hulls,
    walkBases,
    items,
    draws,
  }
}
