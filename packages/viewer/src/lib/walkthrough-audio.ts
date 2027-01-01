import type { SiteNode } from '@pascal-app/core'

type Point = { x: number; y: number; z: number }

// Build the shore approximation only when site data changes. The horizon shader can
// bend the actual shore with terrain, so fade gradually over tens of metres.
export function coastalProximity(site?: SiteNode) {
  const water = site?.water
  const extent = water?.extent ?? (water?.polygon ? 'polygon' : 'coast')
  if (
    !site ||
    !water ||
    site.visible === false ||
    !['coast', 'island', 'horizon', 'bay', 'peninsula'].includes(extent)
  )
    return () => 0
  const directions = [
    'north',
    'northeast',
    'east',
    'southeast',
    'south',
    'southwest',
    'west',
    'northwest',
  ]
  const degrees =
    water.azimuthDeg ?? (water.shoreDirection ? directions.indexOf(water.shoreDirection) * 45 : 180)
  const angle = (degrees * Math.PI) / 180
  const dx = Math.sin(angle),
    dz = -Math.cos(angle)
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity,
    edge = -Infinity
  for (const [x, z] of site.polygon.points) {
    minX = Math.min(minX, x)
    minZ = Math.min(minZ, z)
    maxX = Math.max(maxX, x)
    maxZ = Math.max(maxZ, z)
    edge = Math.max(edge, x * dx + z * dz)
  }
  const cx = (minX + maxX) / 2,
    cz = (minZ + maxZ) / 2
  const shore = water.shoreOffsetM == null ? edge + 24 : cx * dx + cz * dz + water.shoreOffsetM
  const island = extent === 'island' || extent === 'horizon'
  return (position: Point) => {
    const inland = island
      ? Math.min(position.x - minX, maxX - position.x, position.z - minZ, maxZ - position.z)
      : shore - position.x * dx - position.z * dz
    const distance = Math.hypot(Math.max(0, inland), position.y - water.levelM)
    return 1 / (1 + (distance / 55) ** 2)
  }
}

export type WalkthroughAudioFrame = {
  mode: 'walk' | 'orbit' | 'drone'
  position: Point
  forward: Point
  /** In a room: what sounds outside is heard through its walls. */
  enclosed: boolean
  inElevator?: boolean
  elevatorMoving?: boolean
  coastalProximity?: number
}

export type WaterFeature = { position: Point; enclosed: boolean }

const TAU = Math.PI * 2
const THROUGH_WALL = 10 ** (-18 / 20)
const noise = () => Math.random() * 2 - 1

function buffer(ctx: BaseAudioContext, seconds: number, channels = 1) {
  return ctx.createBuffer(channels, Math.round(ctx.sampleRate * seconds), ctx.sampleRate)
}

function waterBuffer(ctx: BaseAudioContext, coast: boolean) {
  const result = buffer(ctx, coast ? 6 : 3, coast ? 2 : 1)
  const rate = ctx.sampleRate
  const slow = 1 - Math.exp((-TAU * 80) / rate)
  const fast = 1 - Math.exp((-TAU * (coast ? 860 : 4100)) / rate)
  const overlap = Math.round(rate * 0.1)
  for (let channel = 0; channel < result.numberOfChannels; channel++) {
    const samples = result.getChannelData(channel)
    let brown = 0
    let ripple = 0
    let drop = 0
    let frequency = 0
    let phase = 0
    for (let i = 0; i < samples.length + overlap; i++) {
      const white = noise()
      brown += (white - brown) * slow
      ripple += (white - ripple) * fast
      let value = brown * 0.68 + ripple * 0.18
      if (!coast) {
        if (Math.random() * rate < 36) {
          frequency = 640 + 2250 * Math.random()
          drop = 0.045
          phase = 0
        }
        phase += (TAU * frequency) / rate
        frequency *= 1 + 9 / rate
        drop *= 1 - 88 / rate
        value = (ripple - brown) * 0.28 + drop * Math.sin(phase)
      }
      // Continue the filter histories across the loop seam.
      const j = i - samples.length
      if (j < 0) samples[i] = value
      else samples[j] = value + (samples[j]! - value) * (j / overlap)
    }
  }
  return result
}

function fade(param: AudioParam, value: number, now: number, seconds = 0.3) {
  const current = param.value
  param.cancelScheduledValues(now)
  param.setValueAtTime(current, now)
  param.linearRampToValueAtTime(value, now + seconds)
}

function valid(point: Point) {
  return Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z)
}

class WalkMix {
  private readonly nodes: AudioNode[] = []
  private readonly sources = new Set<AudioScheduledSourceNode>()
  private readonly water: { gain: GainNode; enclosed: boolean }[] = []
  private readonly master: GainNode
  private readonly sea: GainNode
  private readonly proximity: GainNode
  private readonly filter: BiquadFilterNode
  private readonly hum: GainNode
  /** Undefined while nothing is heard. */
  private inside?: boolean
  private riding = false

  constructor(private readonly ctx: BaseAudioContext) {
    this.master = this.gain(0, ctx.destination)
    this.proximity = this.gain(0, this.master)
    this.sea = this.gain(1, this.proximity)
    this.filter = this.track(ctx.createBiquadFilter())
    this.filter.type = 'lowpass'
    this.filter.connect(this.sea)
    this.hum = this.gain(0, this.master)
  }

  private track<T extends AudioNode>(node: T): T {
    this.nodes.push(node)
    return node
  }

