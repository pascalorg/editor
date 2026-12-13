import { matchesNodePredicate, type NodePredicate } from '../runtime/dependencies'
import { registerNodeDiff, registerNodeQueries } from '../runtime/node-queries'
import type { WallNode } from '../schema'
import type { AnyNode } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import {
  registerWallAdjacencyQuery,
  wallAdjacencyCandidates,
  wallAdjacencyCells,
} from '../systems/wall/wall-adjacency-index'

const nodeRecords = new WeakMap<object, () => Record<string, AnyNode>>()
const historyRoots = new WeakMap<object, { root?: RecordTree; base?: HistoryBase }>()
type HistoryBase = {
  snapshot: SceneSnapshot
  entries: Map<string, RecordTree[]>
  nodeOrder?: Map<string, number>
  indexed?: boolean
}
const NODES_PREFIX = 'nodes:'
const NODES_LIMIT = 'nodes;'

function trimToNodesRange(tree: RecordTree | undefined): RecordTree | undefined {
  while (tree) {
    if (tree.key < NODES_PREFIX) tree = tree.right
    else if (tree.key >= NODES_LIMIT) tree = tree.left
    else return tree
  }
  return undefined
}

function collectNodesInRange(tree: RecordTree | undefined, out: Set<string>): void {
  if (!tree) return
  if (tree.key < NODES_PREFIX) {
    collectNodesInRange(tree.right, out)
    return
  }
  if (tree.key >= NODES_LIMIT) {
    collectNodesInRange(tree.left, out)
    return
  }
  out.add(tree.key.slice(NODES_PREFIX.length))
  collectNodesInRange(tree.left, out)
  collectNodesInRange(tree.right, out)
}

function splitAt(
  tree: RecordTree | undefined,
  key: string,
): [RecordTree | undefined, RecordTree | undefined, RecordTree | undefined] {
  if (!tree) return [undefined, undefined, undefined]
  if (tree.key === key) return [tree.left, tree, tree.right]
  if (key < tree.key) {
    const [left, mid, right] = splitAt(tree.left, key)
    if (right === tree.left) return [left, mid, tree]
    return [left, mid, { ...tree, left: right }]
  }
  const [left, mid, right] = splitAt(tree.right, key)
  if (left === tree.right) return [tree, mid, right]
  return [{ ...tree, right: left }, mid, right]
}

function diffNodeTrees(
  a: RecordTree | undefined,
  b: RecordTree | undefined,
  out: Set<string>,
): void {
  a = trimToNodesRange(a)
  b = trimToNodesRange(b)
  if (a === b) return
  if (!a) {
    collectNodesInRange(b, out)
    return
  }
  if (!b) {
    collectNodesInRange(a, out)
    return
  }
  const [bLeft, bMid, bRight] = splitAt(b, a.key)
  if (!bMid || bMid.value !== a.value) out.add(a.key.slice(NODES_PREFIX.length))
  diffNodeTrees(a.left, bLeft, out)
  diffNodeTrees(a.right, bRight, out)
}

/** One plain dictionary per retained version, shared by document and store readers. */
export function materializeNodes(nodes: Record<string, AnyNode>): Record<string, AnyNode> {
  return nodeRecords.get(nodes)?.() ?? nodes
}

// Persistent records retain history boundaries without copying dictionaries on each edit.
// Materialization walks these records only when a consumer asks for a temporal snapshot.
type RecordTree = Readonly<{
  key: string
  value: unknown
  priority: number
  order: number
  left?: RecordTree
  right?: RecordTree
}>
function join(left?: RecordTree, right?: RecordTree): RecordTree | undefined {
  if (!left) return right
  if (!right) return left
  return left.priority < right.priority
    ? { ...left, right: join(left.right, right) }
    : { ...right, left: join(left, right.left) }
}
function partition(
  tree: RecordTree | undefined,
  key: string,
): [RecordTree | undefined, RecordTree | undefined] {
  if (!tree) return [undefined, undefined]
  if (tree.key < key) {
    const [left, right] = partition(tree.right, key)
    return [{ ...tree, right: left }, right]
  }
  const [left, right] = partition(tree.left, key)
  return [left, { ...tree, left: right }]
}
function remove(tree: RecordTree | undefined, key: string): RecordTree | undefined {
  if (!tree) return tree
  if (tree.key === key) return join(tree.left, tree.right)
  return key < tree.key
    ? { ...tree, left: remove(tree.left, key) }
    : { ...tree, right: remove(tree.right, key) }
}

