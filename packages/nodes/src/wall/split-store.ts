import type { WallNode } from '@pascal-app/core'
import { create } from 'zustand'
import type { WallSplitPreview, WallSplitSnap } from './split-preview'

/** A stretch of the wall being split, by its distances from the start the split opened on. */
export type WallSplitPiece = { id: WallNode['id']; from: number; to: number }

export type WallSplitDraft = {
  /** The piece the next cut falls on: the wall itself until it is cut. */
  wallId: WallNode['id']
  pieces: readonly WallSplitPiece[]
  cuts: number
  /** The single cut's snapped distance from the piece's start; more cuts are evenly spaced. */
  distance: number
  snap: WallSplitSnap
  preview: WallSplitPreview
}

/** The open split's cut preview. Every transition lives in `split-session.ts`. */
export const useWallSplit = create<{
  draft: WallSplitDraft | null
  setDraft: (draft: WallSplitDraft | null) => void
}>((set) => ({
  draft: null,
  setDraft: (draft) => set({ draft }),
}))
