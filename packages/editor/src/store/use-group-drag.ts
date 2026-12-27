import { create } from 'zustand'

type Vec2 = [number, number]
type GroupDragState = {
  delta: Vec2 | null
  rotation: { pivotX: number; pivotZ: number; angle: number } | null
}

/** Where a carried group is, on its level's plan: its dashed box goes along without a render. */
export const useGroupDrag = create<GroupDragState>(() => ({ delta: null, rotation: null }))
