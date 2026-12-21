/**
 * Undo for the assistant: takes back the changes one request made, and nothing else.
 *
 * The assistant route records the stored graph before a request and after it (`rememberTurn`).
 * Undoing reverts that difference on the graph as it is now (`revertTurn`), a three-way merge:
 * whatever changed since, by hand or in another tab, is kept. When an edit since touches the same
 * thing the request changed, the undo is refused rather than guessed.
 */

type Json = unknown
type Graph = Record<string, Json>

/** One request's graphs: what it started from, and what it left. */
export type AssistantTurn = {
  /** The chat the request came from: only that conversation can undo it. */
  chatId: string
  before: Graph
  after: Graph
}

export type RevertResult =
  | { ok: true; graph: Graph }
  | {
      ok: false
      /** Where an edit since meets the request's changes, e.g. `nodes.wall_abc.start`. */
      conflicts: string[]
    }

// Records keyed by an id: a reference to an entry that the revert removes, or one it restores
// pointing at an entry that is gone, would leave the graph dangling.
const ID_RECORDS = ['nodes', 'materials', 'collections'] as const

const MISSING = Symbol('missing')
type Value = Json | typeof MISSING

function isPlainObject(value: Value): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: Value): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

export function deepEqual(a: Value, b: Value): boolean {
  if (a === b) return true
  if (a === MISSING || b === MISSING) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((entry, index) => deepEqual(entry, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a).filter((key) => a[key] !== undefined)
    if (keys.length !== Object.keys(b).filter((key) => b[key] !== undefined).length) return false
    return keys.every((key) => key in b && deepEqual(a[key], b[key]))
  }
  return false
}

const at = (record: Value, key: string): Value =>
  isPlainObject(record) && key in record && record[key] !== undefined ? record[key] : MISSING

/**
 * A list of ids both sides changed: the request's additions come out and its removals go back,
 * each near where it was, around whatever was added or removed since. A request that reordered
 * the list is not merged (null): putting the old order back over a list changed since is a guess.
 */
function mergeIdList(before: string[], after: string[], current: string[]): string[] | null {
  const keptBefore = before.filter((id) => after.includes(id))
  const keptAfter = after.filter((id) => before.includes(id))
  if (keptBefore.some((id, index) => keptAfter[index] !== id)) return null
  const added = new Set(after.filter((id) => !before.includes(id)))
  const removed = before.filter((id) => !after.includes(id))
  const result = current.filter((id) => !added.has(id))
  for (const id of removed) {
    if (result.includes(id)) continue
    result.splice(Math.min(before.indexOf(id), result.length), 0, id)
  }
  return result
}

/** The value to keep at `path`, or MISSING to drop it; conflicts are collected. */
function merge(
  before: Value,
  after: Value,
  current: Value,
  path: string,
  conflicts: string[],
): Value {
  // The request did not touch it: keep what is there now.
  if (deepEqual(before, after)) return current
  // Nothing changed it since: put it back as it was.
  if (deepEqual(current, after)) return before
  // Changed since to what it was before the request: already undone.
  if (deepEqual(current, before)) return before
  if (isPlainObject(before) && isPlainObject(after) && isPlainObject(current)) {
    const result: Record<string, Json> = {}
    for (const key of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
      ...Object.keys(current),
    ])) {
      const value = merge(
        at(before, key),
        at(after, key),
        at(current, key),
        `${path}.${key}`,
        conflicts,
      )
      if (value !== MISSING) result[key] = value
    }
    return result
  }
  if (isStringArray(before) && isStringArray(after) && isStringArray(current)) {
    const merged = mergeIdList(before, after, current)
    if (merged) return merged
  }
  conflicts.push(path)
  return current
}

function collectStrings(value: Json, into: Set<string>) {
  if (typeof value === 'string') into.add(value)
  else if (Array.isArray(value)) for (const entry of value) collectStrings(entry, into)
  else if (isPlainObject(value))
    for (const entry of Object.values(value)) collectStrings(entry, into)
}

