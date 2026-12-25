import { defaultI18n as i18n } from '@pascal-app/core'
import useFloorplanMode from '../store/use-floorplan-mode'

/** What a release did not write because of what someone else did meanwhile. */
export const sayChanged = (reason?: string) =>
  useFloorplanMode.getState().showNotice(
    reason ??
      i18n._({
        id: 'editor.gesture.changed',
        message: 'Someone else changed this meanwhile. Take it again.',
      }),
  )
