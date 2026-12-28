import type { AnyNode, AnyNodeId } from '../schema'
import { DERIVED_WRITER_TOKEN, type DerivedWriteOptions } from '../store/derived-node-guard'
import { omitUndefined } from '../utils/omit-undefined'
import { planStableStructureWrites } from '../utils/structure-id'
import type { FloorPlatePreviewCache } from './floor-plates'
import type { ExtractedRoom } from './room-graph'
import type { LevelStructureMetrics, NodePatch, SceneNodes } from './structure-kernel'
import { reconcileSceneStructure, type StructureIdFactory } from './structure-reconcile'

type StructureStoreLike = {
  getState: () => {
    nodes: SceneNodes
    createNodes: (
      ops: { node: AnyNode; parentId?: AnyNodeId }[],
      options?: DerivedWriteOptions,
    ) => void
    updateNodes: (
      updates: { id: AnyNodeId; data: Partial<AnyNode> }[],
      options?: DerivedWriteOptions,
    ) => void
    deleteNodes: (ids: AnyNodeId[], options?: DerivedWriteOptions) => void
  }
}

const childIdsOf = (node?: AnyNode) =>
  (node as { children?: AnyNodeId[] } | undefined)?.children ?? []

/**
 * The children of a parent, those made again where they stood before the edit: one that an earlier
 * pass over the same edit took away never left its place among its siblings.
 */
function inFormerPlaces(
  children: readonly AnyNodeId[],
  made: ReadonlySet<string>,
  former: readonly AnyNodeId[],
) {
  const result = [...children]
  const again = former.filter((one) => made.has(one) && children.includes(one))
  for (const id of again.reverse()) {
    result.splice(result.indexOf(id), 1)
    const next = former.slice(former.indexOf(id) + 1).find((one) => result.includes(one))
    result.splice(next ? result.indexOf(next) : result.length, 0, id)
  }
  return result
}

/**
 * The only sanctioned writer of derived construction into a scene store.
 *
 * Runs the pure kernel over the requested levels and applies its patches while
 * holding the derived-writer capability, so plates and auto ceilings reach the
 * store through the guarded actions without any caller being able to forge the
 * capability. Both the browser's commit subscriber (`initSpaceDetectionSync`)
 * and the headless MCP bridge go through here.
 *
 * Callers own history framing: pause scene history around this call so the
 * derived writes join the triggering edit's undo step
 * (`wiki/architecture/space-detection.md`).
 */
export function applyStructureReconciliation(
  sceneStore: StructureStoreLike,
  options: {
    levelIds?: string[]
    previousNodes?: SceneNodes
    /** The scene as the edit found it, where this is not the first pass over it. */
    nodesBeforeEdit?: SceneNodes
    mintId?: StructureIdFactory
    extractedRoomsByLevel?: ReadonlyMap<string, ExtractedRoom[]>
    floorPreviewCacheByLevel?: Map<string, FloorPlatePreviewCache>
    onLevelMetrics?: (metrics: LevelStructureMetrics) => void
  },
): NodePatch[] {
  const capability: DerivedWriteOptions = { derivedWriter: DERIVED_WRITER_TOKEN }
  const input = {
    levelIds: options.levelIds,
    nodes: sceneStore.getState().nodes,
    previousNodes: options.previousNodes,
    extractedRoomsByLevel: options.extractedRoomsByLevel,
    floorPreviewCacheByLevel: options.floorPreviewCacheByLevel,
  }
  const { patches, levelMetrics } = options.mintId
    ? reconcileSceneStructure({ ...input, mintId: options.mintId })
    : planStableStructureWrites(input)
  if (options.onLevelMetrics && levelMetrics) {
    for (const metrics of levelMetrics) options.onLevelMetrics(metrics)
  }
  const state = sceneStore.getState()
  const creates = patches.flatMap((patch) =>
    patch.op === 'create'
      ? [{ node: omitUndefined(patch.node), parentId: patch.node.parentId as AnyNodeId }]
      : [],
  )
  const made = new Set<string>(creates.map(({ node }) => node.id))
  const beforeEdit = options.nodesBeforeEdit ?? options.previousNodes ?? {}
  const updates = patches.flatMap((patch) =>
    patch.op === 'update'
      ? [
          {
            id: patch.id,
            // Top-level undefined is the store's remove-field instruction, not a stored value.
            data: Object.fromEntries(
              Object.entries(patch.data).map(([key, value]) => [
                key,
                key === 'children'
                  ? inFormerPlaces(value as AnyNodeId[], made, childIdsOf(beforeEdit[patch.id]))
                  : omitUndefined(value),
              ]),
            ),
          },
        ]
      : [],
  )
  const deletes = patches.flatMap((patch) => (patch.op === 'delete' ? [patch.id] : []))
  if (creates.length) state.createNodes(creates, capability)
  if (updates.length) state.updateNodes(updates, capability)
  if (deletes.length) {
    // Retiring a derived ceiling must not cascade into the children the kernel
    // just re-parented off it.
    const hosts = deletes.filter((id) => {
      const node = sceneStore.getState().nodes[id]
      return node?.type === 'ceiling' && node.children.length > 0
    })
    if (hosts.length)
      state.updateNodes(
        hosts.map((id) => ({ id, data: { children: [] } as Partial<AnyNode> })),
        capability,
      )
    state.deleteNodes(deletes, capability)
  }
  return patches
}
