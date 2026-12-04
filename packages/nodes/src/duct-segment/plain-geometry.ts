import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { Vector3 } from 'three'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildResolvedRunHangers } from '../shared/run-hanger-recipe'
import { buildDuctSegmentGeometry } from './recipe'
import type { DuctSegmentNode } from './schema'

export const buildPlainDuctSegmentGeometry: PlainGeometryBuilder<
  DuctSegmentNode,
  RecipeDependencies
> = (input) => {
  const root = buildDuctSegmentGeometry({ ...input.node, autoHangers: false })
  if (input.node.autoHangers)
    root.add(
      buildResolvedRunHangers(
        input.node,
        (input.deps.hangers ?? []).map((h) => ({
          center: new Vector3(...h.center),
          anchor: new Vector3(...h.anchor),
          direction: new Vector3(...h.direction),
        })),
      ),
    )
  return finishGeometryDraft(root, input, input.node.path[0])
}
