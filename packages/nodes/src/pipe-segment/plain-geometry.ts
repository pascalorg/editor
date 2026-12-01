import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { Vector3 } from 'three'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildResolvedRunHangers } from '../shared/run-hanger-recipe'
import { buildPipeSegmentGeometry } from './recipe'
import type { PipeSegmentNode } from './schema'

export const buildPlainPipeSegmentGeometry: PlainGeometryBuilder<
  PipeSegmentNode,
  RecipeDependencies
> = (input) => {
  const root = buildPipeSegmentGeometry({ ...input.node, autoHangers: false })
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
  const result = finishGeometryDraft(root, input, input.node.path[0])
  return {
    ...result,
    parts: result.parts.map((part) => ({
      ...part,
      surfaceRole: 'furnishing',
      ifcRole: part.materialSlot.startsWith('hanger') ? 'IfcDiscreteAccessory' : 'IfcPipeSegment',
    })),
  }
}
export type PipeSegmentGeometryDeps = { hangers: NonNullable<RecipeDependencies['hangers']> }
