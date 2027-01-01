import { useAudioSettings } from '../../sfx/audio-settings'

/**
 * What going under sounds like, synthesised: a plunge and its bubbles, then the low bed of being
 * under water; the shush of coming out; the dull pressure of standing in the earth; and the thunder
 * of a storm. Nothing is loaded, and nothing is created before a gesture of the person's and a first
 * dive or thunder.
 */

/** The bed's loudest, in deep water, before the person's own volume. */
export const BED_PEAK = 0.14
/** The earth's, all the way in. */
export const EARTH_PEAK = 0.08
/** The bed closes in with depth: its cutoff in hertz at the surface, and from {@link DEEP_M} down. */
export const BED_CUTOFF = [220, 140] as const
const DEEP_M = 12
/** Silence this long puts the audio hardware to sleep. */
const IDLE_SECONDS = 2
/** How far to a side a strike beside the person sounds. */
const PAN_WIDTH = 0.85
/** Gains of the layers of thunder, which set their filtered noise level with each other. */
const CRACK = 0.62
const BOOM = 0.4
const ROLL = 2.6
const GESTURES = ['pointerdown', 'keydown', 'wheel'] as const
const LISTENING = { capture: true, passive: true } as const

/** The level and cutoff of each bed for where the eye is. `earth` is the dry crossing, 0 to 1. */
export function immersionLevels(dive: { submerged: boolean; depth: number }, earth: number) {
  const deep = Math.min(1, Math.max(0, dive.depth) / DEEP_M)
  return {
    bed: dive.submerged ? BED_PEAK * (0.5 + 0.5 * deep) : 0,
    cutoff: BED_CUTOFF[0] + (BED_CUTOFF[1] - BED_CUTOFF[0]) * deep,
    earth: dive.submerged ? 0 : EARTH_PEAK * Math.min(1, Math.max(0, earth)),
  }
}

/** Metres a second. */
export const SPEED_OF_SOUND = 343
/** Nearer than this a strike cracks and is felt. Beyond, only its rumble is left. */
export const CLOSE_STRIKE_M = 600

export type Thunder = {
  distanceM: number
  /** Compass angle of the strike in the world: 0 towards -Z, and clockwise from above. */
  azimuthRad: number
  /** 0 to 1. */
  intensity: number
  kind: 'sheet' | 'crawler' | 'ground'
}

/** The layers of one clap. Every `at` counts in seconds from the flash. */
export function thunderPlan(thunder: Thunder, random: () => number = Math.random) {
  const distance = Math.max(1, thunder.distanceM)
  const delay = distance / SPEED_OF_SOUND
  const close = Math.min(1, Math.max(0, 1 - (distance - 250) / (CLOSE_STRIKE_M - 250)))
  const far = Math.min(1, Math.max(0, (distance - CLOSE_STRIKE_M) / 1200))
  const near = distance < CLOSE_STRIKE_M
  const level =
    Math.min(1, Math.max(0, thunder.intensity)) * (0.85 - 0.45 * far) * (0.8 + 0.2 * close)
  const seconds = near ? 4 + 2 * random() : 5 + 1.5 * far + 1.5 * random()
  // A channel in the clouds is long and lies across: it rolls in, where a stroke to the ground hits.
  const attack = near ? 0.03 : thunder.kind === 'ground' ? 0.12 + 0.2 * far : 0.35 + 0.4 * far
  const count = near ? 4 : 6
  const echoes = Array.from({ length: count }, (_, i) => ({
    at: attack + ((i + 0.35 + 0.5 * random()) / count) * (seconds - 1.4),
    level: level * (0.95 - 0.13 * i) * (0.55 + 0.45 * random()),
  }))
  return {
    delay,
    seconds,
    level,
    attack,
    echoes,
    /** Low-pass of the roll in hertz: air takes the highs first. */
    cutoff: near ? 240 + 380 * close : 160 - 60 * far,
    /** The tearing of a close channel, in seconds and levels. */
    crack: near
      ? Array.from({ length: 5 }, (_, i) => ({
          at: i * 0.045 + 0.02 * random(),
          level: level * (0.35 + 0.65 * close) * (i === 2 ? 1 : 0.35 + 0.4 * random()),
        }))
      : [],
    /** The shock wave falls from 90 to 35 Hz. */
    boom: level * (near ? 0.85 : 0.3 * (1 - far)),
  }
}

