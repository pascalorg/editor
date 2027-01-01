/**
 * Work that draws into private targets and changes nothing on screen until it is done. Returns
 * whether it wants another step.
 */
export type RestWork = (deltaSeconds: number) => boolean

/** Short enough to follow a retired GPU fence, long enough to leave input a turn between steps. */
const STEP_MS = 4

/**
 * Steps background work while an on-demand loop rests. A frame would draw the whole picture again
 * around every step, and the queue would then be late for the work itself.
 *
 * It runs on timers: a browser that sees nothing new on a page may hold its animation frames back.
 */
export class RestLoop {
  private readonly works = new Set<RestWork>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private active = false
  private steppedAt = 0

  constructor(private readonly now: () => number) {}

  add(work: RestWork): () => void {
    this.works.add(work)
    if (this.active) this.schedule()
    return () => {
      this.works.delete(work)
    }
  }

  /** The loop came to rest. */
  start(): void {
    if (this.active) return
    this.active = true
    this.steppedAt = this.now()
    this.schedule()
  }

  /** A frame is due. It steps the work itself. */
  stop(): void {
    this.active = false
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  private schedule(): void {
    if (this.timer === null && this.works.size) this.timer = setTimeout(this.step, STEP_MS)
  }

  private readonly step = (): void => {
    this.timer = null
    // A page that is shown again asks for a frame, and comes to rest after it.
    if (!this.active || (typeof document !== 'undefined' && document.hidden)) return
    const now = this.now()
    const delta = (now - this.steppedAt) / 1000
    this.steppedAt = now
    let wanted = false
    for (const work of [...this.works]) {
      try {
        wanted = work(delta) || wanted
      } catch (error) {
        this.works.delete(work)
        console.error('[viewer-engine] work at rest threw', error)
      }
    }
    if (wanted && this.active) this.schedule()
  }
}
