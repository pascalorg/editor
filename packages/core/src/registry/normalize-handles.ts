import type { AnyNodeId } from '../schema/types'
import type { HandleDescriptor, HandleList } from './handles'
import type { HandleInput, HandleListInput } from './legacy-handles'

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
        // A canonical point drags in the parent frame; v1 endpoint handles take world space.
        apply: (node, local, scene) => {
          const { parentId } = node as { parentId?: AnyNodeId | null }
          const point = scene.worldPoint?.(parentId, local)
          if (!point) throw new Error('A v1 endpoint handle needs a scene that places points')
          return input.apply(node, point, scene)
        },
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
