import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  isCaptureSessionOn,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import type { Object3D } from 'three'
import type { ViewerEngine } from '../../engine'
import type { StaticSceneGuard } from '../../engine/types'
import { canCompileNode } from '../../lib/compiler-ownership'
import { openingsSwinging } from '../../lib/daylight/opening-swing'
import { isIsolationActive } from '../../lib/isolation'
import { isEdited, liveTransformEdits } from '../../lib/live-edits'
import {
  drainTexturePrewarmQueue,
  hasPendingTexturePrewarm,
  materialMapsSettled,
} from '../../lib/materials'
import { readOptimizationView } from '../../lib/perf-panel-store'
import { sectionActive } from '../../lib/section'
import {
  cullDistantTransmissiveParticles,
  restoreCulledTransmissiveParticles,
} from '../../lib/transmissive-particle-cull'
import { lod0Locked } from '../../lib/visual-lod'
import { xrayActive } from '../../lib/xray'
import useViewer from '../../store/use-viewer'
import { getLegacyGeometryRevision } from '../../systems/geometry/geometry-rebuild-notifications'
import { enforceHarvestedLightLayers } from '../../systems/item-light/scene-light-harvester'
import { shadowOnlyLevels } from '../../systems/level/shadow-only-levels'

type Nodes = ReturnType<typeof useScene.getState>['nodes']

/** Dirty nodes looked at each frame. More than that is a load, or an edit of all there is. */
const MAX_DIRTY_CHECKS = 512
const EMPTY_LEVEL_IDS: ReadonlySet<string> = new Set()

/** What each frame's guard reuses while neither the levels mounted nor the document changed. */
class SceneGuardCache {
  private revision = -1
  private size = -1
  private readonly levelIds = new Map<Object3D, string>()
  private nodes: Nodes | undefined
  private readonly dependents = new Map<string, string[]>()

  levelIdByObject(): ReadonlyMap<Object3D, string> {
    const { revision } = sceneRegistry
    const levels = sceneRegistry.byType.level
    const size = levels?.size ?? 0
    if (revision === this.revision && size === this.size) return this.levelIds
    this.revision = revision
    this.size = size
    this.levelIds.clear()
    for (const levelId of levels ?? []) {
      const object = sceneRegistry.nodes.get(levelId)
      if (object) this.levelIds.set(object, levelId)
    }
    return this.levelIds
  }

  linkedDependents(nodes: Nodes): ReadonlyMap<string, readonly string[]> {
    if (nodes === this.nodes) return this.dependents
    this.nodes = nodes
    this.dependents.clear()
    for (const { id } of useScene.document.byKind('level')) {
      const node = nodes[id]
      const prototype = node?.type === 'level' ? node.instanceOf?.prototypeLevelId : undefined
      if (!prototype) continue
      const dependents = this.dependents.get(prototype)
      if (dependents) dependents.push(id)
      else this.dependents.set(prototype, [id])
    }
    return this.dependents
  }

  clear(): void {
    this.revision = this.size = -1
    this.levelIds.clear()
    this.nodes = undefined
    this.dependents.clear()
  }
}

/** The dirty nodes something else than the compiler has to rebuild. Its own come with its pages. */
function legacyDirtyNodes(engine?: ViewerEngine): Iterable<AnyNodeId> & { size: number } {
  const { dirtyNodes } = useScene.getState()
  if (!dirtyNodes.size || dirtyNodes.size > MAX_DIRTY_CHECKS) return dirtyNodes
  const ids = new Set<AnyNodeId>()
  for (const id of dirtyNodes) {
    const node = useScene.document.transient.standing(id)
    if (!node || !canCompileNode(node, engine)) ids.add(id)
  }
  return ids
}

