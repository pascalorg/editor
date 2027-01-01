import { z } from 'zod'

const planned = z.registry<{ what: string }>()

/** A field that only the planner of its kind writes: `what` it is, and what a caller does instead. */
export function plannedField<Schema extends z.ZodType>(schema: Schema, what: string): Schema {
  planned.add(schema, { what })
  return schema
}

/** The planned fields of a kind's schema, each with `what` it was declared with. */
export function plannedFieldsOf(schema: z.ZodType | null): [field: string, what: string][] {
  if (!(schema instanceof z.ZodObject)) return []
  return Object.entries(schema.shape).flatMap(([field, value]): [string, string][] => {
    const entry = planned.get(value as z.ZodType)
    return entry ? [[field, entry.what]] : []
  })
}