const ids = (graph: Graph) =>
  new Set(
    ID_RECORDS.flatMap((record) =>
      isPlainObject(graph[record]) ? Object.keys(graph[record]) : [],
    ),
  )

/** Takes back what turned `before` into `after` on `current`, keeping every other change. */
export function revertTurn(before: Graph, after: Graph, current: Graph): RevertResult {
  const conflicts: string[] = []
  const graph: Graph = {}
  for (const key of new Set([
    ...Object.keys(before),
    ...Object.keys(after),
    ...Object.keys(current),
  ])) {
    const value = merge(at(before, key), at(after, key), at(current, key), key, conflicts)
    if (value !== MISSING) graph[key] = value
  }
  if (conflicts.length > 0) return { ok: false, conflicts }

  // The revert must not leave a reference dangling: nothing may still name an entry it removes
  // (a wall built since on a room the request made), and nothing it puts back may name an entry
  // that is gone (a door it restores on a wall deleted since). Untouched entries are not judged.
  const kept = ids(graph)
  const removed = new Set([...ids(current)].filter((id) => !kept.has(id)))
  const vanished = new Set([...ids(before), ...ids(after)].filter((id) => !kept.has(id)))
  const dangling = new Set<string>()
  if (removed.size > 0) {
    const named = new Set<string>()
    collectStrings(graph, named)
    for (const id of removed) if (named.has(id)) dangling.add(id)
  }
  if (vanished.size > 0) {
    const named = new Set<string>()
    for (const record of ID_RECORDS) {
      const next = graph[record]
      if (!isPlainObject(next)) continue
      for (const [id, entry] of Object.entries(next)) {
        if (!deepEqual(entry, at(current[record], id))) collectStrings(entry, named)
      }
    }
    for (const key of Object.keys(graph)) {
      if (
        !(ID_RECORDS as readonly string[]).includes(key) &&
        !deepEqual(graph[key], at(current, key))
      )
        collectStrings(graph[key], named)
    }
    for (const id of vanished) if (named.has(id)) dangling.add(id)
  }
  if (dangling.size > 0) return { ok: false, conflicts: [...dangling] }
  return { ok: true, graph }
}

/** Whether a turn changed anything, so there is something to undo. */
export function turnChangedScene(turn: Pick<AssistantTurn, 'before' | 'after'>): boolean {
  return !deepEqual(turn.before, turn.after)
}

// The last request per project, kept on globalThis beside the assistant's turn queue so a
// dev-server module reload keeps it. Bounded: only the most recently used projects are kept.
const TURNS_KEY = Symbol.for('pascal.assistant.lastTurns')
const MAX_PROJECTS = 32
type TurnsGlobal = typeof globalThis & { [TURNS_KEY]?: Map<string, AssistantTurn> }

function turns(): Map<string, AssistantTurn> {
  const g = globalThis as TurnsGlobal
  g[TURNS_KEY] ??= new Map()
  return g[TURNS_KEY]
}

/** Records a finished request as the project's last one, replacing the one before. */
export function rememberTurn(sceneId: string, turn: AssistantTurn) {
  const map = turns()
  map.delete(sceneId)
  map.set(sceneId, turn)
  while (map.size > MAX_PROJECTS) map.delete(map.keys().next().value!)
}

/** The project's last request, if it came from `chatId` and changed something. */
export function lastTurn(sceneId: string, chatId: string): AssistantTurn | null {
  const turn = turns().get(sceneId)
  return turn && turn.chatId === chatId && turnChangedScene(turn) ? turn : null
}

/** Drops the project's last request once it is undone (or no longer applies). */
export function forgetTurn(sceneId: string, turn: AssistantTurn) {
  if (turns().get(sceneId) === turn) turns().delete(sceneId)
}

/** Drops whatever request the project had last: a newer one replaced it but cannot be undone. */
export function forgetLastTurn(sceneId: string) {
  turns().delete(sceneId)
}
