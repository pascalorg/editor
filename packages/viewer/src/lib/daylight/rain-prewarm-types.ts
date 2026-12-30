import type { Material } from 'three'
import type { RainProgram } from './weather-rain'

export type RainPrewarmStats = {
  program: RainProgram
  /** Pipelines created ahead of time. */
  compiled: number
  /** Those of them for a mesh that is not on screen. */
  undrawn: number
  /** The proxy does not get the program key of its draw: nothing would find what it compiles. */
  mismatched: number
  /** Skinned and morphed draws. */
  unsupported: number
  failed: number
  /** Draws that were neither on screen nor close enough to it to be worth a wait. */
  skipped: number
  /** From the start to the moment the materials may change, or null before. */
  readyMs: number | null
}

export type RainPrewarm = {
  readonly stats: RainPrewarmStats
  /**
   * Resolves once the first materials can change program without a compile, or have waited long
   * enough. Out of the rain it is all of them. Never rejects: what is not compiled ahead is
   * compiled by its draw, as it would have been anyway.
   */
  ready: Promise<void>
  /**
   * The materials that can change now, each of them once: the first ones, then all others. To be
   * called in every frame, which also keeps up with a camera that moves on. A tower has a thousand:
   * changed at once, they stop the picture for over a minute, and one by one, each of them has the
   * bundles, the culling and the shadows of the scene start over.
   */
  take(): Material[]
  /** Something was built. Looks once, in the next frames, for the materials that came with it. */
  look(): void
  /** Resolves when nothing is left to compile in the view it started with. */
  done: Promise<void>
  /** Stops, and lets go of the pipelines that no live draw uses. */
  release(): void
}
