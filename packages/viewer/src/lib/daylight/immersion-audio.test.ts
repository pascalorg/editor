import { afterEach, beforeEach, expect, test } from 'bun:test'
import { useAudioSettings } from '../../sfx/audio-settings'
import {
  BED_CUTOFF,
  BED_PEAK,
  createImmersionAudio,
  EARTH_PEAK,
  immersionAudio,
  immersionLevels,
  type Thunder,
  thunderPlan,
} from './immersion-audio'

class Param {
  calls: [string, number, number][] = []
  constructor(public value = 0) {}
  private log(kind: string, value: number, at: number) {
    this.calls.push([kind, value, at])
    this.value = value
  }
  setValueAtTime = (value: number, at: number) => this.log('set', value, at)
  setTargetAtTime = (value: number, at: number) => this.log('target', value, at)
  exponentialRampToValueAtTime = (value: number, at: number) => this.log('ramp', value, at)
}
class FakeNode {
  gain = new Param(1)
  frequency = new Param(440)
  Q = new Param(1)
  pan = new Param()
  playbackRate = new Param(1)
  type = ''
  loop = false
  buffer: unknown = null
  onended: (() => void) | null = null
  connected = false
  started = false
  stopped = false
  /** When it was asked to begin and to end. */
  from: number | undefined
  until: number | undefined
  constructor(readonly kind: string) {}
  connect() {
    this.connected = true
  }
  disconnect() {
    this.connected = false
  }
  start(at?: number) {
    this.started = true
    this.from = at
  }
  stop(at?: number) {
    this.stopped = true
    this.until = at
  }
}
let contexts: FakeContext[] = []
class FakeContext {
  state = 'running'
  currentTime = 0
  sampleRate = 8000
  destination = {}
  nodes: FakeNode[] = []
  closed = 0
  constructor() {
    contexts.push(this)
  }
  private make(kind: string) {
    const node = new FakeNode(kind)
    this.nodes.push(node)
    return node
  }
  createGain = () => this.make('gain')
  createBiquadFilter = () => this.make('filter')
  createBufferSource = () => this.make('source')
  createOscillator = () => this.make('tone')
  createStereoPanner: (() => FakeNode) | undefined = () => this.make('panner')
  createBuffer = (_: number, length: number) => {
    const samples = new Float32Array(length)
    return { getChannelData: () => samples }
  }
  suspend = async () => {
    this.state = 'suspended'
  }
  resume = async () => {
    this.state = 'running'
  }
  close = async () => {
    this.state = 'closed'
    this.closed += 1
  }
}

