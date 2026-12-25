import { defaultI18n } from '@pascal-app/core'
import usePlacementPreview from '../store/use-placement-preview'

/** Why a run or fitting does not go where what it is joined to cannot follow. */
export const jointsCannotFollow = () =>
  defaultI18n._(
    /* i18n */ {
      id: 'editor.refusal.jointsCannotFollow',
      message: 'The parts joined to it cannot follow there.',
    },
  )

/**
 * Says beside the pointer, in both views, why what is dragged may not go where it is; null once it
 * may. A release there writes nothing: never what was shown somewhere else or under other keys.
 */
export function showRefusal(reason: string | null, at?: readonly [number, number, number]) {
  const shown = usePlacementPreview.getState()
  if (reason && at) shown.setValidity(false, reason, [...at])
  else if (!shown.valid) shown.setValidity(true)
}
