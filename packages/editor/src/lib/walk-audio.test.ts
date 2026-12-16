import { expect, test } from 'bun:test'
import { advanceStride, playFootstep, type Stride, setFanHum, stopWalkAudio } from './walk-audio'

// The walkthrough calls these every frame; a host without Web Audio (a server render, a test)
// must get silence, not a throw.
test('walk sounds are silent where there is no Web Audio', () => {
  expect(() => {
    playFootstep(false)
    playFootstep(true)
    setFanHum({ distance: 1, level: 1 })
    setFanHum(null)
    stopWalkAudio()
  }).not.toThrow()
})

/** Walks `metres` along x in 5 cm frames; the footsteps that fell. */
function walk(stride: Stride, metres: number, walker: { grounded: boolean; running: boolean }) {
  let steps = 0
  for (let walked = 0; walked < metres - 1e-9; walked += 0.05) {
    if (advanceStride(stride, { x: stride.x + 0.05, z: stride.z }, walker)) steps++
  }
  return steps
}

test('a foot lands every stride walked on the ground, longer strides when running', () => {
  // 3.2 m: four 0.75 m strides walking, three 0.95 m strides running.
  expect(walk({ x: 0, z: 0, walked: 0 }, 3.2, { grounded: true, running: false })).toBe(4)
  expect(walk({ x: 0, z: 0, walked: 0 }, 3.2, { grounded: true, running: true })).toBe(3)
})

test('a running jump makes no footsteps, and the stride resumes where the walker lands', () => {
  const stride = { x: 0, z: 0, walked: 0 }
  expect(walk(stride, 0.5, { grounded: true, running: true })).toBe(0)
  // Three metres through the air: silence, and the air does not count toward the next step.
  expect(walk(stride, 3, { grounded: false, running: true })).toBe(0)
  expect(stride.x).toBeCloseTo(3.5)
  expect(walk(stride, 0.4, { grounded: true, running: true })).toBe(0)
  expect(walk(stride, 0.1, { grounded: true, running: true })).toBe(1)
})

test('a teleport is not a step', () => {
  const stride = { x: 0, z: 0, walked: 0.7 }
  expect(advanceStride(stride, { x: 12, z: 4 }, { grounded: true, running: false })).toBe(false)
  expect(stride).toEqual({ x: 12, z: 4, walked: 0.7 })
})

test('a slow frame is still a walk: only a move faster than anyone runs is a teleport', () => {
  // 20 fps hitch at a 6 m/s run: 0.3 m, a step. A quarter-second stall: 1.5 m, still a run.
  const stride = { x: 0, z: 0, walked: 0.7 }
  const running = { grounded: true, running: true }
  expect(advanceStride(stride, { x: 0.3, z: 0 }, running, 0.05)).toBe(true)
  stride.walked = 0
  expect(advanceStride(stride, { x: 1.8, z: 0 }, running, 0.25)).toBe(true)
  // The same 1.5 m in one 60 fps frame is a teleport.
  stride.walked = 0
  expect(advanceStride(stride, { x: 3.3, z: 0 }, running, 1 / 60)).toBe(false)
  expect(stride.walked).toBe(0)
})

// Last: it leaves this module's audio switched off for good, as it would be in such a browser.
test('a browser that refuses an audio context leaves the walk silent, without asking again', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let attempts = 0
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      AudioContext: class {
        constructor() {
          attempts++
          throw new DOMException('The number of hardware contexts provided (6) is exceeded.')
        }
      },
    },
  })
  try {
    expect(() => {
      for (let frame = 0; frame < 30; frame++) {
        playFootstep(frame % 2 === 0)
        setFanHum({ distance: 1, level: 1 })
      }
      setFanHum(null)
      stopWalkAudio()
    }).not.toThrow()
    expect(attempts).toBe(1)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
