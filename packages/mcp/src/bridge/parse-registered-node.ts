import { nodeRegistry } from '@pascal-app/core'
import { AnyNode, nodeKindOf, parseNode } from '@pascal-app/core/schema'

export const coreNodeKinds: ReadonlySet<string> = new Set(AnyNode.options.map(nodeKindOf))

export function parseRegisteredNode(node: unknown): ReturnType<typeof parseNode> {
  const type = (node as { type?: unknown } | null)?.type
  if (typeof type === 'string' && !coreNodeKinds.has(type)) {
    const schema = nodeRegistry.get(type)?.schema
    if (schema) return schema.safeParse(node) as ReturnType<typeof parseNode>
  }
  return parseNode(node)
}
