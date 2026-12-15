/**
 * When a refused save needs the "Another session saved first" prompt.
 *
 * The server refuses a save made against an old version with a 409 that reports the version it
 * holds (`currentVersion`). The live scene feed may already have brought the editor that write
 * (an agent's, another tab's) and replaced its scene, and then nothing is left to reload. That is
 * only so when the graph the editor applied is at least that version: a feed event for an
 * intermediate version still leaves it behind, and a plain editor save sends no feed event at
 * all. When the 409 does not say which version won, the prompt is always raised.
 *
 * Only a graph actually applied to the editor counts: the version it was loaded at, or a feed
 * event that applied without error. A rename moves the save version but brings no graph, and the
 * editor's own saves are not a newer write from anyone else.
 */
export interface SaveConflictTracker {
  /** Whether the prompt should be showing. */
  readonly open: boolean
  /** A save or rename was refused; `currentVersion` is what the server reported, if anything. */
  refused(currentVersion: number | undefined): void
  /**
   * Shows a newer graph of this version: runs `apply`, and only if it succeeds counts the version
   * as on screen (an open prompt closes once that covers the conflict). A failed apply leaves the
   * editor at the older scene and version, and its error is returned.
   */
  applyGraph(version: number, apply: () => void): { ok: true } | { ok: false; error: unknown }
  /** The prompt was dismissed. */
  dismissed(): void
}

export function createSaveConflictTracker(loadedVersion: number): SaveConflictTracker {
  let appliedVersion = loadedVersion
  // The version the editor must show before the open prompt can go: `Infinity` when the server
  // did not say, `null` when no prompt is open.
  let conflictVersion: number | null = null
  return {
    get open() {
      return conflictVersion !== null
    },
    refused(currentVersion) {
      if (currentVersion !== undefined && appliedVersion >= currentVersion) return
      conflictVersion = Math.max(conflictVersion ?? 0, currentVersion ?? Number.POSITIVE_INFINITY)
    },
    applyGraph(version, apply) {
      try {
        apply()
      } catch (error) {
        return { ok: false, error }
      }
      appliedVersion = Math.max(appliedVersion, version)
      if (conflictVersion !== null && appliedVersion >= conflictVersion) conflictVersion = null
      return { ok: true }
    },
    dismissed() {
      conflictVersion = null
    },
  }
}

/** The version a 409 reports the server holds, if it says. */
export function conflictVersionOf(body: unknown): number | undefined {
  const version = (body as { currentVersion?: unknown } | null)?.currentVersion
  return typeof version === 'number' && Number.isInteger(version) && version >= 0
    ? version
    : undefined
}

/**
 * Reload after a conflict is a full page load. A client refresh (`router.refresh()`) keeps the
 * editor mounted with the version it loaded, so its next save was refused again and the prompt
 * came back.
 */
export function reloadEditor(location: Pick<Location, 'reload'> = window.location): void {
  location.reload()
}
