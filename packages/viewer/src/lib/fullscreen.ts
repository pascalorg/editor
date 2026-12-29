import { useSyncExternalStore } from 'react'
import { takeDriverPointer } from '../components/viewer/first-person/driver-pointer'
import useViewer from '../store/use-viewer'

/** Safari before 16.4 has all of it under its own names only, and its request tells nothing. */
type Page = Document & {
  webkitFullscreenElement?: Element | null
  webkitFullscreenEnabled?: boolean
  webkitExitFullscreen?: () => void
}
type Root = HTMLElement & { webkitRequestFullscreen?: () => void }
const CHANGES = ['fullscreenchange', 'webkitfullscreenchange'] as const

const page = () => document as Page
export const isFullscreen = () => !!(page().fullscreenElement ?? page().webkitFullscreenElement)

/** An iPhone shows nothing but videos in full. */
export const canFullscreen = () =>
  typeof document !== 'undefined' && !!(page().fullscreenEnabled ?? page().webkitFullscreenEnabled)

function subscribe(changed: () => void) {
  for (const name of CHANGES) document.addEventListener(name, changed)
  return () => {
    for (const name of CHANGES) document.removeEventListener(name, changed)
  }
}

export const useFullscreen = () => useSyncExternalStore(subscribe, isFullscreen, () => false)

/** Refused without a click or a key just before, or by the frame that embeds the page. */
async function request() {
  const root = document.documentElement as Root
  try {
    if (root.requestFullscreen) return await root.requestFullscreen({ navigationUI: 'hide' })
    if (!root.webkitRequestFullscreen) return
    await new Promise<void>((settled) => {
      const stop = subscribe(done)
      const late = setTimeout(done, 2000)
      function done() {
        stop()
        clearTimeout(late)
        settled()
      }
      root.webkitRequestFullscreen!()
    })
  } catch {}
}

async function leave() {
  if (!isFullscreen()) return
  try {
    if (page().exitFullscreen) await page().exitFullscreen()
    else page().webkitExitFullscreen?.()
  } catch {}
}

let release: (() => void) | null = null

/**
 * The walkthrough on the whole screen, from inside of a click or a key. It stays so from the car to
 * the walk and back, and ends with the walkthrough. A page that was in fullscreen before stays in it.
 *
 * The browser keeps the first Esc for itself. It gives the window back, and the pointer if the drive
 * holds it, which ends the drive. With the pointer free the drive goes on, and the next Esc is a key
 * that leaves it.
 */
export function enterWalkthroughFullscreen() {
  takeDriverPointer()
  if (isFullscreen() || !canFullscreen()) return
  release?.()
  const unwatch = [
    useViewer.subscribe(({ walkthroughMode }) => {
      if (walkthroughMode) return
      release?.()
      void leave()
    }),
    subscribe(() => isFullscreen() || release?.()),
  ]
  release = () => {
    release = null
    for (const stop of unwatch) stop()
  }
  void request().then(() => {
    // It was granted to a walkthrough that is over already, or not at all.
    if (!isFullscreen()) release?.()
    else if (!useViewer.getState().walkthroughMode) {
      release?.()
      void leave()
    }
  })
}

export function toggleWalkthroughFullscreen() {
  if (isFullscreen()) void leave()
  else enterWalkthroughFullscreen()
}
