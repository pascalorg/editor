import {
  type AnyNode,
  type AnyNodeId,
  type GesturePreview,
  type LiveTransform,
  resolveNodeSurfacePose,
  useScene,
} from '@pascal-app/core'

export type NodePreviewUpdate = { id: AnyNodeId; data: Partial<AnyNode> }

/** Rigid edits travel through transforms; geometry edits remain transient overrides. */
export function nodePatchesPreview(
  updates: readonly NodePreviewUpdate[],
  nodes: Readonly<Record<string, AnyNode>> = useScene.getState().nodes,
): GesturePreview {
  const transforms: Record<string, LiveTransform> = {}
  const overrides: Record<string, Record<string, unknown>> = {}
  for (const { id, data } of updates) {
    const node = nodes[id]
    let patch = data as Record<string, unknown>
    if (
      node &&
      'surfaceBinding' in node &&
      node.surfaceBinding &&
      ('surfaceRotation' in patch || 'surfaceBinding' in patch)
    ) {
      const next = { ...node, ...data } as typeof node
      if (next.surfaceBinding)
        patch = {
          ...patch,
          ...resolveNodeSurfacePose(
            next,
            next.surfaceBinding,
            next.parentId,
            nodes,
            next.surfaceRotation,
          ),
        }
    }
    if (
      node &&
      'position' in node &&
      'rotation' in node &&
      Object.keys(patch).every((key) => key === 'position' || key === 'rotation')
    ) {
      const rotation = patch.rotation ?? node.rotation
      const initialRotation = node.rotation
      const isYaw =
        typeof rotation === 'number' ||
        (Array.isArray(rotation) &&
          Array.isArray(initialRotation) &&
          rotation[0] === initialRotation[0] &&
          rotation[2] === initialRotation[2])
      if (isYaw && Array.isArray(patch.position ?? node.position)) {
        transforms[id] = {
          position: (patch.position ?? node.position) as [number, number, number],
          rotation: typeof rotation === 'number' ? rotation : (rotation as number[])[1]!,
          hostLocal: true,
        }
        continue
      }
    }
    overrides[id] = patch
  }
  return { transforms, overrides }
}
