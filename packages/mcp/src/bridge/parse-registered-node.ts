import {
  type AnyNode,
  isNativeConstruction,
  nodeRegistry,
  roofFamily,
  roofRelations,
  settleStructuralRelations,
} from '@pascal-app/core'
import { normalizeIncomingNode, parseStoredNode } from '@pascal-app/core/scene-migrations'
import { ANY_NODE_KINDS, type parseNode } from '@pascal-app/core/schema'
import { ZodError } from 'zod'

export const coreNodeKinds: ReadonlySet<string> = ANY_NODE_KINDS

export function parseRegisteredNode(
  node: unknown,
  get?: (id: string) => AnyNode | undefined,
): ReturnType<typeof parseNode> {
  const type = (node as { type?: unknown } | null)?.type
  if (typeof type === 'string' && !coreNodeKinds.has(type)) {
    const schema = nodeRegistry.get(type)?.schema
    if (schema) return schema.safeParse(node) as ReturnType<typeof parseNode>
  }
  try {
    if (get && isNativeConstruction(node)) {
      const draft = node as AnyNode
      if (draft.parentId && get(draft.parentId)) {
        settleStructuralRelations(
          get,
          (id) => (id === draft.id ? draft : get(id)),
          [draft.id],
          (id, fields) => {
            if (id === draft.id) node = { ...draft, ...fields }
          },
        )
      }
    }
    if (get && isNativeConstruction(node) && roofFamily.has(String(type))) {
      const draft = node as AnyNode
      if (!draft.parentId || get(draft.parentId)) {
        const projection = roofRelations(draft, get)
        const candidate = { ...draft } as Record<string, unknown>
        for (const [key, value] of Object.entries(projection)) {
          // A subsequent operation in the same patch can re-seat the assembly.
          // Nested containment is derived once from the final graph.
          if (key === 'containedIn' && value !== draft.parentId) {
            if (candidate[key] === value) candidate[key] = null
            continue
          }
          if (candidate[key] == null) candidate[key] = value
        }
        node = candidate
      }
    }
    if (get && typeof type === 'string' && coreNodeKinds.has(type)) {
      const candidate = node as AnyNode
      const parent = candidate.parentId && get(candidate.parentId)
      const retained = get(candidate.id)
      const value =
        isNativeConstruction(candidate) &&
        'containedIn' in candidate &&
        !candidate.containedIn &&
        parent &&
        ['level', 'building', 'site'].includes(parent.type)
          ? { ...candidate, containedIn: parent.id }
          : candidate
      // A new opening or flight can inherit a legacy storey id through its host.
      const container =
        isNativeConstruction(value) && 'containedIn' in value && value.containedIn
          ? get(value.containedIn)
          : parent
      if (
        retained ||
        (container &&
          !/^(level|building|site)_/.test(container.id) &&
          ['level', 'building', 'site'].includes(container.type))
      ) {
        const data = parseStoredNode(value as Record<string, unknown>, get)
        if (data) return { success: true, data: data as AnyNode }
      }
      node = value
    }
    return { success: true, data: normalizeIncomingNode(node) }
  } catch (error) {
    if (error instanceof ZodError) return { success: false, error } as ReturnType<typeof parseNode>
    throw error
  }
}
