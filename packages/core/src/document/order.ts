import type { AnyNodeId } from '../schema/types'

type Key = readonly [number, string]
const compare = (a: Key, b: Key) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
type Tree = Readonly<{
  key: Key
  id: AnyNodeId
  priority: number
  left?: Tree
  right?: Tree
  size: number
}>
const size = (tree?: Tree) => tree?.size ?? 0
const branch = (tree: Tree, left: Tree | undefined, right: Tree | undefined): Tree => ({
  ...tree,
  left,
  right,
  size: 1 + size(left) + size(right),
})
function merge(a?: Tree, b?: Tree): Tree | undefined {
  if (!a) return b
  if (!b) return a
  return a.priority < b.priority
    ? branch(a, a.left, merge(a.right, b))
    : branch(b, merge(a, b.left), b.right)
}
function split(tree: Tree | undefined, key: Key): [Tree | undefined, Tree | undefined] {
  if (!tree) return [undefined, undefined]
  if (compare(tree.key, key) < 0) {
    const [a, b] = split(tree.right, key)
    return [branch(tree, tree.left, a), b]
  }
  const [a, b] = split(tree.left, key)
  return [a, branch(tree, b, tree.right)]
}
function erase(tree: Tree | undefined, key: Key): Tree | undefined {
  if (!tree) return tree
  if (tree.key === key) return merge(tree.left, tree.right)
  return compare(key, tree.key) < 0
    ? { ...tree, left: erase(tree.left, key), size: tree.size - 1 }
    : { ...tree, right: erase(tree.right, key), size: tree.size - 1 }
}
function at(tree: Tree | undefined, rank: number): Tree | undefined {
  if (!tree) return undefined
  const left = size(tree.left)
  return rank === left ? tree : rank < left ? at(tree.left, rank) : at(tree.right, rank - left - 1)
}
// Lexicographic fractional keys have no fixed precision limit. Keys never end in the lowest digit.
function fraction(a = '', b?: string): string {
  let prefix = '',
    i = 0
  for (;;) {
    const lo = i < a.length ? a.charCodeAt(i) : 32
    const hi = b !== undefined && i < b.length ? b.charCodeAt(i) : 126
    if (hi - lo > 1) return prefix + String.fromCharCode(Math.floor((lo + hi) / 2))
    prefix += String.fromCharCode(lo)
    if (lo < hi) b = undefined
    i++
  }
}
function between(a?: Key, b?: Key): Key {
  if (!a) return [(b?.[0] ?? 1) - 1, '']
  if (!b) return [a[0] + 1, '']
  if (b[0] - a[0] > 1) return [Math.floor((a[0] + b[0]) / 2), '']
  return [a[0], fraction(a[1], a[0] === b[0] ? b[1] : undefined)]
}
export type OrderPosition = { previous: AnyNodeId | null; next: AnyNodeId | null }
export type OrderRoot = Tree | undefined
const arrays = new WeakMap<Tree, readonly AnyNodeId[]>()
const empty: readonly AnyNodeId[] = Object.freeze([])
export function orderArray(root: OrderRoot): readonly AnyNodeId[] {
  if (!root) return empty
  const cached = arrays.get(root)
  if (cached) return cached
  const result: AnyNodeId[] = []
  const visit = (tree?: Tree) => {
    if (tree) {
      visit(tree.left)
      result.push(tree.id)
      visit(tree.right)
    }
  }
  visit(root)
  Object.freeze(result)
  arrays.set(root, result)
  return result
}
export class NodeOrder {
  root: OrderRoot
  private readonly keys = new Map<AnyNodeId, Key>();
  /** Initial order construction is linear and can yield between every node. */
  *hydrate(ids: readonly AnyNodeId[]): Generator<void> {
    if (this.root || this.keys.size) throw new Error('Order is already initialized')
    type MutableTree = { -readonly [K in keyof Tree]: Tree[K] }
    const stack: MutableTree[] = []
    let rank = 0
    for (const id of ids) {
      if (this.keys.has(id)) throw new Error('Duplicate node in order')
      const key: Key = [rank++, '']
      this.keys.set(id, key)
      const node: MutableTree = { key, id, priority: Math.random(), size: 1 }
      while (stack.length && stack.at(-1)!.priority > node.priority) node.left = stack.pop()
      if (stack.length) stack.at(-1)!.right = node
      stack.push(node)
      yield
    }
    this.root = stack[0]
    function* measure(tree?: Tree): Generator<void> {
      if (!tree) return
      yield* measure(tree.left)
      yield* measure(tree.right)
      ;(tree as MutableTree).size = 1 + size(tree.left) + size(tree.right)
      yield
    }
    yield* measure(this.root)
    if (this.root && Object.isFrozen(ids)) arrays.set(this.root, ids)
  }
  get size() {
    return size(this.root)
  }
  has(id: AnyNodeId) {
    return this.keys.has(id)
  }
  position(id: AnyNodeId): OrderPosition | null {
    const key = this.keys.get(id)
    if (key === undefined) return null
    let tree = this.root,
      previous: AnyNodeId | null = null,
      next: AnyNodeId | null = null
    while (tree) {
      if (compare(key, tree.key) < 0) {
        next = tree.id
        tree = tree.left
      } else if (compare(key, tree.key) > 0) {
        previous = tree.id
        tree = tree.right
      } else {
        previous = at(tree.left, size(tree.left) - 1)?.id ?? previous
        next = at(tree.right, 0)?.id ?? next
        break
      }
    }
    return { previous, next }
  }
  at(rank: number) {
    return at(this.root, rank)?.id
  }
  remove(id: AnyNodeId): () => void {
    const key = this.keys.get(id),
      root = this.root
    if (key === undefined) return () => {}
    this.root = erase(this.root, key)
    this.keys.delete(id)
    return () => {
      this.root = root
      this.keys.set(id, key)
    }
  }
  insert(id: AnyNodeId, position: OrderPosition): () => void {
    const undoRemove = this.remove(id),
      root = this.root
    let before = position.next ? this.keys.get(position.next) : undefined
    const previous = position.previous ? this.keys.get(position.previous) : undefined
    // Prefer the preceding anchor so later unrecorded appends keep their relative order.
    if (previous !== undefined) {
      let tree = this.root
      before = undefined
      while (tree) {
        if (compare(tree.key, previous) > 0) {
          before = tree.key
          tree = tree.left
        } else tree = tree.right
      }
    }
    let lower = previous
    if (lower === undefined && before !== undefined) {
      let tree = this.root
      while (tree) {
        if (compare(tree.key, before) < 0) {
          lower = tree.key
          tree = tree.right
        } else tree = tree.left
      }
    }
    if (lower === undefined && before === undefined) {
      if (position.previous !== null) lower = at(this.root, this.size - 1)?.key
      else before = at(this.root, 0)?.key
    }
    const key = between(lower, before)
    const [left, right] = split(this.root, key)
    this.root = merge(merge(left, { key, id, priority: Math.random(), size: 1 }), right)
    this.keys.set(id, key)
    return () => {
      this.root = root
      this.keys.delete(id)
      undoRemove()
    }
  }
}
