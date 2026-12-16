import {
  type AnyNode,
  type AnyNodeId,
  type ExtentHandle,
  type HandleDragModifiers,
  relativeSurfaceFrame,
  resolveNodeSurfacePose,
  type SceneApi,
  surfaceCoordinates,
  worldPoses,
} from '@pascal-app/core'
import { frame, transformPoint } from '@pascal-app/core/procedural-items'

export function linearResizeFactor<N>(descriptor: ExtentHandle<N>): number {
  return descriptor.anchor === 'center' ? 2 : descriptor.anchor === 'max' ? -1 : 1
}

export type RelatedPreview = ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>

/**
 * An extent's apply, commit and related-node previews. Related previews are
 * returned, never written: the handle runner publishes them on its transient
 * channel with the edited node's patch and clears them when the drag ends.
 */
export function createLinearResizeDragBinding({
  descriptor,
  initialNode,
  nodeId,
  sceneApi,
  initialModifiers,
}: {
  descriptor: ExtentHandle<AnyNode>
  initialNode: AnyNode
  nodeId: AnyNodeId
  sceneApi: SceneApi
  initialModifiers: HandleDragModifiers
}) {
  const overrideId = descriptor.target?.(initialNode, sceneApi) ?? nodeId
  let lastModifiers = initialModifiers
  let related: RelatedPreview = []

  return {
    overrideId,
    prepareCommit: descriptor.prepareCommit
      ? (patch: Partial<AnyNode>) =>
          descriptor.prepareCommit!(initialNode, patch, sceneApi, lastModifiers)
      : undefined,
    commit: descriptor.commit
      ? (patch: Partial<AnyNode>) =>
          descriptor.commit?.(initialNode, patch, sceneApi, lastModifiers)
      : undefined,
    apply(next: number, modifiers: HandleDragModifiers): Partial<AnyNode> {
      lastModifiers = modifiers
      related = descriptor.previewOverrides?.(initialNode, next, sceneApi, modifiers) ?? []
      const patch = descriptor.apply(initialNode, next, sceneApi, modifiers) as Partial<AnyNode>
      if (
        overrideId === nodeId &&
        'surfaceBinding' in initialNode &&
        initialNode.surfaceBinding &&
        'position' in patch &&
        patch.position
      ) {
        const nodes = sceneApi.nodes()
        const binding = initialNode.surfaceBinding
        const host = nodes[binding.target as AnyNodeId]
        if (host) {
          const poses = worldPoses(nodes, { explicitParents: true })
          const parent = initialNode.parentId ? poses.pose(initialNode.parentId) : null
          const world = parent ? transformPoint(parent, patch.position) : patch.position
          const local = relativeSurfaceFrame(
            frame(world),
            poses.pose(host.id) ?? frame([0, 0, 0]),
          ).position
          const at = surfaceCoordinates(
            host,
            binding.feature,
            local,
            (id) => nodes[id as AnyNodeId],
          )
          const surfaceBinding = { ...binding, u: at.u, v: at.v }
          return {
            ...patch,
            surfaceBinding,
            ...resolveNodeSurfacePose(
              initialNode,
              surfaceBinding,
              initialNode.parentId,
              nodes,
              initialNode.surfaceRotation,
            ),
          } as Partial<AnyNode>
        }
      }
      return patch
    },
    /** The related nodes' previews for the last applied value. */
    related: (): RelatedPreview => related,
  }
}
