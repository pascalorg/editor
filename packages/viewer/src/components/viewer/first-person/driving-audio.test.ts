import { afterEach, beforeEach, expect, test } from 'bun:test'
import { useAudioSettings } from '../../../sfx/audio-settings'
import { createEvAudio } from './driving-audio'

class Param {
  constructor(public value: number) {}
  setTargetAtTime(value: number) {
    this.value = value
  }
  setValueAtTime(value: number) {
    this.value = value
  }
  exponentialRampToValueAtTime() {}
}

const nodes: Sound[] = []
class Sound {
  gain: Param
  frequency: Param
  output?: unknown
  started = false
  constructor(_: unknown, options: { gain?: number; frequency?: number } = {}) {
    this.gain = new Param(options.gain ?? 1)
    this.frequency = new Param(options.frequency ?? 0)
    nodes.push(this)
  }
  connect<Target>(target: Target) {
    this.output = target
    return target
  }
  start() {
    this.started = true
  }
}
const speakers = {}
class Context {
  sampleRate = 100
  currentTime = 0
  destination = speakers
  createBuffer = () => ({ getChannelData: () => new Float32Array(100) })
  resume = async () => {}
  close = async () => {}
}

/** How loud each thing that sounds reaches the speakers: the gains on its way there. */
function loudness(from = nodes) {
  return from
    .filter((node) => node.started)
    .map((source) => {
      let gain = 1
      for (let at = source.output; at !== speakers; at = (at as Sound).output)
        gain *= (at as Sound).gain.value
      return gain
    })
}

const names = ['AudioContext', 'GainNode', 'OscillatorNode', 'AudioBufferSourceNode']
names.push('BiquadFilterNode')
const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
beforeEach(() => {
  nodes.length = 0
  for (const name of names)
    Object.assign(globalThis, { [name]: name === 'AudioContext' ? Context : Sound })
  useAudioSettings.setState({ muted: false, masterVolume: 100, sfxVolume: 100 })
})
afterEach(() => {
  useAudioSettings.setState(useAudioSettings.getInitialState(), true)
  for (const [i, name] of names.entries()) {
    const descriptor = originals[i]
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
})

/** The motor at speed, and the door over it. */
function driveOff() {
  const audio = createEvAudio()
  audio.update(20, 1, true)
  const before = nodes.length
  audio.latch()
  return { audio, motor: nodes.slice(0, before), door: nodes.slice(before) }
}

test('mute silences the motor and the door, and lets them be heard again', () => {
  const { audio, motor, door } = driveOff()
  expect(loudness(motor)).toHaveLength(4)
  expect(loudness(door)).toHaveLength(3)
  for (const part of [motor, door]) expect(Math.min(...loudness(part))).toBeGreaterThan(0)
  useAudioSettings.getState().setMuted(true)
  for (const part of [motor, door]) expect(Math.max(...loudness(part))).toBe(0)
  // What starts while it is muted is not heard either.
  audio.update(30, 1, true)
  audio.latch()
  expect(Math.max(...loudness())).toBe(0)
  useAudioSettings.getState().setMuted(false)
  expect(Math.min(...loudness())).toBeGreaterThan(0)
  audio.dispose()
})

test('the two volumes scale the motor and the door alike', () => {
  const { audio } = driveOff()
  const full = loudness()
  useAudioSettings.setState({ masterVolume: 50, sfxVolume: 40 })
  for (const [i, level] of loudness().entries()) expect(level).toBeCloseTo(full[i]! * 0.2, 6)
  audio.dispose()
})

test('a drive that starts muted is silent from the first sample', () => {
  useAudioSettings.setState({ muted: true })
  const { audio } = driveOff()
  expect(Math.max(...loudness())).toBe(0)
  audio.dispose()
})

test('a hidden page hears nothing, and a car that is left listens to no settings', () => {
  const { audio } = driveOff()
  audio.hide(true)
  expect(Math.max(...loudness())).toBe(0)
  audio.hide(false)
  expect(Math.min(...loudness())).toBeGreaterThan(0)
  audio.dispose()
  useAudioSettings.setState({ masterVolume: 90 })
  expect(Math.max(...loudness())).toBe(0)
})
