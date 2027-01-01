'use client'

import { emitter } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'

/** A drawn roof covering that can hold its near detail while a picture is taken. */
export type CoveringCapture = {
  begin: () => void
  finish: () => void
}

const captures = new Set<CoveringCapture>()

/** Has the roof system tell a covering when an export capture starts and ends. */
export function registerCoveringCapture(capture: CoveringCapture): () => void {
  captures.add(capture)
  return () => {
    captures.delete(capture)
  }
}

/**
 * The roof system's one ear to captures, for every covering drawn. A capture's consumers clone or
 * draw the scene in the tick that announces it, so coverings are told synchronously.
 */
export function useCoveringCaptures(): void {
  useEffect(() => {
    // An export is static: its finish holds the near detail whatever the live camera distance.
    // Ordinary thumbnails keep the viewport's own level of detail.
    const before = () => {
      if (useViewer.getState().isExporting) for (const capture of captures) capture.begin()
    }
    const after = () => {
      for (const capture of captures) capture.finish()
    }
    emitter.on('thumbnail:before-capture', before)
    emitter.on('thumbnail:after-capture', after)
    return () => {
      after()
      emitter.off('thumbnail:before-capture', before)
      emitter.off('thumbnail:after-capture', after)
    }
  }, [])
}