  private gain(level: number, target: AudioNode) {
    const gain = this.track(this.ctx.createGain())
    gain.gain.value = level
    gain.connect(target)
    return gain
  }

  private sine(hz: number, target: AudioNode) {
    const osc = this.ctx.createOscillator()
    osc.frequency.value = hz
    osc.connect(target)
    osc.start()
    this.sources.add(osc)
  }

  private loop(audio: AudioBuffer, target: AudioNode) {
    const source = this.ctx.createBufferSource()
    source.buffer = audio
    source.loop = true
    source.connect(target)
    source.start(0, Math.random() * audio.duration)
    this.sources.add(source)
  }

  prepare(features: readonly WaterFeature[]) {
    const ctx = this.ctx
    this.sine(73, this.hum)
    const swell = this.gain(0.75, this.filter)
    const depth = this.track(ctx.createGain())
    depth.gain.value = 0.29
    depth.connect(swell.gain)
    this.sine(0.135, depth)
    this.loop(waterBuffer(ctx, true), swell)

    if (!features.length) return
    const shimmer = waterBuffer(ctx, false)
    for (const { position, enclosed } of features) {
      if (!valid(position)) continue
      const pan = this.track(ctx.createPanner())
      pan.panningModel = 'HRTF'
      pan.distanceModel = 'inverse'
      pan.refDistance = 2
      pan.rolloffFactor = 1.15
      pan.positionX.value = position.x
      pan.positionY.value = position.y
      pan.positionZ.value = position.z
      const gain = this.gain(0, this.master)
      pan.connect(gain)
      this.loop(shimmer, pan)
      this.water.push({ gain, enclosed })
    }
  }

  private setInside(inside: boolean, now: number) {
    const seconds = this.inside === undefined ? 0.015 : 0.3
    fade(this.sea.gain, inside ? THROUGH_WALL : 1, now, seconds)
    fade(this.filter.frequency, inside ? 480 : 3800, now, seconds)
    for (const { gain, enclosed } of this.water) {
      fade(gain.gain, 0.48 * (inside === enclosed ? 1 : THROUGH_WALL), now, seconds)
    }
    this.inside = inside
  }

  volume(value: number) {
    if (this.inside !== undefined) fade(this.master.gain, value, this.ctx.currentTime, 0.025)
  }

  pause() {
    if (this.inside === undefined) return
    const now = this.ctx.currentTime
    for (const param of [this.master.gain, this.hum.gain]) {
      param.cancelScheduledValues(now)
      param.setValueAtTime(0, now)
    }
    this.inside = undefined
    this.riding = false
  }

  update(frame: WalkthroughAudioFrame, volume: number) {
    const { position, forward } = frame
    if (frame.mode !== 'walk' || !valid(position) || !valid(forward)) {
      this.pause()
      return
    }
    if (this.water.length) {
      const ear = this.ctx.listener
      ear.positionX.value = position.x
      ear.positionY.value = position.y
      ear.positionZ.value = position.z
      ear.forwardX.value = forward.x
      ear.forwardY.value = forward.y
      ear.forwardZ.value = forward.z
    }
    const proximity = frame.coastalProximity ?? 1
    if (this.proximity.gain.value !== proximity) this.proximity.gain.value = proximity
    const inside = frame.enclosed || !!frame.inElevator || !!frame.elevatorMoving
    if (inside !== this.inside) {
      if (this.inside === undefined) fade(this.master.gain, volume, this.ctx.currentTime, 0.025)
      this.setInside(inside, this.ctx.currentTime)
    }
    if (!!frame.elevatorMoving !== this.riding) {
      this.riding = !!frame.elevatorMoving
      fade(this.hum.gain, this.riding ? 0.018 : 0, this.ctx.currentTime, 0.12)
    }
  }

  dispose() {
    for (const source of this.sources) {
      source.stop()
      source.disconnect()
    }
    this.sources.clear()
    for (const node of this.nodes) node.disconnect()
  }
}

/** One owner per walkthrough. Only call setEnabled(true) from a user gesture. */
export class WalkthroughAudio {
  private context?: AudioContext
  private mix?: WalkMix
  private disposed = false
  private level = 0.65

  constructor(private readonly features: readonly WaterFeature[] = []) {}

  get enabled() {
    return !!this.mix && this.context?.state === 'running'
  }

  /** Linear gain in [0, 1]. */
  get masterVolume() {
    return this.level
  }

  set masterVolume(value: number) {
    const next = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
    if (this.level === next) return
    this.level = next
    this.mix?.volume(next)
  }

  async setEnabled(enabled: boolean) {
    if (!enabled) {
      this.release()
      return
    }
    if (this.disposed || this.enabled || typeof window === 'undefined') return
    let ctx: AudioContext | undefined
    try {
      if (!window.AudioContext || window.navigator.userActivation?.isActive === false) return
      ctx = this.context ?? new window.AudioContext()
      this.context = ctx
      if (ctx.state !== 'running') await ctx.resume()
      if (ctx !== this.context || this.mix) return
      if (ctx.state !== 'running') {
        this.release()
        return
      }
      this.mix = new WalkMix(ctx)
      this.mix.prepare(this.features)
    } catch {
      if (this.context === ctx) this.release()
    }
  }

  update(frame: WalkthroughAudioFrame) {
    if (this.enabled) this.mix?.update(frame, this.level)
    else this.mix?.pause()
  }

  private release() {
    const ctx = this.context
    this.context = undefined
    this.mix?.dispose()
    this.mix = undefined
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {})
  }

  dispose() {
    this.disposed = true
    this.release()
  }
}
