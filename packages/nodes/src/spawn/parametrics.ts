import {
  type AnyNode,
  type ParametricDescriptor,
  relativeSurfaceFrame,
  surfaceCoordinates,
  worldPoses,
} from '@pascal-app/core'
import type { SpawnNode } from './schema'

export const spawnParametrics: ParametricDescriptor<SpawnNode> = {
  derive: (next, patch, previous, nodes = {}) => {
    const binding = previous?.surfaceBinding ?? next.surfaceBinding
    if (!('position' in patch) || !binding) return {}
    const host = nodes[binding.target]
    if (!host) return {}
    const get = (id: string) => nodes[id] as AnyNode | undefined
    try {
      let local: [number, number, number] = [...next.position]
      if (binding.target !== next.parentId) {
        const poses = worldPoses(nodes as Record<string, AnyNode>, {
          explicitParents: true,
          builtinOnly: true,
        })
        const parentPose = next.parentId ? poses.pose(next.parentId) : undefined
        const worldPos: [number, number, number] = parentPose
          ? [
              parentPose.position[0] +
                parentPose.axes[0][0] * local[0] +
                parentPose.axes[1][0] * local[1] +
                parentPose.axes[2][0] * local[2],
              parentPose.position[1] +
                parentPose.axes[0][1] * local[0] +
                parentPose.axes[1][1] * local[1] +
                parentPose.axes[2][1] * local[2],
              parentPose.position[2] +
                parentPose.axes[0][2] * local[0] +
                parentPose.axes[1][2] * local[1] +
                parentPose.axes[2][2] * local[2],
            ]
          : local
        const hostPose = poses.pose(host.id)
        if (hostPose) {
          local = relativeSurfaceFrame(
            {
              position: worldPos,
              axes: [
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
              ],
            },
            hostPose,
          ).position
        }
      }
      const coords = surfaceCoordinates(host, binding.feature, local, get)
      return {
        surfaceBinding: {
          ...binding,
          ...coords,
        },
      }
    } catch {
      return { surfaceBinding: undefined }
    }
  },
  groups: [
    {
      label: 'Transform',
      fields: [
        { key: 'position', kind: 'vec3' },
        { key: 'rotation', kind: 'number', unit: 'rad', step: Math.PI / 180, default: 0 },
      ],
    },
  ],
}
