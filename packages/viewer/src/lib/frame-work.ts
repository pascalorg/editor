let startedAt: number | null = null

export function beginFrameWork(): void {
  startedAt = performance.now()
}

export function endFrameWork(): void {
  startedAt = null
}

/** Includes every producer before the caller, with a fallback for standalone consumers. */
export function frameWorkStartedAt(): number {
  return startedAt ?? performance.now()
}
