import { evaluateSurface } from '../intent/surfaces'
import { evaluateRecipe } from '../procedural-items/recipe'
import { composeFrames, frame } from '../procedural-items/spatial'
import type { SurfaceHost } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export const proceduralItemSurfaceHost: SurfaceHost<Extract<AnyNode, { type: 'procedural-item' }>> =
  {
    features: (node, get) => {
      return evaluateRecipe(node.recipe, node.parameters).surfaces.map((s) => s.id)
    },
    evaluate: (node, feature, u, v, get) => {
      const surface = evaluateRecipe(node.recipe, node.parameters).surfaces.find(
        (s) => s.id === feature,
      )!
      return composeFrames(frame(surface.position, surface.rotation), frame([u, 0, v]))
    },
    boundary: (node, feature, get) => {
      const surface = evaluateRecipe(node.recipe, node.parameters).surfaces.find(
        (s) => s.id === feature,
      )
      return surface
        ? [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
          ].map(
            ([u, v]) =>
              evaluateSurface(
                node,
                feature,
                (u! * surface.size[0]) / 2,
                (v! * surface.size[1]) / 2,
                get,
              ).position,
          )
        : []
    },
  }
