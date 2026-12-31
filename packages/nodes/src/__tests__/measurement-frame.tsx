import { afterEach, beforeEach, spyOn } from 'bun:test'
import { nodeRegistry } from '@pascal-app/core'
import {
  DRAWING_PICK_EXTENSION_KEY,
  type DrawingPickExtension,
  emptyMeasurement,
  type MeasurementDraft,
  type PickFrame,
} from '@pascal-app/editor'
import { useLayoutEffect } from 'react'
import { measurementPreviewState } from '../measurement/preview'

/** Read the frame delivered to the mounted views, including a last view going away. */
export function recordMeasurementFrame() {
  type Frame = PickFrame<MeasurementDraft | null>
  let current: Frame | undefined
  let onDraft: (() => void) | undefined
  function useFrame(frame: Frame) {
    useLayoutEffect(() => {
      current = frame
      if (frame.draft?.state) onDraft?.()
      return () => {
        if (current === frame) current = undefined
      }
    }, [frame])
  }
  let restore: () => void
  beforeEach(() => {
    const picks = nodeRegistry.get('measurement')!.extensions![
      DRAWING_PICK_EXTENSION_KEY
    ] as DrawingPickExtension<MeasurementDraft | null>
    const { Preview, CanvasPreview } = picks
    const plan = spyOn(picks, 'Preview').mockImplementation(function Plan(props) {
      useFrame(props)
      return <Preview {...props} />
    })
    const canvas = spyOn(picks, 'CanvasPreview').mockImplementation(function Canvas(props) {
      useFrame(props)
      return CanvasPreview && <CanvasPreview {...props} />
    })
    restore = () => {
      plan.mockRestore()
      canvas.mockRestore()
    }
  })
  afterEach(() => restore())
  return {
    read: () => (current && measurementPreviewState(current)) ?? emptyMeasurement('distance'),
    subscribe(listener: () => void) {
      onDraft = listener
      return () => {
        onDraft = undefined
      }
    },
  }
}
