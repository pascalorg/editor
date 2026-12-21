let revision = 0
let committedAt = Number.NEGATIVE_INFINITY
let isolated = false

/** Hosts call this after applying a completed user edit, never for asset arrivals or previews. */
export function notifyUserEditCommitted(): void {
  const now = performance.now()
  isolated = now - committedAt >= 180
  committedAt = now
  revision++
}

/** Each batch consumer spends the commit signal once, after its pending work drains. */
export function createBatchSettleWindow(quietMs: number) {
  let observed = revision
  let fast = false
  return {
    delay(previewing: boolean): number {
      if (observed !== revision) {
        observed = revision
        fast = isolated
      }
      if (performance.now() - committedAt > 1000) fast = false
      return fast && !previewing ? 32 : quietMs
    },
    drained() {
      observed = revision
      fast = false
    },
  }
}
