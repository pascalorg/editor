import type { SurfacePose, SurfacePoseContext } from '../intent/surface-pose-adapters'
import { surfaceHostOf } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

// A function, so that it is there whichever of the modules that ask each other loads first.
export function proceduralItemSurfacePose(
  node: Extract<AnyNode, { type: 'procedural-item' }>,
  { binding, host }: SurfacePoseContext,
): SurfacePose | undefined {
  if (!node.recipe.mounting) return
  if (surfaceHostOf(host)?.category === 'wall')
    return { position: [binding.u, binding.v, binding.offset], rotation: [0, 0, 0] }
  if (surfaceHostOf(host)?.category === 'ceiling')
    return {
      position: [binding.u, binding.offset, -binding.v],
      rotation: [0, node.rotation[1], 0],
    }
}
