type LiveOpening = { operationState?: unknown; swingAngle?: unknown }
type LiveOpenings = Readonly<Record<string, LiveOpening | undefined>>

/** Whether an opening lets sight through. How far it is open does not matter to the interior cull. */
export function isLiveOpen(state: LiveOpening | undefined): boolean {
  return (
    (typeof state?.operationState === 'number' && state.operationState !== 0) ||
    (typeof state?.swingAngle === 'number' && state.swingAngle !== 0)
  )
}

/**
 * Whether the same openings are open in both. A swing replaces the record on every frame, and the
 * interior structure must not be read again for each of them.
 */
export function sameLiveOpen(before: LiveOpenings, now: LiveOpenings): boolean {
  if (before === now) return true
  for (const id in before) if (isLiveOpen(before[id]) !== isLiveOpen(now[id])) return false
  for (const id in now) if (!(id in before) && isLiveOpen(now[id])) return false
  return true
}
