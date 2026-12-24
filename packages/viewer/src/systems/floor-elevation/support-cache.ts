/** A loading mesh stays dirty across many frames. Its support can depend on
 * any slab, room finish or terrain in the document. Cache only within the
 * same immutable revision and discard the cache during live previews. */
export function floorSupportCache() {
  let revision: object | null = null
  let heights = new WeakMap<object, number>()
  return (current: object | null, node: object, resolve: () => number) => {
    if (current !== revision) {
      revision = current
      heights = new WeakMap()
    }
    if (!current) return resolve()
    const height = heights.get(node)
    if (height !== undefined) return height
    const y = resolve()
    heights.set(node, y)
    return y
  }
}
