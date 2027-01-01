import { useAudioSettings } from '../../../sfx/audio-settings'

/** Two motors a fifth apart, their inverter's whine and the road, all following the speed; and the door. */
export function createEvAudio() {
  const Context = globalThis.AudioContext
  if (!Context) return { update() {}, resume() {}, latch() {}, hide() {}, dispose() {} }
  const ctx = new Context()
  let hidden = false
  const volume = () => {
    const { muted, masterVolume, sfxVolume } = useAudioSettings.getState()
    return muted || hidden ? 0 : (masterVolume * sfxVolume) / 10_000
  }
  // The only way out to the speakers: whatever the car sounds like, the listener's mix is over it.
  const output = new GainNode(ctx, { gain: volume() })
  output.connect(ctx.destination)
  const level = () => output.gain.setTargetAtTime(volume(), ctx.currentTime, 0.03)
  const stopListening = useAudioSettings.subscribe(level)
  const master = new GainNode(ctx, { gain: 0 })
  master.connect(output)
  const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
  const samples = noise.getChannelData(0)
  for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1
  const voice = (type: OscillatorType, base: number, perMs: number) => {
    const osc = new OscillatorNode(ctx, { type, frequency: base })
    const gain = new GainNode(ctx, { gain: 0 })
    osc.connect(gain).connect(master)
    osc.start()
    return { gain: gain.gain, pitch: osc.frequency, base, perMs }
  }
  const voices = [voice('sine', 74, 11), voice('triangle', 111, 16.5), voice('sine', 520, 88)]
  const road = new AudioBufferSourceNode(ctx, { buffer: noise, loop: true })
  const tyres = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 260 })
  const roadGain = new GainNode(ctx, { gain: 0 })
  road.connect(tyres).connect(roadGain).connect(master)
  road.start()
  const glide = (param: AudioParam, value: number, time = 0.08) =>
    param.setTargetAtTime(value, ctx.currentTime, time)
  const tick = (delay: number, frequency: number, loudness: number) => {
    const at = ctx.currentTime + delay
    const source = new AudioBufferSourceNode(ctx, { buffer: noise })
    const band = new BiquadFilterNode(ctx, { type: 'bandpass', frequency, Q: 2.5 })
    const gain = new GainNode(ctx, { gain: loudness })
    gain.gain.setValueAtTime(loudness, at)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.09)
    source.connect(band).connect(gain).connect(output)
    source.start(at, 0, 0.1)
  }
  return {
    update(speed: number, load: number, on: boolean) {
      const pace = Math.abs(speed)
      glide(master.gain, on ? 0.16 : 0, on ? 0.15 : 0.12)
      for (const { pitch, base, perMs } of voices) glide(pitch, base + perMs * pace)
      const push = 0.35 + 0.65 * load
      glide(voices[0]!.gain, 0.28 + 0.3 * push * Math.min(1, pace / 6))
      glide(voices[1]!.gain, 0.2 * push * Math.min(1, pace / 4))
      glide(voices[2]!.gain, 0.05 * push * Math.min(1, pace / 9))
      glide(roadGain.gain, 0.5 * Math.min(1, pace / 26))
    },
    resume: () => void ctx.resume().catch(() => {}),
    /** Nothing is heard from a page that is not looked at. */
    hide(now: boolean) {
      hidden = now
      level()
    },
    /** The latch lets go, then the door meets its stop. */
    latch() {
      tick(0, 2600, 0.35)
      tick(0.045, 1500, 0.25)
      tick(0.38, 170, 0.6)
    },
    dispose() {
      stopListening()
      glide(output.gain, 0, 0.04)
      setTimeout(() => void ctx.close().catch(() => {}), 250)
    },
  }
}
