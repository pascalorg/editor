import { afterEach, expect, test } from 'bun:test'
import { coastalProximity, WalkthroughAudio, type WalkthroughAudioFrame } from './walkthrough-audio'

class Param {
  value = 0
  ramps: { value: number; end: number }[] = []
  cancellations: number[] = []
  cancelScheduledValues(time: number) {
    this.cancellations.push(time)
    return this
  }
  setValueAtTime(value: number) {
    this.value = value
    return this
  }
  linearRampToValueAtTime(value: number, end: number) {
    this.ramps.push({ value, end })
    this.value = value
    return this
  }
}

class MockNode {
  output?: MockNode
  disconnected = false
  gain = new Param()
  frequency = new Param()
  positionX = new Param()
  positionY = new Param()
  positionZ = new Param()
  forwardX = new Param()
  forwardY = new Param()
  forwardZ = new Param()
  panningModel = ''
  distanceModel = ''
  rolloffFactor = 0
  refDistance = 0
  type = ''
  started = false
  stopped = false
  loop = false
  buffer?: AudioBuffer

  constructor(readonly kind: string) {}
  connect(target: MockNode) {
    this.output = target
  }
  disconnect() {
    this.disconnected = true
  }
  start() {
    this.started = true
  }
  stop() {
    this.stopped = true
  }
}

class MockContext {
  state = 'running'
  sampleRate = 16000
  currentTime = 3
  nodes: MockNode[] = []
  listener = new MockNode('listener')
  destination = new MockNode('destination')
  closeCount = 0

  async resume() {
    this.state = 'running'
  }
  async close() {
    this.state = 'closed'
    this.closeCount++
  }
  createBuffer(numberOfChannels: number, length: number, rate: number) {
    const data = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
    return {
      numberOfChannels,
      length,
      duration: length / rate,
      getChannelData: (i: number) => data[i],
    }
  }
  add(kind: string) {
    const node = new MockNode(kind)
    this.nodes.push(node)
    return node
  }
  createGain() {
    return this.add('gain')
  }
  createOscillator() {
    return this.add('oscillator')
  }
  createBufferSource() {
    return this.add('source')
  }
  createPanner() {
    return this.add('hrtf')
  }
  createBiquadFilter() {
    return this.add('filter')
  }
  get master() {
    return this.nodes.find((n) => n.output === this.destination)!.gain
  }
}

const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'window', original)
  else Reflect.deleteProperty(globalThis, 'window')
})

function browser(create: () => MockContext, isActive = true) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      navigator: { userActivation: { isActive } },
      AudioContext: function TestAudioContext() {
        return create()
      },
    },
  })
}

const frame: WalkthroughAudioFrame = {
  mode: 'walk',
  position: { x: 0, y: 1.65, z: 0 },
  forward: { x: 0, y: 0, z: -1 },
  enclosed: false,
}

function walk(audio: WalkthroughAudio, x: number, overrides?: Partial<WalkthroughAudioFrame>) {
  audio.update({ ...frame, position: { ...frame.position, x }, ...overrides })
}

async function setup() {
  const ctx = new MockContext()
  browser(() => ctx)
  const audio = new WalkthroughAudio()
  await audio.setEnabled(true)
  expect(audio.enabled).toBe(true)
  return { ctx, audio }
}

test('no context on construction, update, volume change, inactive gesture or repeated opt-in', async () => {
  const ctx = new MockContext()
  let calls = 0
  const create = () => {
    calls++
    return ctx
  }
  browser(create, false)
  const audio = new WalkthroughAudio()
  audio.masterVolume = 1.4
  audio.update(frame)
  await audio.setEnabled(false)
  await audio.setEnabled(true)
  expect(calls).toBe(0)
  browser(create)
  await audio.setEnabled(true)
  await audio.setEnabled(true)
  expect(calls).toBe(1)
  expect(ctx.master.value).toBe(0)
  audio.update(frame)
  expect(ctx.master.value).toBe(1)
  audio.masterVolume = 0.35
  expect(ctx.master.value).toBe(0.35)
  audio.masterVolume = Number.NaN
  expect(ctx.master.value).toBe(0)
  audio.dispose()
})

