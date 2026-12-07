import { nodeRegistry } from '@pascal-app/core'
import { normalizeIncomingNode } from '@pascal-app/core/scene-migrations'
import { ANY_NODE_KINDS, type parseNode } from '@pascal-app/core/schema'
import { ZodError } from 'zod'

export const coreNodeKinds: ReadonlySet<string> = ANY_NODE_KINDS

export function parseRegisteredNode(node: unknown): ReturnType<typeof parseNode> {
  const type = (node as { type?: unknown } | null)?.type
  if (typeof type === 'string' && !coreNodeKinds.has(type)) {
    const schema = nodeRegistry.get(type)?.schema
    if (schema) return schema.safeParse(node) as ReturnType<typeof parseNode>
  }
  try {
    return { success: true, data: normalizeIncomingNode(node) }
  } catch (error) {
    if (error instanceof ZodError) return { success: false, error } as ReturnType<typeof parseNode>
    throw error
  }
}
