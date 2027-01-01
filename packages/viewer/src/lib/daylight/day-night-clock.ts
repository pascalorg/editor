/** Minutes of sky per second: a whole day in 72 s. */
export const CYCLE_SPEED = 20
/** Least time between two suns, in seconds: a degree of its way. */
export const SUN_STEP_S = 0.2
/** And most, however slow the frames are. */
export const MAX_SUN_STEP_S = 1
/** A new sun waits for so many times the slowest frame since the last one. */
const STEP_FRAMES = 4

/**
 * The clock of the running day. A new sun draws every shadow map and reflection again, captures the
 * sky and relights the rooms, which can take longer than all the rest of the frame. So the clock
 * runs with the frames, but is only published in steps, further apart where they cost more.
 * What is published belongs together: the light, its shadows and what mirrors them.
 */
export class DayNightClock {
  /** Where the clock is, or null while it stands still. The sky itself is drawn at this time. */
  minutes: number | null = null
  /** Whether this frame is the first of a new sun. */
  stepped = false
  private published: number | null = null
  private held = 0
  private slowest = 0

  /** Runs on by a frame, from `shown` unless that is its own. Returns the time to publish, if any. */
  advance(shown: number, delta: number): number | null {
    const takenOver = this.minutes === null || shown !== this.published
    // A tab left in the background comes back where it was.
    this.minutes = ((takenOver ? shown : this.minutes!) + Math.min(delta, 0.1) * CYCLE_SPEED) % 1440
    this.held += delta
    this.slowest = Math.max(this.slowest, delta)
    const step = Math.min(MAX_SUN_STEP_S, Math.max(SUN_STEP_S, this.slowest * STEP_FRAMES))
    this.stepped = takenOver || this.held >= step - 1e-6
    if (!this.stepped) return null
    this.published = this.minutes
    this.held = this.slowest = 0
    return this.minutes
  }

  /** Returns where it stood. */
  stop(): number | null {
    const { minutes } = this
    this.minutes = this.published = null
    this.stepped = false
    this.held = this.slowest = 0
    return minutes
  }
}

export const dayNightClock = new DayNightClock()