/** Two seconds of noise with its highs rolled off, looped under both beds and cut for each splash. */
function noiseBuffer(ctx: AudioContext): AudioBuffer {
  const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate)
  const samples = buffer.getChannelData(0)
  const seam = Math.min(2048, samples.length >> 2)
  let slow = 0
  for (let i = 0; i < samples.length; i++) {
    const white = Math.random() * 2 - 1
    slow += (white - slow) * 0.12
    samples[i] = slow * 1.6 + white * 0.25
  }
  // Fade the end into the beginning, so the loop has no click.
  for (let i = 0; i < seam; i++) {
    const at = samples.length - seam + i
    samples[at] = samples[at]! * (1 - i / seam) + samples[0]! * (i / seam)
  }
  return buffer
}

class Mix {
  private readonly nodes = new Set<AudioNode>()
  private readonly sources = new Set<AudioScheduledSourceNode>()
  private readonly noise: AudioBuffer
  private readonly master: GainNode
  private readonly bed: { gain: GainNode; filter: BiquadFilterNode }
  private readonly earth: { gain: GainNode; filter: BiquadFilterNode }
  /** What was last asked of each parameter: a frame that asks the same schedules nothing. */
  private readonly asked = new Map<AudioParam, number>()
  private readonly claps = new Set<{ azimuth: number; pan: AudioParam }>()
  private heading = 0
  /** The time of the context until which thunder is on its way or rolling. */
  thunderUntil = 0

  constructor(readonly ctx: AudioContext) {
    this.noise = noiseBuffer(ctx)
    this.master = this.gain(0, ctx.destination)
    this.bed = this.loop(BED_CUTOFF[0], 1)
    this.earth = this.loop(95, 0.5)
  }

  private keep<T extends AudioNode>(node: T, target: AudioNode): T {
    node.connect(target)
    this.nodes.add(node)
    return node
  }

  private gain(level: number, target: AudioNode): GainNode {
    const gain = this.keep(this.ctx.createGain(), target)
    gain.gain.value = level
    return gain
  }

  private filter(type: BiquadFilterType, hertz: number, q: number, target: AudioNode) {
    const filter = this.keep(this.ctx.createBiquadFilter(), target)
    filter.type = type
    filter.frequency.value = hertz
    filter.Q.value = q
    return filter
  }

  private loop(cutoff: number, rate: number) {
    const gain = this.gain(0, this.master)
    // Cuts what small speakers only buzz at, and leaves 60 Hz up.
    const filter = this.filter('lowpass', cutoff, 0.9, this.filter('highpass', 55, 0.5, gain))
    const source = this.keep(this.ctx.createBufferSource(), filter)
    source.buffer = this.noise
    source.loop = true
    source.playbackRate.value = rate
    source.start()
    this.sources.add(source)
    return { gain, filter }
  }

  /** Plays `source` once through `chain` and lets go of all of it. */
  private once(
    source: AudioScheduledSourceNode,
    chain: AudioNode[],
    at: number,
    seconds: number,
    ended?: () => void,
  ) {
    this.sources.add(source)
    source.onended = () => {
      ended?.()
      this.sources.delete(source)
      for (const node of [source, ...chain]) {
        node.disconnect()
        this.nodes.delete(node)
      }
    }
    source.start(at)
    source.stop(at + seconds)
  }