function replaceValue(tree: RecordTree, key: string, value: unknown, order?: number): RecordTree {
  if (tree.key === key)
    return tree.value === value ? tree : { ...tree, value, order: order ?? tree.order }
  return key < tree.key
    ? { ...tree, left: replaceValue(tree.left!, key, value, order) }
    : { ...tree, right: replaceValue(tree.right!, key, value, order) }
}
let nextRecordOrder = 0
export class HistoryView {
  constructor(
    private readonly root?: RecordTree,
    private readonly onEnumerate?: () => void,
    private readonly base?: HistoryBase,
  ) {}
  static fromSnapshot(snapshot: SceneSnapshot, onEnumerate?: () => void): HistoryView {
    return new HistoryView(undefined, onEnumerate, { snapshot, entries: new Map() })
  }
  private baselineOrder(id: string): number | undefined {
    if (!this.base) return undefined
    if (!this.base.nodeOrder) {
      const ids = Object.keys(this.base.snapshot.nodes)
      this.base.nodeOrder = new Map(ids.map((id, index) => [id, index - ids.length]))
    }
    return this.base.nodeOrder.get(id)
  }
  private nodeOrder(id: string): number | undefined {
    const entry = this.entry(`nodes:${id}`)
    if (entry?.value === undefined) return undefined
    return entry && entry.order >= 0 ? entry.order : (this.baselineOrder(id) ?? entry?.order)
  }
  private baseEntry(key: string): RecordTree | undefined {
    if (!this.base) return undefined
    const colon = key.indexOf(':')
    const section = key.slice(0, colon)
    const id = key.slice(colon + 1)
    const snapshot = this.base.snapshot
    const record =
      section === 'scene'
        ? snapshot
        : Object.hasOwn(snapshot, section)
          ? (snapshot[section as keyof SceneSnapshot] as Record<string, unknown>)
          : undefined
    const value =
      record && Object.hasOwn(record, id) ? (record as Record<string, unknown>)[id] : undefined
    return value === undefined ? undefined : { key, value, priority: 0, order: -1 }
  }
  private baseEntries(prefix: string): RecordTree[] {
    if (!this.base) return []
    const cached = this.base.entries.get(prefix)
    if (cached) return cached
    const result: RecordTree[] = []
    const { snapshot } = this.base
    let order = Number.MIN_SAFE_INTEGER
    const push = (key: string, value: unknown) => {
      result.push({
        key,
        value,
        priority: 0,
        order: this.baselineOrder((value as AnyNode).id) ?? order++,
      })
    }
    if (prefix === 'nodes:') {
      for (const id of Object.keys(snapshot.nodes))
        push(`nodes:${id}`, snapshot.nodes[id as keyof typeof snapshot.nodes])
    } else if (prefix === 'collections:' || prefix === 'materials:') {
      const section = prefix === 'collections:' ? snapshot.collections : snapshot.materials
      for (const [id, value] of Object.entries(section)) push(`${prefix}${id}`, value)
    } else {
      if (!this.base.indexed) {
        for (const [id, node] of Object.entries(snapshot.nodes)) {
          const parent = JSON.stringify(node.parentId ?? null)
          const buckets = [
            `parent:${parent}:`,
            `kind:${JSON.stringify(node.type)}:`,
            `kind-parent:${JSON.stringify(node.type)}:${parent}:`,
          ]
          if (node.type === 'wall')
            for (const cell of wallAdjacencyCells(node) ?? ['overflow'])
              buckets.push(`wallcell:${JSON.stringify(node.parentId)}:${cell}:`)
          for (const bucket of buckets) {
            let entries = this.base.entries.get(bucket)
            if (!entries) {
              entries = []
              this.base.entries.set(bucket, entries)
            }
            entries.push({
              key: `${bucket}${id}`,
              value: node,
              priority: 0,
              order: this.baselineOrder(id)!,
            })
          }
        }
        this.base.indexed = true
      }
      return this.base.entries.get(prefix) ?? []
    }
    this.base.entries.set(prefix, result)
    return result
  }
  private entries(prefix: string): RecordTree[] {
    const result: RecordTree[] = []
    const visit = (tree?: RecordTree) => {
      if (!tree) return
      if (tree.key >= prefix) visit(tree.left)
      if (tree.key.startsWith(prefix)) result.push(tree)
      if (tree.key < `${prefix}\uffff`) visit(tree.right)
    }
    visit(this.root)
    if (this.base) {
      const merged = new Map(this.baseEntries(prefix).map((entry) => [entry.key, entry]))
      for (const entry of result) {
        if (entry.value === undefined) merged.delete(entry.key)
        else
          merged.set(entry.key, {
            ...entry,
            order:
              entry.order >= 0
                ? entry.order
                : (this.baselineOrder((entry.value as AnyNode).id) ??
                  merged.get(entry.key)?.order ??
                  entry.order),
          })
      }
      return [...merged.values()].sort((a, b) => a.order - b.order)
    }
    return result.filter((entry) => entry.value !== undefined).sort((a, b) => a.order - b.order)
  }
  private query(where: NodePredicate): AnyNode[] {
    const { type, parentId } = where
    const kinds = Array.isArray(type) ? new Set<string>(type) : undefined
    const prefixes = type
      ? [...new Set(typeof type === 'string' ? [type] : type)].map((kind) =>
          parentId !== undefined
            ? `kind-parent:${JSON.stringify(kind)}:${JSON.stringify(parentId)}:`
            : `kind:${JSON.stringify(kind)}:`,
        )
      : parentId !== undefined
        ? [`parent:${JSON.stringify(parentId)}:`]
        : ['nodes:']
    if (!type && parentId === undefined) this.onEnumerate?.()
    return prefixes
      .flatMap((prefix) => this.entries(prefix))
      .sort((a, b) => a.order - b.order)
      .map((entry) => entry.value as AnyNode)
      .filter((node) => matchesNodePredicate(node, where, kinds))
  }
  set(key: string, value: unknown): HistoryView {
    let current = this.root
    while (current && current.key !== key)
      current = key < current.key ? current.left : current.right
    current ??= this.baseEntry(key)
    const order = current?.value === undefined ? nextRecordOrder++ : current.order
    let root = this.root
    const writes = new Map<string, unknown>()
    const put = (entryKey: string, entryValue: unknown) => {
      writes.set(entryKey, entryValue)
    }
    if (key.startsWith('nodes:')) {
      const old = current?.value as AnyNode | undefined
      const next = value as AnyNode | undefined
      const wallKeys = (node: AnyNode) =>
        node.type === 'wall'
          ? (wallAdjacencyCells(node) ?? ['overflow']).map(
              (cell) => `wallcell:${JSON.stringify(node.parentId)}:${cell}:${node.id}`,
            )
          : []
      if (old) {
        for (const key of wallKeys(old)) put(key, undefined)
        put(`kind:${JSON.stringify(old.type)}:${old.id}`, undefined)
        put(
          `kind-parent:${JSON.stringify(old.type)}:${JSON.stringify(old.parentId ?? null)}:${old.id}`,
          undefined,
        )
        put(`parent:${JSON.stringify(old.parentId ?? null)}:${old.id}`, undefined)
      }
      if (next) {
        for (const key of wallKeys(next)) put(key, next)
        put(`kind:${JSON.stringify(next.type)}:${next.id}`, next)
        put(
          `kind-parent:${JSON.stringify(next.type)}:${JSON.stringify(next.parentId ?? null)}:${next.id}`,
          next,
        )
        put(`parent:${JSON.stringify(next.parentId ?? null)}:${next.id}`, next)
      }
    }
    put(key, value)
    // An index entry that stays in the same bucket is an update, not a remove/reinsert.
    // Retaining its priority and untouched subtrees keeps the next history diff local.
    for (const [entryKey, entryValue] of writes) {
      let existing = root
      while (existing && existing.key !== entryKey)
        existing = entryKey < existing.key ? existing.left : existing.right
      if (entryValue === undefined && !this.base) {
        if (existing) root = remove(root, entryKey)
      } else if (existing) {
        root = replaceValue(
          root!,
          entryKey,
          entryValue,
          existing.value === undefined && entryValue !== undefined ? order : undefined,
        )
      } else {
        const [left, right] = partition(root, entryKey)
        root = join(
          join(left, { key: entryKey, value: entryValue, priority: Math.random(), order }),
          right,
        )
      }
    }
    return new HistoryView(root, this.onEnumerate, this.base)
  }
  private entry(key: string): RecordTree | undefined {
    let tree = this.root
    while (tree) {
      if (tree.key === key) return tree
      tree = key < tree.key ? tree.left : tree.right
    }
    return this.baseEntry(key)
  }
  get(key: string): unknown {
    return this.entry(key)?.value
  }
  record<T>(section: string): Record<string, T> {
    const prefix = `${section}:`
    const keys = () => {
      if (section === 'nodes') this.onEnumerate?.()
      return this.entries(prefix).map((tree) => tree.key.slice(prefix.length))
    }
    return new Proxy({} as Record<string, T>, {
      get: (_, key) => (typeof key === 'string' ? this.get(prefix + key) : undefined),
      has: (_, key) => typeof key === 'string' && this.get(prefix + key) !== undefined,
      ownKeys: keys,
      getOwnPropertyDescriptor: (_, key) =>
        typeof key === 'string' && this.get(prefix + key) !== undefined
          ? { configurable: true, enumerable: true, value: this.get(prefix + key), writable: false }
          : undefined,
      set: () => {
        throw new Error('Document views are immutable')
      },
      deleteProperty: () => {
        throw new Error('Document views are immutable')
      },
    })
  }
  /** Immutable dictionary views; enumeration is paid for only by whole-scene readers. */
  view(): SceneSnapshot {
    const read = (key: string, fallback: unknown) => {
      const value = this.get(`scene:${key}`)
      return typeof value === 'function' ? value() : (value ?? fallback)
    }
    const nodes = this.record<AnyNode>('nodes')
    const diffAgainst = (other: object): Set<string> | undefined => {
      if (!historyRoots.has(other)) return undefined
      const changed = new Set<string>()
      const otherHistory = historyRoots.get(other)!
      if (otherHistory.base !== this.base) return undefined
      diffNodeTrees(this.root, otherHistory.root, changed)
      for (const id of changed) {
        const key = `nodes:${id}`
        let entry = otherHistory.root
        while (entry && entry.key !== key) entry = key < entry.key ? entry.left : entry.right
        const otherValue = entry ? entry.value : this.baseEntry(key)?.value
        if (this.get(key) === otherValue) changed.delete(id)
      }
      return changed
    }
    historyRoots.set(nodes, { root: this.root, base: this.base })
    registerNodeDiff(nodes, diffAgainst)
    registerNodeQueries(
      nodes,
      (where) => this.query(where),
      (id) => this.nodeOrder(id),
      { immutable: true },
    )
    registerWallAdjacencyQuery(nodes, (wall) => {
      const cells = wallAdjacencyCells(wall)
      if (!cells) return this.query({ type: 'wall', parentId: wall.parentId }) as WallNode[]
      const found = new Map<string, WallNode>()
      for (const cell of [...cells, 'overflow'])
        for (const entry of this.entries(`wallcell:${JSON.stringify(wall.parentId)}:${cell}:`)) {
          const node = entry.value as WallNode
          found.set(node.id, node)
        }
      return [...found.values()]
    })
    let plain: Record<string, AnyNode> | undefined
    nodeRecords.set(nodes, () => {
      if (!plain) {
        this.onEnumerate?.()
        plain = Object.freeze(
          Object.fromEntries(
            this.entries('nodes:').map((entry) => [entry.key.slice(6), entry.value as AnyNode]),
          ),
        )
        historyRoots.set(plain, { root: this.root, base: this.base })
        registerNodeDiff(plain, diffAgainst)
        registerNodeQueries(
          plain,
          (where) =>
            where.type || where.parentId !== undefined
              ? this.query(where)
              : Object.values(plain!).filter((node) => matchesNodePredicate(node, where)),
          (id) => this.nodeOrder(id),
          { immutable: true },
        )
        registerWallAdjacencyQuery(plain, (wall) => wallAdjacencyCandidates(nodes, wall))
      }
      return plain
    })
    return {
      nodes,
      collections: this.record('collections'),
      materials: this.record('materials'),
      get rootNodeIds() {
        return read('rootNodeIds', []) as SceneSnapshot['rootNodeIds']
      },
      ...(read('familyVersions', undefined)
        ? { familyVersions: read('familyVersions', undefined) as SceneSnapshot['familyVersions'] }
        : {}),
      ...(read('quarantine', undefined)
        ? { quarantine: read('quarantine', undefined) as SceneSnapshot['quarantine'] }
        : {}),
      installedPlugins: read('installedPlugins', []) as string[],
      hasExplicitPluginInstallState: read('hasExplicitPluginInstallState', false) as boolean,
    }
  }
  materialize(): SceneSnapshot {
    const view = this.view()
    return {
      ...view,
      nodes: { ...view.nodes },
      collections: { ...view.collections },
      materials: { ...view.materials },
    }
  }
}
