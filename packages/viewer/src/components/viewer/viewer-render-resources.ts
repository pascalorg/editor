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

let levelsRevision = -1
let levelsSize = -1
let levelIdByObject = new Map<Object3D, string>()

function readLevelIdByObject(): ReadonlyMap<Object3D, string> {
  const { revision } = sceneRegistry
  const levels = sceneRegistry.byType.level
  const size = levels?.size ?? 0
  if (revision === levelsRevision && size === levelsSize) return levelIdByObject
  levelsRevision = revision
  levelsSize = size
  levelIdByObject = new Map()
  for (const levelId of levels ?? []) {
    const object = sceneRegistry.nodes.get(levelId)
    if (object) levelIdByObject.set(object, levelId)
  }
  return levelIdByObject
}

let linkedNodes: Nodes | undefined
let linkedDependents = new Map<string, string[]>()

function readLinkedDependents(nodes: Nodes): ReadonlyMap<string, readonly string[]> {
  if (nodes === linkedNodes) return linkedDependents
  linkedNodes = nodes
  linkedDependents = new Map()
  for (const { id } of useScene.document.byKind('level')) {
    const node = nodes[id]
    const prototype = node?.type === 'level' ? node.instanceOf?.prototypeLevelId : undefined
    if (!prototype) continue
    const dependents = linkedDependents.get(prototype)
    if (dependents) dependents.push(id)
    else linkedDependents.set(prototype, [id])
  }
  return linkedDependents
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

const captureActive = () => isCaptureSessionOn() || lod0Locked()

export function readSceneGuard(engine?: ViewerEngine): StaticSceneGuard {
  const viewer = useViewer.getState()
  const scene = useScene.getState()
  const section = sectionActive(viewer)
  const { hoveredId, selection } = viewer
  const linkedDependentsByProto = readLinkedDependents(scene.nodes)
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
    levelIdByObject: readLevelIdByObject(),
    linkedDependentsByProto,
    compilerDraws: (node) => canCompileNode(node as AnyNode, engine),
    hasNodes: scene.rootNodeIds.length > 0,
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
