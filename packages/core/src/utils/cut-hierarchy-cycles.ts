import { copyRecord } from '../ingress/steps'

type Links = { parentId?: unknown; children?: unknown } | null
type Nodes = Record<string, unknown>

/**
 * Cuts the loops out of a stored scene's hierarchy, so every walk over the loaded scene ends. An
 * edit that makes a loop is refused, but a stored scene has to open. `parentId` and `children` count
 * as one graph because later load steps complete either link from the other.
 * Returns `nodes` itself when it has no loop.
 */
export function* cutHierarchyCyclesSteps<T extends Nodes>(
  nodes: T,
  rootNodeIds: readonly string[],
): Generator<void, T> {
  if (!(yield* hasLoop(nodes))) return nodes
  const cut: Nodes = yield* copyRecord(nodes)
  yield* detachParentLoops(cut, rootNodeIds)

  // Every node now hangs from a parentless one. Keep the child links that agree with that tree.
  const named = yield* namedChildren(cut)
  const seen = new Set<string>()
  for (const top of [...rootNodeIds, ...Object.keys(cut)]) {
    if (!Object.hasOwn(cut, top) || seen.has(top) || parentOf(cut, top)) continue
    seen.add(top)
    const pending = [top]
    for (const id of pending) {
      yield
      const listed = (cut[id] as Links)?.children
      if (Array.isArray(listed)) {
        const kept: unknown[] = []
        for (const child of listed) {
          yield
          if (typeof child === 'string' && Object.hasOwn(cut, child)) {
            if (seen.has(child) || (parentOf(cut, child) ?? id) !== id) continue
            seen.add(child)
            pending.push(child)
          }
          kept.push(child)
        }
        if (kept.length < listed.length) cut[id] = { ...(cut[id] as object), children: kept }
      }
      for (const child of named.get(id) ?? []) {
        yield
        if (seen.has(child)) continue
        seen.add(child)
        pending.push(child)
      }
    }
  }
  return cut as T
}

/** Moves one node of each `parentId` loop to a parent outside it that lists the node, else to none. */
function* detachParentLoops(nodes: Nodes, rootNodeIds: readonly string[]) {
  const loops = yield* parentLoops(nodes)
  if (!loops.length) return
  const named = yield* namedChildren(nodes)
  const looped = new Set(loops.flat())
  const under = new Set(looped)
  for (const id of under) {
    yield
    for (const child of named.get(id) ?? []) under.add(child)
  }
  const listedBy = new Map<string, string>()
  for (const id in nodes) {
    yield
    if (under.has(id)) continue
    for (const child of listedChildren(nodes, id)) {
      yield
      if (looped.has(child) && !listedBy.has(child)) listedBy.set(child, id)
    }
  }
  const roots = new Set(rootNodeIds)
  for (const loop of loops) {
    const id =
      loop.find((member) => listedBy.has(member)) ??
      loop.find((member) => roots.has(member)) ??
      loop[0]!
    nodes[id] = { ...(nodes[id] as object), parentId: listedBy.get(id) ?? null }
  }
}

function* parentLoops(nodes: Nodes) {
  const loops: string[][] = []
  const climbedFrom = new Map<string, string>()
  for (const start in nodes) {
    let id: string | undefined = start
    while (id && !climbedFrom.has(id)) {
      yield
      climbedFrom.set(id, start)
      id = parentOf(nodes, id)
    }
    if (!id || climbedFrom.get(id) !== start) continue
    const loop = [id]
    for (let next = parentOf(nodes, id)!; next !== id; next = parentOf(nodes, next)!) {
      yield
      loop.push(next)
    }
    loops.push(loop)
  }
  return loops
}

function* hasLoop(nodes: Nodes) {
  if ((yield* parentLoops(nodes)).length) return true
  // Only a child link that its child does not name back can close a loop now.
  let agreed = true
  for (const id in nodes) {
    yield
    for (const child of listedChildren(nodes, id)) {
      yield
      if (parentOf(nodes, child) !== id) agreed = false
    }
  }
  if (agreed) return false

  const named = yield* namedChildren(nodes)
  const above = new Map<string, number>()
  for (const id in nodes) {
    yield
    for (const child of listedChildren(nodes, id).concat(named.get(id) ?? [])) {
      yield
      above.set(child, (above.get(child) ?? 0) + 1)
    }
  }
  const ids = Object.keys(nodes)
  const clear = ids.filter((id) => !above.has(id))
  for (const id of clear) {
    yield
    for (const child of listedChildren(nodes, id).concat(named.get(id) ?? [])) {
      yield
      const left = above.get(child)! - 1
      above.set(child, left)
      if (left === 0) clear.push(child)
    }
  }
  return clear.length < ids.length
}

function listedChildren(nodes: Nodes, id: string): string[] {
  const listed = (nodes[id] as Links)?.children
  return Array.isArray(listed)
    ? listed.filter((child) => typeof child === 'string' && Object.hasOwn(nodes, child))
    : []
}

function* namedChildren(nodes: Nodes) {
  const named = new Map<string, string[]>()
  for (const id in nodes) {
    yield
    const parent = parentOf(nodes, id)
    if (!parent) continue
    const ids = named.get(parent)
    if (ids) ids.push(id)
    else named.set(parent, [id])
  }
  return named
}

function parentOf(nodes: Nodes, id: string) {
  const parent = (nodes[id] as Links)?.parentId
  return typeof parent === 'string' && Object.hasOwn(nodes, parent) ? parent : undefined
}
