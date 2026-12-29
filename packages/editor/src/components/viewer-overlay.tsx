'use client'

import { useDriveShortcut, ViewerControlsBar, ViewerSceneHeader } from '@pascal-app/viewer/ui'
import { flushSync } from 'react-dom'
import { startArrivalDrive } from '../lib/arrival-drive'
import { requestWalkthroughPointerLock } from '../lib/walkthrough-pointer-lock'
import useEditor from '../store/use-editor'

type ProjectOwner = {
  id: string
  name: string
  username: string | null
  image: string | null
}

interface ViewerOverlayProps {
  projectName?: string | null
  owner?: ProjectOwner | null
  canShowScans?: boolean
  canShowGuides?: boolean
  hideBottomBar?: boolean
  onBack?: () => void
}

export const ViewerOverlay = ({
  projectName,
  owner,
  canShowScans = true,
  canShowGuides = true,
  hideBottomBar = false,
  onBack,
}: ViewerOverlayProps) => {
  useDriveShortcut(() => !hideBottomBar && startArrivalDrive())
  return (
    <>
      <ViewerSceneHeader onBack={onBack} owner={owner} projectName={projectName} />
      {!hideBottomBar ? (
        <ViewerControlsBar
          canShowGuides={canShowGuides}
          canShowScans={canShowScans}
          onDriveToggle={startArrivalDrive}
          onDroneToggle={() => {
            // Arm drone before first person so the controller never builds the walk's collider.
            flushSync(() => {
              useEditor.getState().setFirstPersonMovementMode('drone')
              useEditor.getState().setFirstPersonMode(true)
            })
            requestWalkthroughPointerLock()
          }}
          onWalkthroughToggle={() => {
            flushSync(() => useEditor.getState().setFirstPersonMode(true))
            requestWalkthroughPointerLock()
          }}
        />
      ) : null}
    </>
  )
}
