type EditedNode = {
  type?: string
  parentId?: string | null
  elevation?: number
  height?: number
  children?: readonly unknown[]
  instanceOf?: { prototypeLevelId?: string }
}
type NodeRecord = Record<string, EditedNode | undefined>

/** Whether the compiler draws `node`. An edit of it brings its own pages, and no bake holds it. */
export type CompilerDraws = (node: object) => boolean

export type NodeDiff = {
  rootChanged: boolean
  /** Storeys to bake again. */
  changedLevels: Set<string>
  /** Storeys where only what the compiler draws was edited. */
  compiledLevels: Set<string>
}

const MAX_DEPTH = 16

function findLevelAncestor(id: string, primary: NodeRecord, fallback: NodeRecord): string | null {
  let curId: string | null | undefined = id
  let hops = 0
  while (curId && hops < MAX_DEPTH) {
    const node: NodeRecord[string] = primary[curId] ?? fallback[curId]
    if (!node) return null
    if (node.type === 'level') return curId
    curId = node.parentId
    hops++
  }
  return null
}

function hostsNative(
  node: EditedNode,
  nodes: NodeRecord,
  compilerDraws: CompilerDraws,
  depth = 0,
): boolean {
  if (!node.children?.length) return false
  if (depth === MAX_DEPTH) return true
  return node.children.some((id) => {
    const child = nodes[id as string]
    return !!child && (!compilerDraws(child) || hostsNative(child, nodes, compilerDraws, depth + 1))
  })
}

/** Children come and go with records of their own, which are looked at by themselves. */
function onlyChildrenDiffer(a: EditedNode, b: EditedNode): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof EditedNode>
  for (const key of keys) if (key !== 'children' && a[key] !== b[key]) return false
  return true
}

export function diffNodesForChangedLevels(
  prevObj: object | null,
  nextObj: object | null,
  linkedDependentsByProto?: ReadonlyMap<string, readonly string[]>,
  compilerDraws?: CompilerDraws,
): NodeDiff {
  const changedLevels = new Set<string>()
  const compiledLevels = new Set<string>()
  if (!prevObj || !nextObj || prevObj === nextObj) {
    return { rootChanged: false, changedLevels, compiledLevels }
  }
  const prev = prevObj as NodeRecord
  const next = nextObj as NodeRecord
  let rootChanged = false

  const addLevelAndDependents = (levelId: string, compiled = false) => {
    ;(compiled ? compiledLevels : changedLevels).add(levelId)
    // A linked copy is made from the pages of its prototype, and baked like native geometry.
    const deps = linkedDependentsByProto?.get(levelId)
    if (deps) for (let i = 0; i < deps.length; i++) changedLevels.add(deps[i]!)
  }

  const isCompiled = (node: EditedNode | undefined, nodes: NodeRecord) =>
    !node || (compilerDraws!(node) && !hostsNative(node, nodes, compilerDraws!))

  const markId = (id: string) => {
    const a = prev[id]
    const b = next[id]
    if (a === b) return
    const type = b?.type ?? a?.type
    if (type === 'level') {
      if (!a || !b || a.elevation !== b.elevation || a.height !== b.height) {
        rootChanged = true
        return
      }
      addLevelAndDependents(id, !!compilerDraws && onlyChildrenDiffer(a, b))
      return
    }
    const nextLevel = b ? findLevelAncestor(id, next, prev) : null
    const prevLevel = a ? findLevelAncestor(id, prev, next) : null
    if (!nextLevel && !prevLevel) {
      rootChanged = true
      return
    }
    const compiled = !!compilerDraws && isCompiled(a, prev) && isCompiled(b, next)
    if (nextLevel) addLevelAndDependents(nextLevel, compiled)
    if (prevLevel && prevLevel !== nextLevel) addLevelAndDependents(prevLevel, compiled)
  }

  for (const id in next) {
    if (next[id] !== prev[id]) markId(id)
    if (rootChanged) return { rootChanged, changedLevels, compiledLevels }
  }
  for (const id in prev) {
    if (!(id in next)) markId(id)
    if (rootChanged) return { rootChanged, changedLevels, compiledLevels }
  }
  for (const id of changedLevels) compiledLevels.delete(id)
  return { rootChanged, changedLevels, compiledLevels }
}
