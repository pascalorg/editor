export function resolveLoopCutSlideFactor(cuts: number, requestedFactor: number): number {
  return cuts === 1 ? requestedFactor : 0.5
}
