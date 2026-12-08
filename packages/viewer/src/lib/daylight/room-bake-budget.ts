const frameBudget = 1000 / 30
const maxCooldown = 150

export class RoomBakeBudget {
  private debt = 0
  private lastStart = 0
  private submitted = false
  private gpuBusy = false

  beginFrame(now: number) {
    const interval = this.lastStart ? now - this.lastStart : frameBudget
    if (this.submitted) {
      // The first post-submit interval includes capture time. Count a missed
      // frame, but never carry a cold compile forward for more than 150 ms.
      const overrun = Math.max(0, interval - frameBudget - 1)
      this.debt = Math.min(maxCooldown, this.debt + overrun)
    } else {
      this.debt -= Math.max(0, interval)
    }
    this.debt = Math.max(0, this.debt)
    this.lastStart = now
    this.submitted = false
  }

  canSubmit(now: number) {
    // Reserve the latter half of this frame for the main render.
    return (
      !this.submitted && !this.gpuBusy && this.debt === 0 && now - this.lastStart < frameBudget / 2
    )
  }

  charge(cpuMs: number, done?: Promise<void>) {
    // A face inside its 5 ms allowance does not consume a second frame.
    this.debt = Math.min(maxCooldown, 2 * Math.max(0, cpuMs - 5))
    this.submitted = true
    if (done) {
      this.gpuBusy = true
      const release = () => {
        this.gpuBusy = false
      }
      void done.then(release, release)
    }
  }
}

// Give the camera reflection a short head start, then use the viewer’s fair scheduler.
const cameraProbes = new WeakMap<object, { rooms: object; index: number; owner: object }>()

export function reserveCameraProbe(renderer: object, rooms: object, index: number, owner: object) {
  cameraProbes.set(renderer, { rooms, index, owner })
}

export function releaseCameraProbe(renderer: object, owner: object) {
  if (cameraProbes.get(renderer)?.owner === owner) cameraProbes.delete(renderer)
}

export function cameraProbePending(renderer: object, rooms: object, index: number | undefined) {
  const probe = cameraProbes.get(renderer)
  return probe !== undefined && probe.rooms === rooms && probe.index === index
}

// A stationary camera and an unchanged scene yield the same sorted render list.
// Resume its opaque and transparent draws in order, loading the previous color/depth.
export class RoomFaceBudget {
  private submitted = 0
  private index = 0
  private deadline = 0
  private programs = 0
  private first = true
  pending = false

  begin(programs = 0) {
    this.index = 0
    this.deadline = 0
    this.programs = programs
    this.first = true
    this.pending = false
  }

  admit(programs = 0) {
    if (this.index++ < this.submitted || this.pending) return false
    // A new shader can enqueue expensive driver work even if encoding was cheap.
    // Start timing at the first new draw, after projection and replay of the prefix.
    if (this.first) {
      this.deadline = performance.now() + 5
      this.programs = programs
    }
    if (!this.first && (programs !== this.programs || performance.now() >= this.deadline)) {
      this.pending = true
      return false
    }
    this.first = false
    this.submitted++
    return true
  }

  finish() {
    if (!this.pending) this.reset()
  }

  reset() {
    this.submitted = 0
    this.pending = false
  }
}
