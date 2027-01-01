import type { RampNode } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import {
  createSlotPaintCapability,
  previewGeometrySlot,
  resolveSlotByReRaycast,
} from '../shared/slot-paint'
import { draftRamp, rampToolOptions } from './drawing'
import { planNewRamp } from './edit'
import { rampHandles } from './handles'
import { rampParametrics } from './parametrics'

/**
 * Ramp: its centreline is drawn point by point in the 3D view or on the plan, its ends and bends are
 * dragged in both, and its profile is edited by its numbers in the panel.
 */
export const rampEditContribution: NodeEditContribution<typeof RampNode> = {
  snapProfile: 'structural',
  capabilities: {
    paint: createSlotPaintCapability({
      resolveRole: resolveSlotByReRaycast,
      applyPreview: previewGeometrySlot,
    }),
  },
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: false, closable: false, single: false },
    placedFields: draftRamp,
    create: planNewRamp,
  },
  toolOptions: rampToolOptions,
  handles: rampHandles,
  parametrics: rampParametrics,
}
