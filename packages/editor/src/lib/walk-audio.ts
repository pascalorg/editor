import { useAudioSettings as useAudio } from '@pascal-app/viewer/sfx'

/**
 * The walkthrough's own sounds, made in Web Audio rather than shipped as files: footsteps and the
 * hum of a running fan, louder as the walker comes close. (Doors, gates and switches play the
 * viewer's recorded cues.) They follow the shared master and effects volumes and the mute.
 */
let context: AudioContext | null = null
let noise: AudioBuffer | null = null

let unavailable = false
/** The page is hidden: the context stays suspended until it shows again. */
let pageHidden = false

function audio(): AudioContext | null {
  if (unavailable) return null
  if (typeof window === 'undefined' || typeof window.AudioContext === 'undefined') return null
  if (!context) {
    try {
      context = new window.AudioContext()
    } catch {
      // A browser out of audio contexts, or one that refuses them: the walk goes on in silence,
      // without asking again every frame.
      unavailable = true
      return null
    }
  }
  // Browsers start a context suspended until a gesture (`unlockWalkAudio`); a later frame can
  // resume one the browser suspended on its own.
  if (context.state === 'suspended' && !pageHidden) void context.resume().catch(() => {})
  return context
}

/**
 * Call from a user gesture (a key, a click, a touch) while the walk runs: iOS Safari only starts
 * or resumes an audio context inside one, and leaves one resumed from a frame silent.
 */
export function unlockWalkAudio() {
  audio()
}

/** A hidden page goes silent (the hum would play on in a background tab) and resumes when shown. */
export function setWalkAudioPageHidden(hidden: boolean) {
  pageHidden = hidden
  if (!context) return
  if (hidden) void context.suspend().catch(() => {})
  else if (context.state === 'suspended') void context.resume().catch(() => {})
}

function noiseBuffer(ctx: AudioContext): AudioBuffer {
  if (noise) return noise
  noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
  const data = noise.getChannelData(0)
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1
  return noise
}

function volume(): number {
  const { masterVolume, sfxVolume, muted } = useAudio.getState()
  return muted ? 0 : (masterVolume / 100) * (sfxVolume / 100)
}

/** A burst of filtered noise with a fast attack and the given decay. */
function burst(frequency: number, decay: number, peak: number) {
  const ctx = audio()
  const level = volume() * peak
  if (!ctx || level <= 0) return
  const source = ctx.createBufferSource()
  source.buffer = noiseBuffer(ctx)
  source.playbackRate.value = 0.8 + Math.random() * 0.4
  const filter = ctx.createBiquadFilter()
  filter.type = 'lowpass'
  filter.frequency.value = frequency
  const gain = ctx.createGain()
  const now = ctx.currentTime
  gain.gain.setValueAtTime(0, now)
  gain.gain.linearRampToValueAtTime(level, now + 0.006)
  gain.gain.exponentialRampToValueAtTime(0.0001, now + decay)
  source.connect(filter).connect(gain).connect(ctx.destination)
  source.start(now, Math.random() * 0.5)
  source.stop(now + decay + 0.02)
}

export function playFootstep(running: boolean) {
  burst(running ? 900 : 650, running ? 0.09 : 0.12, running ? 0.32 : 0.24)
}

// --- Fan hum -------------------------------------------------------------------------------

let hum: { gain: GainNode; stop: () => void } | null = null
const HUM_RANGE = 6

/**
 * Sets the hum for the nearest humming object (`null` when none plays): full under it at the level
 * it plays, gone at 6 m.
 */
export function setFanHum(nearest: { distance: number; level: number } | null) {
  const level =
    nearest === null
      ? 0
      : volume() * 0.14 * nearest.level * Math.max(0, 1 - nearest.distance / HUM_RANGE)
  if (level <= 0) {
    if (hum) {
      const ctx = audio()
      if (ctx) hum.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.15)
    }
    return
  }
  const ctx = audio()
  if (!ctx) return
  if (!hum) {
    const source = ctx.createBufferSource()
    source.buffer = noiseBuffer(ctx)
    source.loop = true
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.value = 260
    // The blades' slow beat: a quarter of the hum, whatever its level.
    const beat = ctx.createOscillator()
    beat.frequency.value = 3.2
    const depth = ctx.createGain()
    depth.gain.value = 0.25
    const tremolo = ctx.createGain()
    tremolo.gain.value = 0.75
    beat.connect(depth).connect(tremolo.gain)
    const gain = ctx.createGain()
    gain.gain.value = 0
    source.connect(filter).connect(tremolo).connect(gain).connect(ctx.destination)
    source.start()
    beat.start()
    hum = {
      gain,
      stop: () => {
        source.stop()
        beat.stop()
        gain.disconnect()
      },
    }
  }
  hum.gain.gain.setTargetAtTime(level, ctx.currentTime, 0.15)
}

export function stopWalkAudio() {
  hum?.stop()
  hum = null
}

// --- Strides -------------------------------------------------------------------------------

export type Stride = { x: number; z: number; walked: number }

/** A stride's length: a footstep falls every this many metres walked. */
const STRIDE = { walk: 0.75, run: 0.95 }
/** Faster than any walker runs (m/s): a move beyond it in a frame is a teleport. */
const TELEPORT_SPEED = 15

/**
 * Advances the walker's stride to where it stands now, `delta` seconds after the last frame; true
 * when a foot lands. Only ground walked counts: in the air (a jump, a fall) the stride waits and
 * picks up again where the walker lands. A move of a metre or more in a frame, and faster than
 * anyone runs, is a teleport (a spawn, a level change), not a step: a slow frame's long move is
 * still a walk.
 */
export function advanceStride(
  stride: Stride,
  at: { x: number; z: number },
  walker: { grounded: boolean; running: boolean },
  delta = 1 / 60,
): boolean {
  const step = Math.hypot(at.x - stride.x, at.z - stride.z)
  stride.x = at.x
  stride.z = at.z
  if (!walker.grounded || step >= Math.max(1, TELEPORT_SPEED * delta)) return false
  stride.walked += step
  if (stride.walked < (walker.running ? STRIDE.run : STRIDE.walk)) return false
  stride.walked = 0
  return true
}