  private envelope(peak: number, at: number, attack: number, seconds: number): GainNode {
    const gain = this.gain(0, this.master)
    gain.gain.setValueAtTime(0.0001, at)
    gain.gain.exponentialRampToValueAtTime(peak, at + attack)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds)
    return gain
  }

  /** Noise through a band that slides from one pitch to the other: into the water, or out of it. */
  sweep(from: number, to: number, peak: number, seconds: number): void {
    const at = this.ctx.currentTime
    const gain = this.envelope(peak, at, seconds * 0.12, seconds)
    const band = this.filter('bandpass', from, 0.8, gain)
    band.frequency.setValueAtTime(from, at)
    band.frequency.exponentialRampToValueAtTime(to, at + seconds * 0.8)
    const source = this.keep(this.ctx.createBufferSource(), band)
    source.buffer = this.noise
    source.loop = true
    this.once(source, [band, gain], at, seconds)
  }

  /** A bubble rings higher as it rises and closes. */
  bubble(after: number, hertz: number): void {
    const at = this.ctx.currentTime + after
    const gain = this.envelope(0.05, at, 0.008, 0.11)
    const tone = this.keep(this.ctx.createOscillator(), gain)
    tone.frequency.setValueAtTime(hertz, at)
    tone.frequency.exponentialRampToValueAtTime(hertz * 1.9, at + 0.1)
    this.once(tone, [gain], at, 0.12)
  }

  /** Noise from a place of its own in the loop, so that no two layers are the same. */
  private hiss(rate: number, target: AudioNode): AudioBufferSourceNode {
    const source = this.keep(this.ctx.createBufferSource(), target)
    source.buffer = this.noise
    source.loop = true
    source.playbackRate.value = rate
    return source
  }

  private pan(azimuth: number): number {
    return PAN_WIDTH * Math.sin(azimuth - this.heading)
  }

  /** Thunder, on the clock of the sound card: it comes when it should whatever the frames do. */
  thunder(event: Thunder): void {
    const plan = thunderPlan(event)
    const at = this.ctx.currentTime + plan.delay
    const end = at + plan.seconds
    const out = this.gain(1, this.master)
    const chain: AudioNode[] = [out]
    let ended: (() => void) | undefined
    let side: AudioNode = out
    if (this.ctx.createStereoPanner) {
      const panner = this.keep(this.ctx.createStereoPanner(), out)
      panner.pan.value = this.pan(event.azimuthRad)
      const clap = { azimuth: event.azimuthRad, pan: panner.pan }
      this.claps.add(clap)
      ended = () => {
        this.claps.delete(clap)
        this.asked.delete(clap.pan)
      }
      side = panner
      chain.push(panner)
    }

    if (plan.crack.length) {
      const gain = this.gain(0, side)
      const high = this.filter('highpass', 900, 0.4, gain)
      gain.gain.setValueAtTime(0.0001, at)
      for (const tear of plan.crack) {
        gain.gain.exponentialRampToValueAtTime(CRACK * tear.level, at + tear.at + 0.004)
        gain.gain.exponentialRampToValueAtTime(CRACK * tear.level * 0.12, at + tear.at + 0.04)
      }
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.7)
      this.once(this.hiss(1.7, high), [high, gain], at, 0.75)
    }
    if (plan.boom > 0.01) {
      const gain = this.gain(0, side)
      gain.gain.setValueAtTime(0.0001, at)
      gain.gain.exponentialRampToValueAtTime(BOOM * plan.boom, at + 0.03)
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 1.5)
      const tone = this.keep(this.ctx.createOscillator(), gain)
      tone.frequency.setValueAtTime(90, at)
      tone.frequency.exponentialRampToValueAtTime(35, at + 0.9)
      this.once(tone, [gain], at, 1.55)
    }

    // The roll swells with each reflection off the clouds and the ground, and dies away between.
    const roll = this.gain(0, side)
    const floor = this.filter('highpass', 28, 0.5, roll)
    const low = this.filter('lowpass', plan.cutoff, 0.7, floor)
    const { gain } = roll
    // A wider filter lets more of the noise through.
    const most = ROLL * Math.sqrt(160 / plan.cutoff)
    gain.setValueAtTime(0.0001, at)
    gain.exponentialRampToValueAtTime(most * plan.level, at + plan.attack)
    let last = plan.level
    for (const echo of plan.echoes) {
      const dip = Math.max(0.002, Math.min(last, echo.level) * 0.3)
      gain.exponentialRampToValueAtTime(most * dip, at + Math.max(plan.attack, echo.at - 0.22))
      gain.exponentialRampToValueAtTime(most * Math.max(0.002, echo.level), at + echo.at)
      last = echo.level
    }
    gain.exponentialRampToValueAtTime(0.0001, end)
    low.frequency.setValueAtTime(plan.cutoff, at)
    low.frequency.exponentialRampToValueAtTime(plan.cutoff * 0.55, end)
    this.once(this.hiss(0.62, low), [low, floor, roll, ...chain], at, plan.seconds, ended)
    this.thunderUntil = Math.max(this.thunderUntil, end)
  }

  /** Where the person looks: thunder that is rolling stays where it struck. */
  face(heading: number): void {
    this.heading = heading
    for (const { azimuth, pan } of this.claps) this.ease(pan, this.pan(azimuth), 0.06, 0.01)
  }

  volume(level: number): void {
    this.ease(this.master.gain, level, 0.02, 0.001)
  }

  private ease(param: AudioParam, value: number, seconds: number, step: number): void {
    const last = this.asked.get(param)
    if (last === value || (last !== undefined && value !== 0 && Math.abs(last - value) < step))
      return
    this.asked.set(param, value)
    param.setTargetAtTime(value, this.ctx.currentTime, seconds)
  }

  settle(levels: ReturnType<typeof immersionLevels>, volume: number): void {
    this.volume(volume)
    this.ease(this.bed.gain.gain, levels.bed, 0.22, 0.002)
    this.ease(this.bed.filter.frequency, levels.cutoff, 0.22, 1.5)
    // The crossing itself is already eased; this only takes the steps between frames off it.
    this.ease(this.earth.gain.gain, levels.earth, 0.05, 0.001)
  }

  dispose(): void {
    for (const source of this.sources) {
      source.onended = null
      source.stop()
    }
    this.sources.clear()
    for (const node of this.nodes) node.disconnect()
    this.nodes.clear()
    void this.ctx.close().catch(() => {})
  }
}

