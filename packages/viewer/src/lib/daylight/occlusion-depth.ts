/** Depth from a different pass or frame can prioritize work but cannot prove a hide. */
export type OcclusionDepth = {
  readonly frame: number
  readonly viewKey: string
  readonly width: number
  readonly height: number
  readonly reversed: boolean
  /** Uncovered and mixed samples use the far clear value (or NaN). */
  readonly samples: ArrayLike<number>
}

/** Reduce toward the farthest sample. A far-clear child makes the entire parent uncertain. */
export function reduceOcclusionDepth(
  a: number,
  b: number,
  c: number,
  d: number,
  reversed: boolean,
) {
  return reversed ? Math.min(a, b, c, d) : Math.max(a, b, c, d)
}

export function depthProvesOcclusion(
  depth: OcclusionDepth,
  test: {
    frame: number
    viewKey: string
    nearest: number
    bias: number
    /** Inclusive rectangle at the chosen pyramid level, already expanded for jitter. */
    rect: readonly [number, number, number, number]
  },
) {
  const { width, height, samples, reversed } = depth
  const {
    nearest,
    bias,
    rect: [left, top, right, bottom],
  } = test
  if (
    test.frame !== depth.frame ||
    test.viewKey !== depth.viewKey ||
    ![width, height, left, top, right, bottom].every(Number.isInteger) ||
    left < 0 ||
    top < 0 ||
    right >= width ||
    bottom >= height ||
    left > right ||
    top > bottom ||
    !(nearest > 0 && nearest < 1 && bias >= 0) ||
    samples.length !== width * height
  )
    return false
  for (let y = top; y <= bottom; y++)
    for (let x = left; x <= right; x++) {
      const sample = samples[y * width + x]!
      if (
        !(sample >= 0 && sample <= 1) ||
        (reversed ? sample <= nearest + bias : sample >= nearest - bias)
      )
        return false
    }
  return true
}
