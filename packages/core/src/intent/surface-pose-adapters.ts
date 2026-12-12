import { ductTerminalSurfacePose } from '../node-behaviors/duct-terminal-surface-pose'
import { itemSurfacePose } from '../node-behaviors/item-surface-pose'
import { proceduralItemSurfacePose } from '../node-behaviors/procedural-item-surface-pose'
import type { Vec3 } from '../procedural-items/recipe'
import type { SurfaceBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'

export type SurfacePoseContext = {
  binding: SurfaceBinding
  host: AnyNode
  unturned: () => { position: Vec3; rotation: Vec3 }
  normal: Vec3
  pose: { position: Vec3; rotation: Vec3 }
}
export type SurfacePose = { position: Vec3; rotation: Vec3 | number }

export type SurfacePoseAdapter<N = AnyNode> = (
  node: N,
  context: SurfacePoseContext,
) => SurfacePose | undefined
const declarations = {
  item: itemSurfacePose,
  'procedural-item': proceduralItemSurfacePose,
  'duct-terminal': ductTerminalSurfacePose,
}
export function builtinSurfacePose(node: AnyNode): SurfacePoseAdapter | undefined {
  return Object.hasOwn(declarations, node.type)
    ? (declarations[node.type as keyof typeof declarations] as SurfacePoseAdapter)
    : undefined
}