type Listener = () => void
function page(withAudio = true) {
  const listeners = new Map<string, Set<Listener>>()
  const document = { hidden: false, listeners: new Set<Listener>() }
  const activation = { hasBeenActive: false }
  const fake = {
    ...(withAudio ? { AudioContext: FakeContext } : {}),
    navigator: { userActivation: activation },
    addEventListener: (type: string, listener: Listener) =>
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)),
    removeEventListener: (type: string, listener: Listener) =>
      listeners.get(type)?.delete(listener),
    document: Object.assign(document, {
      addEventListener: (_: string, listener: Listener) => document.listeners.add(listener),
      removeEventListener: (_: string, listener: Listener) => document.listeners.delete(listener),
    }),
  }
  Object.assign(globalThis, { window: fake })
  return {
    document,
    listening: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
    gesture(type: string, activates = true) {
      if (activates) activation.hasBeenActive = true
      for (const listener of [...(listeners.get(type) ?? [])]) listener()
    },
  }
}
const DRY = { submerged: false, depth: 0 }
const dive = (depth: number) => ({ submerged: true, depth })
const VOLUME = 0.35

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const settings = useAudioSettings.getState()
beforeEach(() => {
  contexts = []
  useAudioSettings.setState({ muted: false, masterVolume: 70, sfxVolume: 50 })
})
afterEach(() => {
  useAudioSettings.setState(settings)
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

/** The looping beds, by what they were last asked: the water's cutoff starts at 220, the earth's at 95. */
function beds(ctx: FakeContext) {
  const [master, water, , waterLow, , earth] = ctx.nodes
  return {
    volume: master!.gain.value,
    water: water!.gain.value,
    cutoff: waterLow!.frequency.value,
    earth: earth!.gain.value,
  }
}
const sweeps = (ctx: FakeContext) =>
  ctx.nodes
    .filter(({ type }) => type === 'bandpass')
    .map(({ frequency }) => frequency.calls.map(([, hertz]) => hertz))

test('the beds stay under their ceilings, and the water’s closes in with depth', () => {
  expect(immersionLevels(DRY, 0)).toMatchObject({ bed: 0, earth: 0 })
  const depths = [0, 1, 4, 12, 60].map((depth) => immersionLevels(dive(depth), 1))
  for (let i = 1; i < depths.length; i++) {
    expect(depths[i]!.bed).toBeGreaterThanOrEqual(depths[i - 1]!.bed)
    expect(depths[i]!.cutoff).toBeLessThanOrEqual(depths[i - 1]!.cutoff)
  }
  expect(depths[0]!.cutoff).toBe(BED_CUTOFF[0])
  expect(depths[4]!.cutoff).toBe(BED_CUTOFF[1])
  for (const { bed, earth } of depths) {
    expect(bed).toBeLessThanOrEqual(BED_PEAK)
    // Water is not earth: the pressure of the ground never sounds in it.
    expect(earth).toBe(0)
  }
  expect(immersionLevels(DRY, 1).earth).toBe(EARTH_PEAK)
  expect(immersionLevels(DRY, 7).earth).toBe(EARTH_PEAK)
  expect(BED_PEAK).toBeLessThanOrEqual(0.14)
  expect(EARTH_PEAK).toBeLessThanOrEqual(0.08)
})

test('a dive plunges once, holds its bed, and comes out with a shush', () => {
  const tab = page()
  const audio = createImmersionAudio()
  tab.gesture('pointerdown')
  audio.update(DRY, 0)
  // Nothing is made until there is something to hear.
  expect(contexts).toHaveLength(0)
  audio.update(dive(0.5), 0)
  const ctx = contexts[0]!
  expect(sweeps(ctx)).toEqual([[1600, 180]])
  expect(ctx.nodes.filter(({ kind }) => kind === 'tone')).toHaveLength(3)
  expect(beds(ctx).volume).toBeCloseTo(VOLUME)
  const shallow = beds(ctx)
  expect(shallow.water).toBeGreaterThan(0)
  for (let i = 0; i < 5; i++) audio.update(dive(14), 0)
  expect(sweeps(ctx)).toHaveLength(1)
  expect(beds(ctx).water).toBeCloseTo(BED_PEAK)
  expect(beds(ctx).cutoff).toBe(BED_CUTOFF[1])
  // Still water schedules nothing more, frame after frame.
  const scheduled = () => ctx.nodes.reduce((sum, { gain }) => sum + gain.calls.length, 0)
  const before = scheduled()
  for (let i = 0; i < 60; i++) audio.update(dive(14), 0)
  expect(scheduled()).toBe(before)

  audio.update(DRY, 0)
  expect(sweeps(ctx)[1]).toEqual([220, 1500])
  expect(beds(ctx).water).toBe(0)
  // A finished splash lets go of its nodes.
  const splash = ctx.nodes.filter(({ stopped }) => stopped)
  expect(splash).toHaveLength(5)
  for (const node of splash) node.onended?.()
  expect(splash.some(({ connected }) => connected)).toBe(false)
  // Silent for long enough, the hardware sleeps, and the next dive wakes it.
  audio.update(DRY, 0)
  ctx.currentTime = 5
  audio.update(DRY, 0)
  expect(ctx.state).toBe('suspended')
  audio.update(dive(1), 0)
  expect(ctx.state).toBe('running')
  expect(contexts).toHaveLength(1)
  audio.dispose()
})

test('going into the earth and back only swells and sinks its pressure', () => {
  const tab = page()
  const audio = createImmersionAudio()
  tab.gesture('keydown')
  for (const earth of [0, 0.25, 0.5, 1]) audio.update(DRY, earth)
  const ctx = contexts[0]!
  expect(beds(ctx).earth).toBeCloseTo(EARTH_PEAK)
  expect(beds(ctx).water).toBe(0)
  expect(sweeps(ctx)).toHaveLength(0)
  for (const earth of [0.5, 0]) audio.update(DRY, earth)
  expect(beds(ctx).earth).toBe(0)
  expect(sweeps(ctx)).toHaveLength(0)
  audio.dispose()
})

test('nothing sounds before a gesture that lets it, and a dive made before then does not splash late', () => {
  const tab = page()
  const audio = createImmersionAudio()
  expect(tab.listening()).toBe(3)
  audio.update(DRY, 0)
  audio.update(dive(2), 0)
  // A wheel turn does not activate a page: making a context there logs the browser's autoplay error.
  tab.gesture('wheel', false)
  audio.update(dive(2), 0)
  expect(contexts).toHaveLength(0)
  expect(tab.listening()).toBe(3)
  tab.gesture('wheel')
  expect(tab.listening()).toBe(0)
  audio.update(dive(2), 0)
  expect(sweeps(contexts[0]!)).toHaveLength(0)
  expect(beds(contexts[0]!).water).toBeGreaterThan(0)
  audio.dispose()
})

test('muted, or without Web Audio or a page, it does nothing and does not throw', () => {
  const tab = page()
  useAudioSettings.setState({ muted: true })
  const audio = createImmersionAudio()
  tab.gesture('pointerdown')
  audio.update(DRY, 0)
  audio.update(dive(3), 0)
  expect(contexts).toHaveLength(0)
  // Unmuted under water, the bed comes up; muted again it goes, and the other tab's volume holds.
  useAudioSettings.setState({ muted: false })
  audio.update(dive(3), 0)
  expect(beds(contexts[0]!).volume).toBeCloseTo(VOLUME)
  useAudioSettings.setState({ muted: true })
  audio.update(dive(3), 0)
  expect(beds(contexts[0]!).volume).toBe(0)
  audio.dispose()

  const silent = page(false)
  const none = createImmersionAudio()
  expect(silent.listening()).toBe(0)
  silent.gesture('pointerdown')
  none.update(dive(3), 1)
  none.dispose()
  Reflect.deleteProperty(globalThis, 'window')
  const server = createImmersionAudio()
  server.update(dive(3), 1)
  server.dispose()
  expect(contexts).toHaveLength(1)
})

test('a hidden tab falls silent, and disposing stops, unplugs, closes and stops listening, once', () => {
  const tab = page()
  const audio = createImmersionAudio()
  tab.gesture('pointerdown')
  audio.update(DRY, 0)
  audio.update(dive(3), 0)
  const ctx = contexts[0]!
  tab.document.hidden = true
  for (const listener of tab.document.listeners) listener()
  expect(ctx.state).toBe('suspended')
  audio.dispose()
  audio.dispose()
  const started = ctx.nodes.filter((node) => node.started)
  expect(started).toHaveLength(6)
  expect(started.every(({ stopped }) => stopped)).toBe(true)
  expect(ctx.nodes.some(({ connected }) => connected)).toBe(false)
  expect(ctx.closed).toBe(1)
  expect(tab.document.listeners.size).toBe(0)
  audio.update(dive(3), 0)
  expect(contexts).toHaveLength(1)

  // Left before any gesture, it leaves no listener either.
  const early = page()
  createImmersionAudio().dispose()
  expect(early.listening()).toBe(0)
  expect(early.document.listeners.size).toBe(0)
})

const strike = (distanceM: number, more: Partial<Thunder> = {}): Thunder => ({
  distanceM,
  azimuthRad: 0,
  intensity: 1,
  kind: 'ground',
  ...more,
})

test('thunder is as late as sound is slow, and loses its crack and its highs on the way', () => {
  for (const kind of ['ground', 'crawler', 'sheet'] as const)
    for (const [distance, near] of [
      [320, true],
      [599, true],
      [600, false],
      [1100, false],
      [1800, false],
    ] as const) {
      const plan = thunderPlan(strike(distance, { kind }), () => 0.5)
      expect(plan.delay).toBeCloseTo(distance / 343, 6)
      expect(plan.crack.length > 0).toBe(near)
      expect(plan.seconds).toBeGreaterThanOrEqual(near ? 4 : 5)
      expect(plan.seconds).toBeLessThanOrEqual(near ? 6 : 8)
      if (!near) expect(plan.cutoff).toBeLessThanOrEqual(160)
      // Reflections come after the clap, one after the other, and are over before it is.
      const times = [plan.attack, ...plan.echoes.map(({ at }) => at), plan.seconds]
      expect(times).toEqual([...times].sort((a, b) => a - b))
    }
  const levels = [320, 590, 1100, 1800].map((distance) => thunderPlan(strike(distance)).level)
  expect(levels).toEqual([...levels].sort((a, b) => b - a))
  expect(levels[3]).toBeGreaterThan(0.2)
})

test('a strike is heard on its side once its sound arrives, then lets go of all it used', () => {
  const tab = page()
  const audio = createImmersionAudio()
  expect(immersionAudio()).toBe(audio)
  tab.gesture('pointerdown')
  audio.update(DRY, 0)
  expect(audio.triggerThunder(strike(343, { azimuthRad: Math.PI / 2 }))).toBe(true)
  const ctx = contexts[0]!
  // The volume and the two beds, which are silent.
  const thunder = ctx.nodes.slice(9)
  const sources = thunder.filter(({ started }) => started)
  expect(sources.map(({ kind }) => kind).sort()).toEqual(['source', 'source', 'tone'])
  for (const { from, until } of sources) {
    expect(from).toBeCloseTo(1, 6)
    expect(until).toBeLessThanOrEqual(7)
  }
  // Turning towards it brings it to the middle, and past it to the other side.
  const panner = thunder.find(({ kind }) => kind === 'panner')!
  expect(panner.pan.value).toBeCloseTo(0.85, 6)
  audio.face(Math.PI / 2)
  expect(panner.pan.value).toBeCloseTo(0, 6)
  audio.face(Math.PI)
  expect(panner.pan.value).toBeCloseTo(-0.85, 6)

  // On its way it keeps the sound card awake, and once it has rolled off it does not.
  for (const at of [0.2, 0.9, 3, 4.5]) {
    ctx.currentTime = at
    audio.update(DRY, 0)
    expect(ctx.state).toBe('running')
  }
  for (const { onended } of sources) onended?.()
  expect(thunder.some(({ connected }) => connected)).toBe(false)
  for (const at of [8, 11]) {
    ctx.currentTime = at
    audio.update(DRY, 0)
  }
  expect(ctx.state).toBe('suspended')

  // Far off there is only the rumble and a weaker boom, and a browser without panning still plays it.
  ctx.createStereoPanner = undefined
  const before = ctx.nodes.length
  expect(audio.triggerThunder(strike(1700, { kind: 'sheet' }))).toBe(true)
  expect(ctx.state).toBe('running')
  const far = ctx.nodes.slice(before)
  expect(far.filter(({ kind }) => kind === 'source')).toHaveLength(1)
  for (const { type, frequency } of far)
    if (type === 'lowpass') expect(frequency.value).toBeLessThanOrEqual(160)
  audio.dispose()
  expect(ctx.nodes.some(({ connected }) => connected)).toBe(false)
  expect(immersionAudio()).toBeNull()
})

test('a viewer that leaves does not take the thunder of the one that replaced it', () => {
  page()
  const [old, next] = [createImmersionAudio(), createImmersionAudio()]
  old.dispose()
  expect(immersionAudio()).toBe(next)
  next.dispose()
  expect(immersionAudio()).toBeNull()
})

test('thunder that may not sound is dropped, not kept for later', () => {
  const tab = page()
  const audio = createImmersionAudio()
  expect(audio.triggerThunder(strike(900))).toBe(false)
  tab.gesture('pointerdown')
  useAudioSettings.setState({ muted: true })
  expect(audio.triggerThunder(strike(900))).toBe(false)
  useAudioSettings.setState({ muted: false })
  tab.document.hidden = true
  expect(audio.triggerThunder(strike(900))).toBe(false)
  expect(contexts).toHaveLength(0)
  audio.dispose()

  page(false)
  const none = createImmersionAudio()
  expect(none.triggerThunder(strike(900))).toBe(false)
  none.dispose()
  Reflect.deleteProperty(globalThis, 'window')
  const server = createImmersionAudio()
  expect(server.triggerThunder(strike(900))).toBe(false)
  server.face(1)
  server.dispose()
})
