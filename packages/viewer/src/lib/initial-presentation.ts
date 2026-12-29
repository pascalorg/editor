import { pendingFramesBesideDrag } from './compiled-frame-sync'
import { compilingPrograms, deferNewPrograms, skippedDraws } from './deferred-programs'

type SceneProgress = { hasDirtyNodes: boolean; hasNodes?: boolean }

/** Longer than a view in motion has: fewer pictures come before the whole one, not later. */
const LOAD_BUILD_MS = 50

const incomplete = new Set<InitialPresentation>()

/** Whether a viewer shows a picture that lacks surfaces whose programs are still compiling. */
export const isPictureIncomplete = () => incomplete.size > 0

/**
 * How one viewer draws a scene that is loading. Its first pictures need dozens of beauty pipelines,
 * and compiled by the frame that draws them they hold the GPU process, and every frame the browser
 * has to show, for many seconds. Until the scene is there and drawn whole, a surface appears once
 * its program has compiled on the side. After that an edit never waits for its picture.
 */
export class InitialPresentation {
  private pending = true

  /** Until one picture shows everything, with nothing of the scene left to build. */
  get loading() {
    return this.pending
  }

  /** Whether the last picture left nothing out. */
  get complete() {
    return !incomplete.has(this)
  }

  /** Every surface is about to need a new program: until all have one, it is like a load. */
  startOver(): void {
    this.pending = true
    incomplete.add(this)
  }

  /** Runs `render`, one synchronous frame. `hydrating`: a scene is loading, the first or another. */
  draw(render: () => void, hydrating: boolean, scene?: SceneProgress): void {
    if (hydrating) this.pending = true
    if (!this.pending) {
      render()
      return
    }
    const before = skippedDraws()
    const release = deferNewPrograms(LOAD_BUILD_MS)
    try {
      render()
    } finally {
      release()
    }
    if (skippedDraws() === before) {
      incomplete.delete(this)
      this.pending =
        hydrating ||
        !!scene?.hasDirtyNodes ||
        scene?.hasNodes === false ||
        pendingFramesBesideDrag() > 0
    } else incomplete.add(this)
  }

  /**
   * Runs `render` for what is read as soon as it is drawn: a capture, a headset, a step by hand.
   * Its frame compiles what it lacks, unless that is on its way already. The next picture of a
   * loading scene holds back again.
   */
  drawWhole(render: () => void, renderer: object): void {
    render()
    if (!compilingPrograms(renderer)) incomplete.delete(this)
  }

  dispose(): void {
    incomplete.delete(this)
  }
}
