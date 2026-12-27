import { type AnyNode, derivePortLinks } from '@pascal-app/core'

/** Author the welded graph described by older interaction fixtures before starting an edit. */
export function linkedPortFixture<T extends Record<string, AnyNode>>(nodes: T): T {
  const derived = derivePortLinks(Object.values(nodes))
  return Object.fromEntries(
    Object.entries(nodes).map(([id, node]) => [
      id,
      derived.has(id) ? { ...node, links: derived.get(id) } : node,
    ]),
  ) as T
}
