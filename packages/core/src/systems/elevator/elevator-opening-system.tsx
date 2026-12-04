'use client'

import { useEffect } from 'react'
import { structureChangeBatch } from '../../commands/structure/shared'
import { isSettlingDocument } from '../../store/document-settling'
import { pauseSceneHistory, resumeSceneHistory } from '../../store/history-control'
import { isHydrationNormalization } from '../../store/scene-hydration'
import useScene from '../../store/use-scene'
import { changedInputs, isElevatorOpeningInput } from '../document-reconcile'
import { planOwnedFloorOpenings } from '../owned-floor-openings'
import { reconcileOwnedFloorOpeningChanges } from '../reconcile-owned-floor-openings'

export function initializeElevatorOpeningSync() {
  let syncingAutoOpenings = false

  const applyChanges = (skipExistingSurfaces = false) => {
    const changes = planOwnedFloorOpenings(useScene.document.retainedView().nodes, {
      skipExistingSurfaces,
    })
    if (changes.length === 0) return
    syncingAutoOpenings = true
    pauseSceneHistory(useScene)
    try {
      const before = useScene.document.retainedView().nodes
      useScene.getState().applyNodeChanges(structureChangeBatch(changes))
      reconcileOwnedFloorOpeningChanges(useScene, before, changes)
    } finally {
      resumeSceneHistory(useScene)
      syncingAutoOpenings = false
    }
  }

  applyChanges(true)

  return useScene.subscribeChanges((state, prevState, changedIds) => {
    if (syncingAutoOpenings || isSettlingDocument(useScene)) return
    // A level's child list is bookkeeping (furniture re-parenting under it): what joined or left
    // is an input of its own, as the document reconcile reads it.
    if (
      !changedInputs(prevState.nodes, state.nodes, isElevatorOpeningInput, {
        ignoreChildLists: true,
        changedIds,
      })
    )
      return
    applyChanges(isHydrationNormalization() || state.hydrationId !== prevState.hydrationId)
  })
}

export const ElevatorOpeningSystem = () => {
  useEffect(() => initializeElevatorOpeningSync(), [])

  return null
}