function readLiveEdits(
  nodes: Nodes,
  linked: ReadonlyMap<string, readonly string[]>,
  dirty: Iterable<AnyNodeId> & { size: number },
): Required<Pick<StaticSceneGuard, 'liveLevelIds' | 'hasGlobalLiveEdit'>> {
  const { transforms } = useDrawnTransforms.getState()
  const { overrides } = useDrawnOverrides.getState()
  if (dirty.size > MAX_DIRTY_CHECKS)
    return { liveLevelIds: EMPTY_LEVEL_IDS, hasGlobalLiveEdit: true }
  if (!liveTransformEdits() && !overrides.size && !dirty.size)
    return { liveLevelIds: EMPTY_LEVEL_IDS, hasGlobalLiveEdit: false }
  const liveLevelIds = new Set<string>()
  let hasGlobalLiveEdit = false
  const add = (id: string) => {
    const node = nodes[id as AnyNodeId]
    const level = node?.type === 'level' ? node.id : findLevelAncestorId(id as AnyNodeId, nodes)
    if (!level) {
      hasGlobalLiveEdit = true
      return
    }
    liveLevelIds.add(level)
    for (const dependent of linked.get(level) ?? []) liveLevelIds.add(dependent)
  }
  for (const id of transforms.keys()) if (isEdited(id)) add(id)
  for (const id of overrides.keys()) add(id)
  for (const id of dirty) add(id)
  return { liveLevelIds, hasGlobalLiveEdit }
}

/** Read by the few frames that look for them. */
const openingIds: Iterable<string> = {
  *[Symbol.iterator]() {
    for (const kind of ['door', 'window']) yield* sceneRegistry.byType[kind] ?? []
  },
}

const captureActive = () => isCaptureSessionOn() || lod0Locked()

function readGuard(cache: SceneGuardCache, engine?: ViewerEngine): StaticSceneGuard {
  const viewer = useViewer.getState()
  const scene = useScene.getState()
  const section = sectionActive(viewer)
  const { hoveredId, selection } = viewer
  const linkedDependentsByProto = cache.linkedDependents(scene.nodes)
  const dirty = legacyDirtyNodes(engine)
  const interactive = new Set(
    [hoveredId, ...selection.selectedIds].flatMap(
      (id) => (id && sceneRegistry.mounted.get(id)) || [],
    ),
  )
  const hasSelection = hoveredId !== null || selection.selectedIds.length > 0
  const bypass =
    captureActive() ||
    isIsolationActive() ||
    xrayActive(viewer) ||
    readOptimizationView().mode !== 'off'
  return {
    nodesRef: scene.nodes,
    geometryRevision: getLegacyGeometryRevision(),
    hasDirtyNodes: dirty.size > 0,
    sectionActive: section,
    walkthroughMode: viewer.walkthroughMode,
    ...readLiveEdits(scene.nodes, linkedDependentsByProto, dirty),
    shadowOnlyLevels,
    levelIdByObject: cache.levelIdByObject(),
    linkedDependentsByProto,
    compilerDraws: (node) => canCompileNode(node as AnyNode, engine),
    hasNodes: scene.rootNodeIds.length > 0,
    openings: { ids: openingIds, swinging: openingsSwinging() },
    interactiveObjects: hasSelection ? [...interactive] : undefined,
    interactiveBypass:
      bypass ||
      (!viewer.walkthroughMode &&
        (viewer.isolatedZoneId !== null ||
          viewer.levelMode === 'exploded' ||
          viewer.wallMode !== 'up' ||
          (section && hasSelection))),
  }
}

/**
 * The guard one mounted viewer reads each frame. It holds the levels' objects and the document in
 * between, so its owner calls `clear` when it unmounts: nothing of the scene outlives the viewer.
 */
export function createSceneGuard(engine?: ViewerEngine) {
  const cache = new SceneGuardCache()
  return { read: () => readGuard(cache, engine), clear: () => cache.clear() }
}

/** One read of the guard, for a caller that keeps none. */
export const readSceneGuard = (engine?: ViewerEngine): StaticSceneGuard =>
  readGuard(new SceneGuardCache(), engine)

/** What the engine asks of the scene and the materials it draws. */
export const viewerRenderResources = {
  captureActive,
  materialMapsSettled,
  hasPendingTexturePrewarm,
  drainTexturePrewarmQueue,
  enforceHarvestedLightLayers,
  cullDistantTransmissiveParticles,
  restoreCulledTransmissiveParticles,
  readSceneGuard: () => readSceneGuard(),
}
