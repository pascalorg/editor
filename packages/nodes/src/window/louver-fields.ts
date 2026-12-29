import {
  type ParametricTargetContext,
  type ParamField,
  type ParamValues,
  resolveHostedOpeningFrameDepth,
} from '@pascal-app/core'
import { louverSpacing } from '@pascal-app/viewer/geometry'
import { length } from '../shared/opening-fields'
import type { WindowNode } from './schema'

const drawn = (node: WindowNode, { sceneApi }: ParametricTargetContext) =>
  louverSpacing({ ...node, frameDepth: resolveHostedOpeningFrameDepth(node, sceneApi.nodes()) })

/** A louver's slats: how far they fall and how far apart they stand. Unset, both show what is drawn. */
export function louverFields(
  node: WindowNode,
  context: ParametricTargetContext,
): ParamField<ParamValues>[] {
  const { min, max } = drawn(node, context)
  return [
    {
      key: 'louverAngleDeg',
      kind: 'number',
      unit: '°',
      min: 0,
      max: 80,
      step: 1,
      precision: 0,
      default: 42,
      label: /* i18n */ { id: 'node.window.panel.slatAngle', message: 'Slat angle' },
    },
    {
      ...length(0.01),
      key: 'louverPitch',
      min,
      max,
      label: /* i18n */ { id: 'node.window.panel.slatSpacing', message: 'Slat spacing' },
    },
  ]
}

export const louverPitch = (node: WindowNode, context: ParametricTargetContext) =>
  node.louverPitch ?? drawn(node, context).spacing
