'use client'

import { useEffect } from 'react'
import { structureChangeBatch } from '../../commands/structure/shared'
import type { AnyNode } from '../../schema'
import { isSettlingDocument } from '../../store/document-settling'
import { pauseSceneHistory, resumeSceneHistory } from '../../store/history-control'
import { isHydrationNormalization, queueSceneNormalization } from '../../store/scene-hydration'
import useScene from '../../store/use-scene'
import { changedInputs, isElevatorOpeningInput } from '../document-reconcile'
import { planOwnedFloorOpenings } from '../owned-floor-openings'
import { reconcileOwnedFloorOpeningChanges } from '../reconcile-owned-floor-openings'

export function initializeElevatorOpeningSync() {
  let syncingAutoOpenings = false

  const applyChanges = (skipExistingSurfaces = false, previous?: Record<string, AnyNode>) => {
    const changes = planOwnedFloorOpenings(useScene.document.retainedView().nodes, {
      source: 'elevator',
      placing: useScene.freshDraftIds(),
      skipExistingSurfaces,
      previous,
    })
    if (changes.length === 0) return
    syncingAutoOpenings = true
    pauseSceneHistory(useScene)
    try {
      const before = useScene.document.retainedView().nodes
      useScene.getState().applyNodeChanges(structureChangeBatch(changes), { owed: true })
      reconcileOwnedFloorOpeningChanges(useScene, before, changes)
    } finally {
      resumeSceneHistory(useScene)
      syncingAutoOpenings = false
    }
  }

  // What a loaded scene lacks is drawn, not saved: opening a scene is no edit.
  let disposed = false
  const applyLoaded = () => {
    // Between two packets nothing is written. The load settles what it brings.
    if (disposed || useScene.document.isPartialLoad) return
    useScene.transaction(() => useScene.document.settling(() => applyChanges(true)), {
      origin: 'host',
      history: 'ignore',
    })
  }
  applyLoaded()

  const unsubscribe = useScene.subscribeChanges((state, prevState, changedIds) => {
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
    if (isHydrationNormalization() || state.hydrationId !== prevState.hydrationId)
      queueSceneNormalization(applyLoaded)
    else applyChanges(false, prevState.nodes)
  })
  return () => {
    disposed = true
    unsubscribe()
  }
}

export const ElevatorOpeningSystem = () => {
  useEffect(() => initializeElevatorOpeningSync(), [])

  return null
}
