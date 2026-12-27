import { emitter } from '@pascal-app/core'
import { create } from 'zustand'
import type { DrawingPreview } from './drawing-family'

/** What the armed drawing tool shows, for both views and for whatever follows a drawing. */
export const useDrawingFamilyPreview = create<{ preview: DrawingPreview | null }>(() => ({
  preview: null,
}))

/** Drops a drawing under way, with its tool still in hand; nothing when none is started. */
export function dropDrawing(): void {
  if (useDrawingFamilyPreview.getState().preview?.points.length) emitter.emit('tool:cancel')
}
