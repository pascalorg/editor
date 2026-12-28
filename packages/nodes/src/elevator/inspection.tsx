'use client'

import type { AnyNodeId } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import { create } from 'zustand'
import { inspectionSystem } from '../shared/part-inspection'

/** The lift whose shaft is hidden to look inside, while it is selected. Never saved. */
export const useElevatorCutaway = create<{ nodeId: AnyNodeId | null }>(() => ({ nodeId: null }))

const PartInspection = inspectionSystem('elevator', {
  width: { part: 'cab', axis: 'x' },
  depth: { part: 'cab', axis: 'z' },
  cabHeight: { part: 'cab', axis: 'y' },
  shaftStyle: { part: 'shaft' },
  shaftWidth: { part: 'shaft', axis: 'x' },
  shaftDepth: { part: 'shaft', axis: 'z' },
  shaftWallThickness: { part: 'shaft' },
  doorStyle: { part: 'doors' },
  doorPanelStyle: { part: 'doors' },
  doorWidth: { part: 'doors', axis: 'x' },
  doorHeight: { part: 'doors', axis: 'y' },
})

/** Lights the part a row sets, and puts the shaft back when the lift is let go. */
export function ElevatorInspection() {
  const selected = useViewer((state) => state.selection.selectedIds[0])
  useEffect(() => {
    if (!selected) return
    return () => useElevatorCutaway.setState({ nodeId: null })
  }, [selected])
  return <PartInspection />
}
