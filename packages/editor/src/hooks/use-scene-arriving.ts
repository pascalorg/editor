import { useScene } from '@pascal-app/core'
import { create } from 'zustand'

/**
 * The latest load, from before its first part is there until it has landed. One that failed stays for
 * as long as the scene is the one it left: any whole scene put in starts a new epoch.
 */
const useLoad = create<{ load?: object; failedIn?: string }>(() => ({}))
const epoch = () => useScene.document.revision().epoch

/** Says that a load goes on, until what it returns is called with whether the project landed. */
export function startSceneLoad() {
  const load = {}
  useLoad.setState({ load, failedIn: undefined })
  return (landed: boolean) => {
    if (useLoad.getState().load === load)
      useLoad.setState(landed ? { load: undefined } : { failedIn: epoch() })
  }
}

const isPartial = () => useScene.document.isPartialLoad

/** True while the project is on its way. Whatever replaces the scene waits for it. */
export const isSceneArriving = () => {
  const { load, failedIn } = useLoad.getState()
  return (!!load && !failedIn) || isPartial()
}

/**
 * True until the whole project is here, and after a load that failed. Whatever saves or exports the
 * scene is off: it would take half a project, or none, for the whole one.
 */
export const isSceneIncomplete = () => isSceneArriving() || useLoad.getState().failedIn === epoch()

export function useSceneArriving() {
  useLoad()
  return useScene(isSceneArriving)
}

export function useSceneIncomplete() {
  useLoad()
  return useScene(isSceneIncomplete)
}
