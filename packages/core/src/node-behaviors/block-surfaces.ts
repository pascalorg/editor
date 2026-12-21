import { cross } from '../intent/surfaces'
import type { Vec3 } from '../procedural-items/recipe'
import type { SurfaceHost } from '../registry/surface-host'
import { getBlockFaceFrame } from '../schema/nodes/block'
import type { AnyNode } from '../schema/types'

export const blockSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'block' }>> = {
  features: (node, get) => {
    return node.topology.faces
      .filter((face) => getBlockFaceFrame(node.topology, face.id))
      .map((face) => `face:${face.id}`)
  },
  evaluate: (node, feature, u, v, get) => {
    const face = getBlockFaceFrame(node.topology, feature.slice(5))!
    const z = cross(face.xAxis, face.normal)
    return {
      position: face.origin.map((n, i) => n + u * face.xAxis[i]! + v * z[i]!) as Vec3,
      axes: [face.xAxis, face.normal, z],
    }
  },
  boundary: (node, feature, get) => {
    const face = node.topology.faces.find((f) => `face:${f.id}` === feature)
    return (
      face?.vertexIds.flatMap((id) => {
        const vertex = node.topology.vertices.find((v) => v.id === id)
        return vertex ? [vertex.position] : []
      }) ?? []
    )
  },
}
