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
const loop = (extra: Record<string, unknown> = {}) =>
  ({ kind: 'animation', clips: { loop: 'Spin' }, ...extra }) as never

test('a fan hums only while its own loop runs', () => {
  const fan = { controls: [toggle('light'), toggle('fan')], effects: [loop({ control: 1 })] }
  expect(isAmbientLoopRunning(fan, [true, false])).toBe(false)
  expect(isAmbientLoopRunning(fan, [false, true])).toBe(true)

  // A catalog fan's effect names no control: it follows the first toggle.
  const catalogFan = { controls: [toggle('power')], effects: [loop()] }
  expect(isAmbientLoopRunning(catalogFan, [true])).toBe(true)
  expect(isAmbientLoopRunning(catalogFan, [false])).toBe(false)

  // With no toggle at all the loop never stops.
  expect(isAmbientLoopRunning({ controls: [], effects: [loop()] }, undefined)).toBe(true)

  // A door's open-close clip, or an animation without a loop, is not a running fan.
  const door = { controls: [toggle('open')], effects: [loop({ mode: 'open-close' })] }
  expect(isAmbientLoopRunning(door, [true])).toBe(false)
  const once = { controls: [toggle('open')], effects: [{ kind: 'animation', clips: { on: 'Open' } } as never] }
  expect(isAmbientLoopRunning(once, [true])).toBe(false)
})
