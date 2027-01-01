import { useFloorplanMode } from '@pascal-app/editor'

/** Writes an edit that its kind plans whole. One the scene refuses changes nothing and says why. */
export function writeOrSay(write: () => void): boolean {
  try {
    write()
    return true
  } catch (error) {
    useFloorplanMode.getState().showNotice(error instanceof Error ? error.message : String(error))
    return false
  }
}
