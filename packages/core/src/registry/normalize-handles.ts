import { transformPoint } from '../procedural-items/spatial'
import { worldPoses } from '../procedural-items/world-pose'
import type { AnyNodeId } from '../schema/types'
import type { HandleDescriptor, HandleList } from './handles'
import type { HandleInput, HandleListInput } from './legacy-handles'
import type { SceneApi } from './types'

/** A canonical point drags in the parent frame; v1 endpoint handles take world space. */
function parentToWorld(
  node: unknown,
  local: readonly [number, number, number],
  scene: SceneApi,
): [number, number, number] {
  const parentId = (node as { parentId?: string | null }).parentId
  const frame = parentId
    ? worldPoses(scene.nodes(), { explicitParents: true }).pose(parentId as AnyNodeId)
    : null
  return frame
    ? transformPoint(frame, [local[0], local[1], local[2]])
    : [local[0], local[1], local[2]]
}

/** Convert plugin v1 declarations at ingress; renderers see only the four canonical kinds. */
function normalizeHandle<N>(input: HandleInput<N>): HandleDescriptor<N> {
  switch (input.kind) {
    case 'linear-resize': {
      const { overrideTarget, ...descriptor } = input
      return { ...descriptor, kind: 'extent', target: overrideTarget }
    }
    case 'radial-resize':
      return { ...input, kind: 'extent', anchor: 'min' }
    case 'corner-radius':
      return {
        ...input,
        kind: 'extent',
        axis: 'x',
        shape: 'radius',
        placement: { position: () => [0, 0, 0] },
        apply: (node, value, scene, modifiers) =>
          input.apply(node, value, scene, modifiers ?? { altKey: false }),
      }
    case 'arc-resize':
      return { ...input, kind: 'angle' }
    case 'endpoint-move':
      return {
        ...input,
        kind: 'point',
        apply: (node, local, scene) => input.apply(node, parentToWorld(node, local, scene), scene),
      }
    case 'translate':
      return { ...input, kind: 'point' }
    case 'tap-action':
    case 'latch':
      return { ...input, kind: 'action' }
    default:
      return input
  }
}

export function normalizeHandleList<N>(input: HandleListInput<N>): HandleList<N> {
  if (typeof input !== 'function') return input.map(normalizeHandle)
  const cache = new WeakMap<HandleInput<N>, HandleDescriptor<N>>()
  return (node, scene, target) =>
    input(node, scene, target).map((descriptor) => {
      const cached = cache.get(descriptor)
      if (cached) return cached
      const normalized = normalizeHandle(descriptor)
      cache.set(descriptor, normalized)
      return normalized
    })
}
