import { refuse } from '../agent-tools/refusal'
import type { AnyNode } from '../schema'
import { nodeSchemaForKind } from '../schema/compiled-node-parsers'
import { plannedFieldsOf } from '../schema/planned-field'

type Fields = Readonly<Record<string, unknown>>

/**
 * What a caller writes on a node, without the fields its planner owns (`plannedField`). Restating
 * the stored value is what sending a read node back does, and is dropped; any other is refused.
 * `stored` is the node as it stands, undefined for one being created.
 */
export function withoutPlannedFields<Data extends Fields>(
  node: Pick<AnyNode, 'id' | 'type'>,
  data: Data,
  stored?: Fields,
): Data {
  const sent = plannedFieldsOf(nodeSchemaForKind(node.type)).filter(([field]) => field in data)
  if (!sent.length) return data
  const rest: Record<string, unknown> = { ...data }
  for (const [field, what] of sent) {
    if (JSON.stringify(rest[field] ?? null) !== JSON.stringify(stored?.[field] ?? null))
      refuse('immutable_field', `"${field}" of ${node.type} "${node.id}" is ${what}`, {
        id: node.id,
        field,
      })
    delete rest[field]
  }
  return rest as Data
}