export type ImmersionAudio = {
  update(dive: { submerged: boolean; depth: number }, earth: number): void
  /**
   * Thunder of a strike seen now, heard once its sound has come all the way. False when it will not
   * be: muted, before the person's first gesture, or without Web Audio.
   */
  triggerThunder(thunder: Thunder): boolean
  /** The compass angle the person looks at, which places the thunder left or right. */
  face(headingRad: number): void
  dispose(): void
}

/** The viewer's own, so that thunder needs no second connection to the sound card. */
let current: ImmersionAudio | null = null
export const immersionAudio = () => current

/** One per viewer: hand it where the eye is every frame. Silent wherever there is no Web Audio. */
export function createImmersionAudio(): ImmersionAudio {
  const page = typeof window === 'undefined' ? null : window
  let mix: Mix | null = null
  let allowed = false
  let failed = !page?.AudioContext
  let wasSubmerged: boolean | null = null
  let quietSince: number | null = null

  // A wheel turn alone does not let a page make sound, and a context made too early logs an error:
  // wait for the first gesture that does.
  const unlock = () => {
    if (page!.navigator?.userActivation?.hasBeenActive === false) return
    allowed = true
    stopWaiting()
  }
  const stopWaiting = () => {
    for (const type of GESTURES) page?.removeEventListener(type, unlock, LISTENING)
  }
  const hush = () => {
    if (page!.document.hidden) void mix?.ctx.suspend().catch(() => {})
  }
  if (!failed) {
    for (const type of GESTURES) page!.addEventListener(type, unlock, LISTENING)
    page!.document?.addEventListener('visibilitychange', hush)
  }

  const levelNow = () => {
    const { muted, masterVolume, sfxVolume } = useAudioSettings.getState()
    return muted ? 0 : (masterVolume * sfxVolume) / 10_000
  }
  const open = (): Mix | null => {
    try {
      mix ??= new Mix(new page!.AudioContext())
    } catch {
      failed = true
    }
    return mix
  }

  const audio: ImmersionAudio = {
    update(dive, earth) {
      const crossed = wasSubmerged !== null && wasSubmerged !== dive.submerged
      wasSubmerged = dive.submerged
      if (!allowed || failed) return
      const volume = levelNow()
      const thundering = mix !== null && mix.thunderUntil > mix.ctx.currentTime
      const sounding = volume > 0 && (dive.submerged || earth > 0 || crossed || thundering)
      if (!mix && !(sounding && open())) return
      const { ctx } = mix!
      if (sounding) {
        quietSince = null
        if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      } else {
        quietSince ??= ctx.currentTime
        if (ctx.state === 'running' && ctx.currentTime - quietSince > IDLE_SECONDS)
          void ctx.suspend().catch(() => {})
      }
      mix!.settle(immersionLevels(dive, earth), volume)
      if (!crossed || !sounding) return
      if (dive.submerged) {
        mix!.sweep(1600, 180, 0.2, 0.75)
        mix!.bubble(0.16, 420)
        mix!.bubble(0.29, 610)
        mix!.bubble(0.47, 500)
      } else mix!.sweep(220, 1500, 0.13, 0.5)
    },
    triggerThunder(thunder) {
      // Mounted after the person's first gesture, it may already make sound.
      if (!allowed && page?.navigator?.userActivation?.hasBeenActive) unlock()
      const volume = levelNow()
      if (!allowed || failed || volume <= 0 || page!.document?.hidden || !open()) return false
      const { ctx } = mix!
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      mix!.volume(volume)
      mix!.thunder(thunder)
      return true
    },
    face(heading) {
      mix?.face(heading)
    },
    dispose() {
      if (current === audio) current = null
      stopWaiting()
      page?.document?.removeEventListener('visibilitychange', hush)
      mix?.dispose()
      mix = null
      failed = true
    },
  }
  current = audio
  return audio
}
