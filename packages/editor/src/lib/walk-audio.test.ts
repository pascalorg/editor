import { expect, test } from 'bun:test'
import { isAmbientLoopRunning, playFootstep, setFanHum, stopWalkAudio } from './walk-audio'

// The walkthrough calls these every frame; a host without Web Audio (a server render, a test)
// must get silence, not a throw.
test('walk sounds are silent where there is no Web Audio', () => {
  expect(() => {
    playFootstep(false)
    playFootstep(true)
    setFanHum(1)
    setFanHum(null)
    stopWalkAudio()
  }).not.toThrow()
})

const toggle = (id: string) => ({ kind: 'toggle', id, label: id, default: false }) as never
const spin = (clips: Record<string, string>, extra: Record<string, unknown> = {}) =>
  ({ kind: 'animation', clips, ...extra }) as never

test('a catalog fan hums while its first toggle plays the on clip', () => {
  // The catalog ceiling fan: its spin is the `on` clip.
  const fan = { controls: [toggle('power')], effects: [spin({ on: 'On' })] }
  expect(isAmbientLoopRunning(fan, [true])).toBe(true)
  expect(isAmbientLoopRunning(fan, [false])).toBe(false)
  // A loop clip plays while the toggle is off (or absent), unless an off clip replaces it.
  expect(isAmbientLoopRunning({ controls: [], effects: [spin({ loop: 'Idle' })] }, [])).toBe(true)
  const withOff = { controls: [toggle('power')], effects: [spin({ off: 'Stop', loop: 'Idle' })] }
  expect(isAmbientLoopRunning(withOff, [false])).toBe(false)
  // A door's open-close clip never hums.
  const door = { controls: [toggle('open')], effects: [spin({ on: 'Open' }, { mode: 'open-close' })] }
  expect(isAmbientLoopRunning(door, [true])).toBe(false)
})

test('an authored fan hums while its own control is on', () => {
  const fan = {
    controls: [toggle('light'), toggle('fan')],
    effects: [spin({ on: 'Spin' }, { control: 1 })],
  }
  expect(isAmbientLoopRunning(fan, [true, false], true)).toBe(false)
  expect(isAmbientLoopRunning(fan, [false, true], true)).toBe(true)
  // An effect without a control plays throughout.
  expect(isAmbientLoopRunning({ controls: [], effects: [spin({ loop: 'Spin' })] }, [], true)).toBe(
    true,
  )
})
