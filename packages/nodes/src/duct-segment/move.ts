import type { PointHandle } from '@pascal-app/core'
import { runMoveHandle } from '../shared/run-move'
import { planRunTranslationOffsets } from '../shared/run-translation-offset'
import type { DuctSegmentNode } from './schema'

/** A duct goes too far for its joints to follow: elbows and a run bridge the way. */
export const ductMoveHandle = (duct: DuctSegmentNode): PointHandle<DuctSegmentNode> =>
  runMoveHandle(duct, {
    radius: ({ shape, diameter, width, height }) =>
      shape === 'round' ? diameter / 2 : Math.max(width, height) / 2,
    bridge: (duct, translatedPath, { connections }, nodesById) => {
      const { shape, diameter, width, height } = duct
      const profile = { shape, diameter, width, height }
      const plan = planRunTranslationOffsets({
        duct,
        translatedPath,
        profile,
        connections,
        nodesById,
      })
      return (
        plan && {
          path: plan.ductPath,
          added: [...plan.fittings, ...plan.connectors],
          updates: plan.updates,
        }
      )
    },
  })
