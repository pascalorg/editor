import { afterEach, expect, test } from 'bun:test'
import useViewer from '../store/use-viewer'
import { canFullscreen, isFullscreen, toggleWalkthroughFullscreen } from './fullscreen'

const before = globalThis.document
const settle = () => new Promise((done) => setTimeout(done))

/** A page of Chrome, or of a Safari that knows only its own names. */
function page({ webkit = false, refuse = false } = {}) {
  const events = new EventTarget()
  const [element, change] = webkit
    ? ['webkitFullscreenElement', 'webkitfullscreenchange']
    : ['fullscreenElement', 'fullscreenchange']
  const show = (root: object | null) => {
    Object.assign(document, { [element!]: root })
    events.dispatchEvent(new Event(change!))
  }
  const enter = () => {
    if (refuse) return Promise.reject(new TypeError('Permissions check failed'))
    show(root)
    return webkit ? undefined : Promise.resolve()
  }
  const exit = () => show(null)
  const root = webkit ? { webkitRequestFullscreen: enter } : { requestFullscreen: enter }
  const document = Object.assign(events, {
    documentElement: root,
    querySelector: () => null,
    ...(webkit
      ? { webkitFullscreenEnabled: true, webkitExitFullscreen: exit }
      : { fullscreenEnabled: true, exitFullscreen: async () => exit() }),
  })
  Object.assign(globalThis, { document })
  /** What the browser does with an Esc in fullscreen, without telling the page of the key. */
  return { esc: exit }
}
afterEach(async () => {
  useViewer.getState().setWalkthroughMode(false)
  await settle()
  Object.assign(globalThis, { document: before })
})

test.each([
  ['Chrome', false],
  ['Safari', true],
] as const)(
  '%s: the drive fills the screen, the walk after it too, and the end gives the window back',
  async (_, webkit) => {
    page({ webkit })
    expect(canFullscreen()).toBe(true)
    useViewer.getState().enterWalkthrough('drive')
    toggleWalkthroughFullscreen()
    await settle()
    expect(isFullscreen()).toBe(true)
    useViewer.getState().enterWalkthrough('walk')
    await settle()
    expect(isFullscreen()).toBe(true)
    useViewer.getState().setWalkthroughMode(false)
    await settle()
    expect(isFullscreen()).toBe(false)
  },
)

test('the Esc of the browser only leaves fullscreen: the drive goes on, and F fills it again', async () => {
  const { esc } = page()
  useViewer.getState().enterWalkthrough('drive')
  toggleWalkthroughFullscreen()
  await settle()
  esc()
  expect(isFullscreen()).toBe(false)
  expect(useViewer.getState().walkthroughMode).toBe(true)
  toggleWalkthroughFullscreen()
  await settle()
  expect(isFullscreen()).toBe(true)
})

test('a page that was in fullscreen before stays in it, and a refusal is no error', async () => {
  page()
  await document.documentElement.requestFullscreen()
  useViewer.getState().enterWalkthrough('drive')
  const { enterWalkthroughFullscreen } = await import('./fullscreen')
  enterWalkthroughFullscreen()
  useViewer.getState().setWalkthroughMode(false)
  await settle()
  expect(isFullscreen()).toBe(true)

  page({ refuse: true })
  useViewer.getState().enterWalkthrough('drive')
  enterWalkthroughFullscreen()
  await settle()
  expect(isFullscreen()).toBe(false)
  expect(useViewer.getState().walkthroughMode).toBe(true)
})
