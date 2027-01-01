import { drawWithPipelines } from '../background-pipelines'

/**
 * The pipelines of a room capture, built off the browser's GPU thread.
 *
 * A capture draws the scene with shaders of its own, dozens for a furnished house. Built as they
 * are drawn, each holds the queue for about half a second, and with it every frame of the page.
 *
 * A pass over the capture may span many slices. It goes on without the objects whose pipelines
 * are on their way, so that one pass asks for all of them. It is then `incomplete`: once
 * `building` is over it has to be drawn again, from the start.
 */
export class RoomCapturePipelines {
  /** The pass left objects out. */
  incomplete = false
  /** The pipelines the last pass lacked are still being built. */
  building = false
  private builds: Promise<void>[] = []
  /** The last pass asked for one that cannot be built. The next goes without, or none would end. */
  private failed = false
  private tolerant = false
  private epoch = 0

  /** A pass starts over. */
  begin() {
    this.incomplete = false
    this.tolerant = this.failed
    this.failed = false
    this.builds = []
  }

  draw(renderer: unknown, render: () => void) {
    const build = drawWithPipelines(renderer, render)
    if (!build) return
    this.builds.push(build.catch((error) => this.fail(error)))
    if (!this.tolerant) this.incomplete = true
  }

  /** Every slice of the pass is drawn. */
  finish() {
    if (!this.incomplete) return
    const epoch = ++this.epoch
    this.building = true
    void Promise.all(this.builds).then(() => {
      if (epoch === this.epoch) this.building = false
    })
  }

  /** The pass is abandoned. What it asked for is still built, and nobody waits for it. */
  reset() {
    this.begin()
    this.building = false
    this.epoch++
  }

  private fail(error: unknown) {
    if (!this.tolerant) console.warn('[viewer] A room is captured without some objects', error)
    this.failed = true
  }
}
