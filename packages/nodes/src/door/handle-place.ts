import type { ParamField, ParamValues } from '@pascal-app/core'
import type { DoorNode } from './schema'
import { hingesSidePatch } from './swing'

/** Where a hinged leaf carries its handle. The free edge follows the hinges; the middle stays. */
export const handlePlaceField: ParamField<ParamValues> = {
  key: 'handlePlace',
  kind: 'enum',
  display: 'segmented',
  label: /* i18n */ { id: 'node.door.panel.handleSide', message: 'Handle side' },
  options: ['edge', 'center'],
  optionLabels: {
    edge: /* i18n */ { id: 'node.door.panel.freeEdge', message: 'Free edge' },
    center: /* i18n */ { id: 'node.door.panel.center', message: 'Center' },
  },
}

export const handlePlacePatch = (door: DoorNode, place: unknown): Partial<DoorNode> =>
  place === 'center' ? { handleSide: 'center' } : hingesSidePatch(door.hingesSide)
