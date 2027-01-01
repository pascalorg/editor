import { prepareArrivalDrive, useViewer } from '@pascal-app/viewer'
import { flushSync } from 'react-dom'
import useEditor from '../store/use-editor'

/** Drives the scene's car up from the gates. False where there is no car. */
export function startArrivalDrive(): boolean {
  if (!prepareArrivalDrive()) return false
  flushSync(() => {
    // Named before first person starts, so that no walk builds its collider for nothing.
    useViewer.getState().enterWalkthrough('drive')
    useEditor.getState().setFirstPersonMovementMode('drive')
    useEditor.getState().setFirstPersonMode(true)
  })
  return true
}
