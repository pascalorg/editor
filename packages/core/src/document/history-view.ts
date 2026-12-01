import type { SceneSnapshot } from '../store/history-control'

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
let nextRecordOrder = 0
export class HistoryView {
  constructor(private readonly root?: RecordTree) {}
  set(key: string, value: unknown): HistoryView {
    let current = this.root
    while (current && current.key !== key)
      current = key < current.key ? current.left : current.right
    const order = current?.order ?? nextRecordOrder++
    const without = remove(this.root, key)
    if (value === undefined) return new HistoryView(without)
    const [left, right] = partition(without, key)
    return new HistoryView(join(join(left, { key, value, priority: Math.random(), order }), right))
  }
  get(key: string): unknown {
    let tree = this.root
    while (tree) {
      if (tree.key === key) return tree.value
      tree = key < tree.key ? tree.left : tree.right
    }
    return undefined
  }
  record<T>(section: string): Record<string, T> {
    const prefix = `${section}:`
    const keys = () => {
      const result: RecordTree[] = []
      const visit = (tree?: RecordTree) => {
        if (!tree) return
        if (tree.key >= prefix) visit(tree.left)
        if (tree.key.startsWith(prefix)) result.push(tree)
        if (tree.key < `${prefix}\uffff`) visit(tree.right)
      }
      visit(this.root)
      return result.sort((a, b) => a.order - b.order).map((tree) => tree.key.slice(prefix.length))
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
    return {
      nodes: this.record('nodes'),
      collections: this.record('collections'),
      materials: this.record('materials'),
      get rootNodeIds() {
        return read('rootNodeIds', []) as SceneSnapshot['rootNodeIds']
      },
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
