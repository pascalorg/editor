const maxFaces = 6
const steadyRatio = 1.25
const steadyFences = 2

/**
 * How many faces a slice may put behind a congested GPU queue.
 *
 * The fence measures the whole queue. On a heavy view the beauty frames alone keep it late, and one
 * face per fence then spends seventy fences on a room without making the queue any shorter. Start
 * at one face, and double it only while the fences stay as fast as they were with fewer.
 */
export class QueueFaces {
  private baseline: number | undefined
  private steady = 0
  faces = 1

  retired(ms: number, congestedMs: number) {
    if (ms <= congestedMs) {
      this.baseline = undefined
      this.steady = 0
      this.faces = 1
      return
    }
    if (this.baseline !== undefined && ms > this.baseline * steadyRatio) {
      this.steady = 0
      this.faces = 1
      // The view itself may have become heavier. Follow it slowly.
      this.baseline += (ms - this.baseline) * 0.25
      return
    }
    if (this.baseline !== undefined && ++this.steady >= steadyFences) {
      this.steady = 0
      this.faces = Math.min(maxFaces, this.faces * 2)
    }
    this.baseline = Math.min(this.baseline ?? ms, ms)
  }
}
