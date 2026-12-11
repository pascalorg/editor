import { expect, test } from 'bun:test'
import { playFootstep, setFanHum, stopWalkAudio } from './walk-audio'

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
