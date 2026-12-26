import type { ProceduralItemNode } from './node'
import { evaluateRecipe, type Vec3 } from './recipe'
import { frame, transformPoint } from './spatial'
export function proceduralFootprint(node: ProceduralItemNode) {
  const e = evaluateRecipe(node.recipe, node.parameters)
  const center = e.min.map((v, i) => (v + e.max[i]!) / 2) as Vec3
  const position = transformPoint(frame(node.position, node.rotation), center)
  return { position, rotation: node.rotation, dimensions: e.dimensions }
}
