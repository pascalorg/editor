'use client'

import useViewer from '../../../store/use-viewer'
import { DrivingController, type DrivingControllerProps } from './driving-controller'

const getOut: DrivingControllerProps['onExitToWalk'] = (pose) => {
  const viewer = useViewer.getState()
  viewer.setWalkthroughSpawnPose(pose)
  // In the same tick: the car goes home when neither a walk nor a drive holds it.
  viewer.enterWalkthrough('walk')
}

/** The drive inside a walkthrough: out of the car on foot, or back to the orbit with Esc. */
export function WalkthroughDrive({
  onExit,
  externalOverlayActive,
  paused,
  suspendOnUnlock,
}: Pick<DrivingControllerProps, 'externalOverlayActive' | 'paused' | 'suspendOnUnlock'> & {
  onExit?: () => void
}) {
  return (
    <DrivingController
      externalOverlayActive={externalOverlayActive}
      onExitToOrbit={() => {
        useViewer.getState().setWalkthroughMode(false)
        onExit?.()
      }}
      onExitToWalk={getOut}
      paused={paused}
      suspendOnUnlock={suspendOnUnlock}
    />
  )
}
