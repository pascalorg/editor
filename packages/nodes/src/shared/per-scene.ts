import type { AnyNode } from '@pascal-app/core'

const perScene = new WeakMap<object, Map<string, unknown>>()

/** What a scene says of something, worked out once for all the rows that show it. */
export function oncePerScene<T>(
  nodes: Readonly<Record<string, AnyNode>>,
  key: string,
  compute: () => T,
): T {
  let known = perScene.get(nodes)
  if (!known) {
    known = new Map()
    perScene.set(nodes, known)
  }
  if (!known.has(key)) known.set(key, compute())
  return known.get(key) as T
}
