/**
 * The scene versions an open editor tracks, and when a refused save needs the
 * "Another session saved first" prompt.
 *
 * - `saveVersion` is what saves and renames are sent against (`If-Match`). It only ever moves
 *   forward: responses can arrive after a newer version reached the editor, and taking an older
 *   one back would get every later save refused.
 * - `name` is what saves send. It follows the server's order, not the order renames were sent
 *   in: a stored name is taken only when its version is newer than the one the current name came
 *   from, so a rename that lands late cannot put an older name back, and one that succeeded is
 *   kept even when a newer rename failed.
 * - A graph counts as shown only once it is applied to the editor: the version the editor
 *   loaded, or a live feed event that applied without error. A rename moves `saveVersion` but
 *   brings no graph, and the editor's own saves are not a newer write from anyone else.
 *
 * The server refuses a save made against an old version with a 409 that reports the version it
 * holds (`currentVersion`). If the live feed already brought the editor that write (an agent's,
 * another tab's), nothing is left to reload. That is only so when the graph shown is at least
 * that version: a feed event for an intermediate version still leaves the editor behind, and a
 * plain editor save sends no feed event at all. When the 409 does not say which version won, the
 * prompt is always raised.
 */
export interface SaveConflictTracker {
  /** The version saves and renames are sent against. */
  readonly saveVersion: number
  /** The name saves send: the newest one the server stored. */
  readonly name: string
  /** Whether the prompt should be showing. */
  readonly open: boolean
  /**
   * The server holds this version from this editor: a save or rename it accepted, or a save's
   * echo. A rename passes the name it stored.
   */
  stored(version: number, name?: string): void
  /**
   * A save or rename was refused; `currentVersion` is what the server reported, if anything.
   * Returns whether the editor already shows the write that won (then no prompt is raised).
   */
  refused(currentVersion: number | undefined): boolean
  /**
   * Shows a newer graph of this version: runs `apply`, and only if it succeeds counts the version
   * as shown and saves move to it (an open prompt closes once that covers the conflict). A failed
   * apply leaves the editor at the older scene and version, and its error is returned.
   */
  applyGraph(version: number, apply: () => void): { ok: true } | { ok: false; error: unknown }
  /** The prompt was dismissed. */
  dismissed(): void
}

export function createSaveConflictTracker(
  loadedVersion: number,
  loadedName = '',
): SaveConflictTracker {
  let saveVersion = loadedVersion
  let shownVersion = loadedVersion
  let name = loadedName
  let nameVersion = loadedVersion
  // The version the editor must show before the open prompt can go: `Infinity` when the server
  // did not say, `null` when no prompt is open.
  let conflictVersion: number | null = null
  return {
    get saveVersion() {
      return saveVersion
    },
    get name() {
      return name
    },
    get open() {
      return conflictVersion !== null
    },
    stored(version, storedName) {
      saveVersion = Math.max(saveVersion, version)
      if (storedName !== undefined && version > nameVersion) {
        name = storedName
        nameVersion = version
      }
    },
    refused(currentVersion) {
      // Saves already go against the graph shown (`applyGraph` moves both), so a refusal
      // covered by it needs nothing more.
      if (currentVersion !== undefined && shownVersion >= currentVersion) return true
      conflictVersion = Math.max(conflictVersion ?? 0, currentVersion ?? Number.POSITIVE_INFINITY)
      return false
    },
    applyGraph(version, apply) {
      try {
        apply()
      } catch (error) {
        return { ok: false, error }
      }
      shownVersion = Math.max(shownVersion, version)
      saveVersion = Math.max(saveVersion, version)
      if (conflictVersion !== null && shownVersion >= conflictVersion) conflictVersion = null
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
 * Sends a rename (`send` reads `tracker.saveVersion` for its `If-Match`). A rename refused only
 * by a write the editor already shows is sent once more against it: it changes the name alone,
 * so it cannot undo that write. It is not sent again once a newer rename has started
 * (`isLatest`), which it would otherwise overwrite.
 *
 * Returns the response it ends with, `'refused'` when the editor is behind (the tracker's prompt
 * is open), `'raced'` when the scene changed again meanwhile, or `'superseded'`.
 */
export async function sendRename(
  send: () => Promise<Response>,
  tracker: SaveConflictTracker,
  isLatest: () => boolean,
): Promise<Response | 'refused' | 'raced' | 'superseded'> {
  let response = await send()
  for (let attempt = 0; response.status === 409; attempt++) {
    const body: unknown = await response.json().catch(() => null)
    if (!tracker.refused(conflictVersionOf(body))) return 'refused'
    if (!isLatest()) return 'superseded'
    if (attempt > 0) return 'raced'
    response = await send()
  }
  return response
}

/**
 * Runs an editor's own writes one at a time, in the order they were asked for, each after the one
 * before it has settled (whether it succeeded or not). Sent side by side, two writes carry the same
 * `If-Match`, and the one that lands second is refused by the editor's own write.
 */
export function createWriteQueue(): <T>(write: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return (write) => {
    const next = tail.then(write, write)
    tail = next.catch(() => {})
    return next
  }
}

/**
 * The newest graph waiting to be saved. Saves are asked for with the graph of the moment, but a
 * queued save sends whatever is newest when its turn comes, and nothing when a save before it
 * already sent that (several queued saves send it once). The unload flush takes it at once, so
 * nothing queued sends an older graph after it; a live graph that replaces the editor's scene drops
 * it, as the edit it held is no longer on screen.
 */
export function createPendingSave<T>() {
  let pending: T | null = null
  return {
    /** A newer graph to save. */
    offer(value: T) {
      pending = value
    },
    /** The newest graph, now claimed by the caller's save; null when there is none left. */
    take(): T | null {
      const value = pending
      pending = null
      return value
    },
    /** The editor's scene was replaced: the waiting graph is not what it shows. */
    drop() {
      pending = null
    },
  }
}

/**
 * Reload after a conflict is a full page load. A client refresh (`router.refresh()`) keeps the
 * editor mounted with the version it loaded, so its next save was refused again and the prompt
 * came back.
 */
export function reloadEditor(location: Pick<Location, 'reload'> = window.location): void {
  location.reload()
}