test('SSR, missing Web Audio, denied construction and denied resume stay silent and retryable', async () => {
  const audio = new WalkthroughAudio()
  Reflect.deleteProperty(globalThis, 'window')
  await audio.setEnabled(true)
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} })
  await audio.setEnabled(true)
  browser(() => {
    throw new Error('blocked')
  })
  await audio.setEnabled(true)
  const ctx = new MockContext()
  ctx.state = 'suspended'
  ctx.resume = async () => {
    throw new Error('autoplay')
  }
  browser(() => ctx)
  await audio.setEnabled(true)
  audio.update(frame)
  expect(ctx.nodes).toHaveLength(0)
  expect(ctx.closeCount).toBe(1)
  expect(audio.enabled).toBe(false)
  browser(() => new MockContext())
  await audio.setEnabled(true)
  expect(audio.enabled).toBe(true)
  audio.dispose()
})

test('a missing spatializer tears down the partially prepared audio graph', async () => {
  const ctx = new MockContext()
  ctx.createPanner = () => {
    throw new Error('unsupported spatializer')
  }
  browser(() => ctx)
  const audio = new WalkthroughAudio([{ position: frame.position, enclosed: false }])
  await audio.setEnabled(true)
  expect(ctx.nodes.some((n) => n.started)).toBe(true)
  expect(ctx.nodes.every((n) => n.disconnected && (!n.started || n.stopped))).toBe(true)
  expect(audio.enabled).toBe(false)
  expect(ctx.closeCount).toBe(1)
  audio.dispose()
})

test('a late resume cannot revive a disposed walkthrough', async () => {
  const ctx = new MockContext()
  ctx.state = 'suspended'
  let resume!: () => void
  ctx.resume = () =>
    new Promise<void>((resolve) => {
      resume = resolve
    })
  browser(() => ctx)
  const audio = new WalkthroughAudio()
  const pending = audio.setEnabled(true)
  audio.dispose()
  resume()
  await pending
  expect(ctx.closeCount).toBe(1)
  expect(ctx.nodes).toHaveLength(0)
  expect(audio.enabled).toBe(false)
})

test('a cab is as closed as a room, and a drone, an orbit and a lost pose are silent', async () => {
  const { ctx, audio } = await setup()
  const sea = ctx.nodes.find((n) => n.type === 'lowpass')!.output!.gain
  audio.update(frame)
  expect(sea.value).toBe(1)
  for (const closed of [{ enclosed: true }, { inElevator: true }, { elevatorMoving: true }]) {
    audio.update({ ...frame, ...closed })
    expect(20 * Math.log10(sea.value)).toBeCloseTo(-18, 5)
    audio.update(frame)
    expect(sea.value).toBe(1)
  }
  const { length } = sea.ramps
  audio.update(frame)
  expect(sea.ramps).toHaveLength(length)
  for (const mode of ['drone', 'orbit'] as const) {
    audio.update({ ...frame, mode })
    expect(ctx.master.value).toBe(0)
    audio.update(frame)
    expect(ctx.master.value).toBe(audio.masterVolume)
  }
  walk(audio, Number.NaN)
  expect(ctx.master.value).toBe(0)
  audio.dispose()
})

