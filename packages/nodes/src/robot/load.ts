import { RobotDescriptionRef } from '@pascal-app/core/schema'
import {
  type RobotDescriptionLocation,
  resolveRobotDescription,
  robotDescriptionsGeneration,
} from './descriptions'
import { ROBOT_DESCRIPTION_MAX_BYTES } from './limits'
import { readRobotAsset, untilAborted } from './transport'
import { parseUrdf, type RobotDescription } from './urdf'

export type LoadedRobotDescription = {
  location: RobotDescriptionLocation
  description: RobotDescription
}

/**
 * Resolves and reads a description until `signal` aborts: when nobody holds it any more, which a
 * robot does once its load deadline passes. Its text, read or handed inline, is held to
 * `ROBOT_DESCRIPTION_MAX_BYTES` (`parseUrdf` refuses a longer one).
 */
async function load(
  ref: RobotDescriptionRef,
  signal: AbortSignal,
): Promise<LoadedRobotDescription> {
  const location = await untilAborted(resolveRobotDescription(ref), signal)
  if (!location) throw new Error('no description could be found for it')
  let text = location.text
  if (text === undefined) {
    if (!location.url) throw new Error('its description has neither a URDF nor a URL')
    text = new TextDecoder().decode(
      await readRobotAsset(location.url, signal, ROBOT_DESCRIPTION_MAX_BYTES),
    )
  }
  return { location, description: parseUrdf(text) }
}

/** A reference's key, the same whatever order its fields and package roots were written in. */
function keyOf(reference: RobotDescriptionRef): string {
  const { source, id, format, url, packages } = reference
  return JSON.stringify([
    source,
    id,
    format,
    url ?? null,
    packages ? Object.entries(packages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : null,
  ])
}

type Entry = {
  loaded: Promise<LoadedRobotDescription>
  abort: AbortController
  holders: number
  settled: boolean
}

// Descriptions no robot or inspector holds, kept for the next to ask (most recently let go last).
const UNHELD_KEPT = 8
const entries = new Map<string, Entry>()
const unheld: string[] = []
let entriesGeneration = robotDescriptionsGeneration()

function letGo(key: string, entry: Entry) {
  if (entries.get(key) !== entry || entry.holders > 0) return
  if (!entry.settled) {
    // Nobody waits for it any more: its reads stop.
    entries.delete(key)
    entry.abort.abort()
    return
  }
  const at = unheld.indexOf(key)
  if (at >= 0) unheld.splice(at, 1)
  unheld.push(key)
  while (unheld.length > UNHELD_KEPT) {
    const oldest = unheld.shift()!
    if (!entries.get(oldest)?.holders) entries.delete(oldest)
  }
}

/**
 * A reference's description, resolved (the host first), read through `readRobotAsset` when it is a
 * URL, and parsed: one load per reference (its key ignores field order), shared by every robot and
 * inspector holding it, so the model on screen and the joints in the panel come from the same
 * answer. `release` lets go: a load nobody holds any more is aborted; a loaded description nobody
 * holds is kept among the last few. A failed load is forgotten so the next hold tries again, and a
 * new host resolver forgets them all (holders hear it through `subscribeRobotDescriptions`).
 * An invalid reference (a stored node is not parsed when a scene opens) is refused without asking
 * anyone.
 */
export function holdRobotDescription(reference: unknown): {
  loaded: Promise<LoadedRobotDescription>
  release(): void
} {
  const checked = RobotDescriptionRef.safeParse(reference)
  if (!checked.success)
    return {
      loaded: Promise.reject(new Error('its description is not a valid reference')),
      release() {},
    }
  if (entriesGeneration !== robotDescriptionsGeneration()) {
    for (const entry of entries.values()) if (!entry.settled) entry.abort.abort()
    entries.clear()
    unheld.length = 0
    entriesGeneration = robotDescriptionsGeneration()
  }
  const key = keyOf(checked.data)
  let entry = entries.get(key)
  if (!entry) {
    const abort = new AbortController()
    const created: Entry = {
      loaded: load(checked.data, abort.signal),
      abort,
      holders: 0,
      settled: false,
    }
    created.loaded.then(
      () => {
        created.settled = true
        if (created.holders === 0) letGo(key, created)
      },
      () => {
        if (entries.get(key) === created) entries.delete(key)
      },
    )
    entries.set(key, created)
    entry = created
  }
  const held = entry
  held.holders++
  const at = unheld.indexOf(key)
  if (at >= 0) unheld.splice(at, 1)
  let released = false
  return {
    loaded: held.loaded,
    release() {
      if (released) return
      released = true
      held.holders--
      // A holder that lets go and takes hold again in one pass (a remount) keeps the load.
      queueMicrotask(() => letGo(key, held))
    },
  }
}
