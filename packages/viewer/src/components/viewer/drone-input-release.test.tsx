import { expect, test } from 'bun:test'
import { act } from '@react-three/test-renderer'
import { useViewer } from '../../index'
import {
  documentEvents,
  enterDrone,
  frames,
  installWalkthroughHarness,
  key,
  lock,
  mount,
} from './__tests__/walkthrough-controller.fixture'

installWalkthroughHarness()

async function mountDrone() {
  const camera = await mount({ suspendOnUnlock: true })
  await enterDrone()
  lock()
  return camera
}

test('releasing Q, E, Control, or WASD while P-suspended never leaves Drone climbing/drifting after resume', async () => {
  const camera = await mountDrone()

  // Ascend with KeyE and move forward with KeyW while locked.
  key('KeyE', 'keydown')
  key('KeyW', 'keydown')
  await frames(10)
  expect(camera.position.y).toBeGreaterThan(0.05)

  // Press P to suspend cursor while keys are still held, then release keys during suspension.
  await act(async () => key('KeyP', 'keydown'))
  expect(useViewer.getState().walkthroughSuspended).toBe(true)

  key('KeyE', 'keyup')
  key('KeyQ', 'keydown')
  key('KeyQ', 'keyup')
  key('ControlLeft', 'keyup')
  key('KeyW', 'keyup')

  // Resume via KeyP / relock and verify velocity decays completely to rest with zero stuck vertical input.
  await act(async () => key('KeyP', 'keydown'))
  lock()
  await frames(90)
  const restPos = camera.position.clone()
  await frames(30)
  expect(camera.position.equals(restPos)).toBe(true)
})

test('window blur resets Drone vertical keys and movementInputRef cleanly even across suspension', async () => {
  const camera = await mountDrone()

  key('KeyW', 'keydown')
  key('KeyQ', 'keydown')
  await frames(10)

  // Dispatch window blur without keyup (simulating tab switch / OS modal).
  await act(async () => window.dispatchEvent(new Event('blur')))
  await frames(90)
  const afterFirstBlur = camera.position.clone()
  await frames(30)
  expect(camera.position.equals(afterFirstBlur)).toBe(true)

  // Also test blur occurring while suspended with KeyE held: after relock, zero residual climb.
  await act(async () => key('KeyP', 'keydown'))
  key('KeyE', 'keydown')
  key('KeyW', 'keydown')
  await act(async () => window.dispatchEvent(new Event('blur')))
  await act(async () => key('KeyP', 'keydown'))
  lock()
  const lockedPos = camera.position.clone()
  await frames(30)
  expect(camera.position.equals(lockedPos)).toBe(true)
})

test('releasing WASD while focus moved into a typing input still clears held Drone movement', async () => {
  const camera = await mountDrone()

  key('KeyW', 'keydown')
  await frames(10)
  const beforeBlurCheck = camera.position.z
  expect(beforeBlurCheck).toBeLessThan(-0.05)

  // Keyup dispatched with an <input> element target must clear movementInputRef even without blur.
  const inputTarget = { tagName: 'INPUT', isContentEditable: false }
  const typingKeyUp = Object.assign(new Event('keyup', { cancelable: true }), {
    code: 'KeyW',
  })
  Object.defineProperty(typingKeyUp, 'target', {
    value: inputTarget,
    configurable: true,
  })
  documentEvents.dispatchEvent(typingKeyUp)
  await frames(90)
  const settledPos = camera.position.clone()
  await frames(30)
  expect(camera.position.equals(settledPos)).toBe(true)
})
