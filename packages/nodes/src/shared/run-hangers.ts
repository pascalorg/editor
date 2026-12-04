import type { GeometryContext } from '@pascal-app/core'
import { plainGeometryToObject3D } from '@pascal-app/viewer'
import { finishGeometryDraft } from './geometry-draft'
import {
  buildResolvedRunHangers as draftHangers,
  hangerSceneNodes,
  planRunHangers,
  type RunHanger,
  type SupportedRun,
} from './run-hanger-recipe'

export {
  buildHangerBandGeometry,
  hangerSceneNodes,
  hangerSupportLines,
  planRunHangerSlots,
  planRunHangers,
  type RunHanger,
  type RunHangerSlot,
  runHangerFloorplan,
  type SupportedRun,
} from './run-hanger-recipe'
export function buildResolvedRunHangers(
  run: SupportedRun,
  hangers: readonly Pick<RunHanger, 'center' | 'anchor' | 'direction'>[],
) {
  const built = plainGeometryToObject3D(
    finishGeometryDraft(draftHangers(run, hangers), {
      node: run,
      detail: 'high',
      deps: null,
      depsVersion: 'inline',
    }),
  )
  return built
}
export function buildRunHangers(run: SupportedRun, ctx?: GeometryContext) {
  return buildResolvedRunHangers(
    run,
    run.autoHangers ? planRunHangers(run, hangerSceneNodes(ctx)) : [],
  )
}
