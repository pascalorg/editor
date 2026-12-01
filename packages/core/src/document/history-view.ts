import type { SceneSnapshot } from '../store/history-control'

// Persistent records retain history boundaries without copying dictionaries on each edit.
// Materialization walks these records only when a consumer asks for a temporal snapshot.
type RecordTree = Readonly<{
  key: string
  value: unknown
  priority: number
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
export class HistoryView {
  constructor(private readonly root?: RecordTree) {}
  set(key: string, value: unknown): HistoryView {
    const without = remove(this.root, key)
    if (value === undefined) return new HistoryView(without)
    const [left, right] = partition(without, key)
    return new HistoryView(join(join(left, { key, value, priority: Math.random() }), right))
  }
  materialize(): SceneSnapshot {
    const snapshot: SceneSnapshot = {
      nodes: {},
      collections: {},
      materials: {},
      rootNodeIds: [],
      installedPlugins: [],
      hasExplicitPluginInstallState: false,
    }
    const visit = (tree?: RecordTree) => {
      if (!tree) return
      visit(tree.left)
      const split = tree.key.indexOf(':'),
        section = tree.key.slice(0, split),
        id = tree.key.slice(split + 1)
      if (section === 'nodes' || section === 'collections' || section === 'materials')
        (snapshot[section] as Record<string, unknown>)[id] = tree.value
      else
        Object.assign(snapshot, {
          [id]: typeof tree.value === 'function' ? tree.value() : tree.value,
        })
      visit(tree.right)
    }
    visit(this.root)
    return snapshot
  }
}
