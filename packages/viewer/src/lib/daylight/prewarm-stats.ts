import type { BeautyLightingProfile } from './room-shadow-lighting'

const MAX_FAILURES = 8

/** What `?prewarm=1` has done so far, read from the page as `__pascalPipelinePrewarm`. */
export type PipelinePrewarmStats = {
  /** Pipelines created ahead of time, by the lighting they are for. */
  compiled: Record<BeautyLightingProfile, number>
  /** Those of them for a mesh that had not been drawn: hidden, culled or out of view. */
  undrawn: number
  /** Twins whose pipeline was already there. */
  cached: number
  /** The live draw compiled the same pipeline first. */
  superseded: number
  /** A proxy did not get the program key of a live draw: nothing would find what it compiles. */
  mismatched: number
  /** Skinned and morphed draws, and programs tied to one object. */
  unsupported: number
  failed: number
  /** What the first of them were for, and why. */
  failures: string[]
  /** Draws that wait for their turn. */
  queued: number
  /** Meshes left for a later scan: their textures load, or their clipping group was never drawn. */
  deferred: number
  /** How often other lights made all that was compiled and queued of no use. */
  relit: number
  /** The most work on the main thread in one frame, and without a yield. */
  longestSliceMs: number
  longestStepMs: number
}

export const createPrewarmStats = (): PipelinePrewarmStats => ({
  compiled: { exterior: 0, indoor: 0 },
  undrawn: 0,
  cached: 0,
  superseded: 0,
  mismatched: 0,
  unsupported: 0,
  failed: 0,
  failures: [],
  queued: 0,
  deferred: 0,
  relit: 0,
  longestSliceMs: 0,
  longestStepMs: 0,
})

type Named = { type: string; name: string }
export type FailedDraw = { object: Named; material: Named }

export function recordFailure(
  stats: PipelinePrewarmStats,
  error: unknown,
  { object, material }: FailedDraw,
): void {
  stats.failed++
  if (stats.failures.length < MAX_FAILURES)
    stats.failures.push(
      `${object.type} "${object.name}", ${material.type} "${material.name}": ${error}`,
    )
  console.warn('[viewer/pipeline-prewarm] Skipped a pipeline after an error.', error)
}
