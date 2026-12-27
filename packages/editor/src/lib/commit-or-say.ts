import { defaultI18n as i18n } from '@pascal-app/core'
import useFloorplanMode from '../store/use-floorplan-mode'
import { refusalOf } from './wall-edit'

/** A drop the scene refuses leaves everything as it was and says so. */
export function commitOrSay(commit: () => void): boolean {
  try {
    commit()
    return true
  } catch (error) {
    console.warn('[gesture] refused', error)
    useFloorplanMode.getState().showNotice(
      refusalOf(error) ??
        i18n._({
          id: 'editor.gesture.refused',
          message: 'This cannot be built there, so nothing was changed.',
        }),
    )
    return false
  }
}
