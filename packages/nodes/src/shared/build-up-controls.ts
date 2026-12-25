import {
  DRYWALL_THICKNESSES,
  type InsulationKind,
  type InteriorFinishKind,
  type MessageDescriptor,
  type PanelKind,
  type PascalI18n,
  PLASTER_THICKNESS,
  WOOD_PLANK_THICKNESS,
} from '@pascal-app/core'
import { formatLayerThickness } from './layer-thickness'

type LinearUnit = 'metric' | 'imperial'

/** A framing spacing on centre (centre of one member to the next), e.g. 16" o.c. */
export const SPACING_LABEL: MessageDescriptor = /* i18n */ {
  id: 'node.shared.buildUpControls.spacingOC',
  message: '{spacing} o.c.',
  comment: 'A framing spacing on centre (centre of one member to the next), e.g. 16" o.c.',
}

/** A spacing on centre, as the viewer's unit names it: `16" o.c.` or `406 mm o.c.`. */
export function formatSpacing(metres: number, unit: LinearUnit, i18n: PascalI18n): string {
  const spacing =
    unit === 'imperial' ? formatLayerThickness(metres, unit) : `${Math.round(metres * 1000)} mm`
  return i18n._({ ...SPACING_LABEL, values: { spacing } })
}

export const NONE = 'none'

export const NONE_LABEL: MessageDescriptor = /* i18n */ {
  id: 'node.shared.buildUpControls.none',
  message: 'None',
}

/** What each panel, insulation and finish kind is called. */
export const LAYER_KIND_LABELS: Record<
  PanelKind | InsulationKind | InteriorFinishKind,
  MessageDescriptor
> = {
  osb: /* i18n */ { id: 'node.shared.buildUpControls.osb', message: 'OSB' },
  plywood: /* i18n */ { id: 'node.shared.buildUpControls.plywood', message: 'Plywood' },
  batt: /* i18n */ { id: 'node.shared.buildUpControls.batt', message: 'Batt' },
  blown: /* i18n */ { id: 'node.shared.buildUpControls.blown', message: 'Blown' },
  rigid: /* i18n */ { id: 'node.shared.buildUpControls.rigidBoard', message: 'Rigid board' },
  drywall: /* i18n */ { id: 'node.shared.buildUpControls.drywall', message: 'Drywall' },
  plaster: /* i18n */ { id: 'node.shared.buildUpControls.plaster', message: 'Plaster' },
  'wood-plank': /* i18n */ { id: 'node.shared.buildUpControls.woodPlank', message: 'Wood plank' },
}

export const FINISH_THICKNESS: Record<InteriorFinishKind, number> = {
  drywall: DRYWALL_THICKNESSES[0]!,
  plaster: PLASTER_THICKNESS,
  'wood-plank': WOOD_PLANK_THICKNESS,
}

/** `base` with `change` applied and no longer a preset; a layer set to `undefined` goes. */
export function editedBuildUp<T extends { presetId?: string }>(base: T, change: Partial<T>): T {
  const next: Record<string, unknown> = { ...base, ...change }
  delete next.presetId
  for (const field of Object.keys(next)) if (next[field] === undefined) delete next[field]
  return next as T
}