test('HRTF follows listener and the sea and water features attenuate across enclosure boundaries', async () => {
  const ctx = new MockContext()
  browser(() => ctx)
  const audio = new WalkthroughAudio([
    { position: { x: 7, y: 2, z: -9 }, enclosed: true },
    { position: { x: 14, y: 1, z: -40 }, enclosed: false },
  ])
  await audio.setEnabled(true)
  const pans = ctx.nodes.filter((n) => n.kind === 'hrtf')
  expect(pans).toHaveLength(2)
  const [fountain, pool] = pans as [MockNode, MockNode]
  expect(fountain.panningModel).toBe('HRTF')
  expect(fountain.distanceModel).toBe('inverse')
  expect(fountain.rolloffFactor).toBeGreaterThan(0)
  expect([fountain.positionX.value, fountain.positionY.value, fountain.positionZ.value]).toEqual([
    7, 2, -9,
  ])
  const filter = ctx.nodes.find((n) => n.type === 'lowpass')!
  const sea = filter.output!.gain
  walk(audio, 0)
  const open = sea.value
  const cutoff = filter.frequency.value
  const distant = fountain.output!.gain.value
  const near = pool.output!.gain.value
  ctx.currentTime = 9
  walk(audio, 9, { enclosed: true, forward: { x: 1, y: 0, z: 0 } })
  expect(ctx.listener.positionX.value).toBe(9)
  expect(ctx.listener.forwardX.value).toBe(1)
  expect(20 * Math.log10(sea.value / open)).toBeCloseTo(-18, 5)
  expect(filter.frequency.value).toBeLessThan(cutoff)
  expect(filter.frequency.ramps.at(-1)?.end).toBe(9.3)
  expect(sea.ramps.at(-1)?.end).toBe(9.3)
  expect(fountain.output!.gain.value).toBe(near)
  expect(pool.output!.gain.value).toBe(distant)
  expect(pool.output!.gain.ramps.at(-1)?.end).toBe(9.3)
  audio.update(frame)
  expect(sea.value).toBe(open)
  expect(filter.frequency.value).toBe(cutoff)
  audio.dispose()
  expect(ctx.nodes.every((n) => n.disconnected)).toBe(true)
})

test('transit hum follows movement only', async () => {
  const { ctx, audio } = await setup()
  const hum = ctx.nodes.find((n) => n.kind === 'oscillator' && n.frequency.value > 20)!.output!.gain
  walk(audio, 0, { inElevator: true })
  expect(hum.value).toBe(0)
  walk(audio, 1, { elevatorMoving: true })
  expect(hum.value).toBeGreaterThan(0)
  walk(audio, 2, { inElevator: true })
  expect(hum.value).toBe(0)
  audio.dispose()
})

test('disable releases every voice, final disposal is irreversible', async () => {
  const { ctx, audio } = await setup()
  walk(audio, 0)
  await audio.setEnabled(false)
  expect(ctx.nodes.every((n) => n.disconnected && (!n.started || n.stopped))).toBe(true)
  expect(ctx.closeCount).toBe(1)
  const next = new MockContext()
  browser(() => next)
  await audio.setEnabled(true)
  expect(audio.enabled).toBe(true)
  audio.dispose()
  audio.dispose()
  await audio.setEnabled(true)
  walk(audio, 4)
  expect(next.closeCount).toBe(1)
  expect(audio.enabled).toBe(false)
})

test('sea level, inland distance and dry sites control the coastal bed independently of room damping', async () => {
  const coast = coastalProximity({
    visible: true,
    polygon: {
      points: [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
      ],
    },
    water: { extent: 'coast', shoreDirection: 'north', levelM: 1, shoreOffsetM: 10 },
  } as Parameters<typeof coastalProximity>[0])
  const atShore = { x: 0, y: 1, z: -10 }
  expect(coast(atShore)).toBe(1)
  expect(coast({ x: 0, y: 1, z: 45 })).toBeCloseTo(0.5, 6)
  expect(coast({ x: 0, y: 56, z: -10 })).toBeCloseTo(0.5, 6)
  expect(coastalProximity()(atShore)).toBe(0)
  const { ctx, audio } = await setup()
  const proximity = ctx.nodes.find((n) => n.type === 'lowpass')!.output!.output!.gain
  walk(audio, 0, { coastalProximity: 0 })
  expect(proximity.value).toBe(0)
  walk(audio, 1, { coastalProximity: 0.5 })
  expect(proximity.value).toBe(0.5)
  audio.dispose()
})
