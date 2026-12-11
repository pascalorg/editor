import type { SurfacePoseAdapter } from '../intent/surface-pose-adapters'
import { surfaceHostOf } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const proceduralItemSurfacePose: SurfacePoseAdapter<
  Extract<AnyNode, { type: 'procedural-item' }>
> = (node, { binding, host }) => {
  if (!node.recipe.mounting) return
  if (surfaceHostOf(host)?.category === 'wall')
    return { position: [binding.u, binding.v, binding.offset], rotation: [0, 0, 0] }
  if (surfaceHostOf(host)?.category === 'ceiling')
    return {
      position: [binding.u, binding.offset, -binding.v],
      rotation: [0, node.rotation[1], 0],
    }
}
