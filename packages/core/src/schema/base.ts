import { z } from 'zod'
import { randomId } from '../lib/random-id'
import { CameraSchema } from './camera'
import { Provenance } from './provenance'

/**
 * Material preset name reference
 * @example 'white', 'brick', 'wood', 'glass', 'preview-valid'
 */
export const Material = z.string().optional()
/** Mints the id of a new entity from its prefix: `wall` → `wall_…`. */
export type IdAllocator = (prefix: string) => string

const idAllocators: IdAllocator[] = []

/**
 * Runs `run` with `ids` minting every id it asks `generateId` (and so every schema default) for,
 * synchronously: a detached scene allocates deterministic ids this way (`effectIds`). Outside a
 * scope, ids are random.
 */
export function withIdAllocator<T>(ids: IdAllocator, run: () => T): T {
  idAllocators.push(ids)
  try {
    return run()
  } finally {
    idAllocators.pop()
  }
}

export const generateId = <T extends string>(prefix: T): `${T}_${string}` => {
  const allocate = idAllocators.at(-1)
  return (allocate ? allocate(prefix) : `${prefix}_${randomId()}`) as `${T}_${string}`
}
export const objectId = <T extends string>(prefix: T) => {
  const schema = z.templateLiteral([`${prefix}_`, z.string()])

  return schema.default(() => generateId(prefix) as z.infer<typeof schema>)
}
export const nodeType = <T extends string>(type: T) => z.literal(type).default(type)

// Occurrence data is independent of render shape, type catalog and spatial parent.
// Imported evidence remains immutable under metadata, separate from editable values.
// Plugin hosts use JSON Schema. Keep transforms out of the stored contract.
const property = z.string().max(128)
export const Distribution = z
  .object({
    run: z.enum(['pipe', 'duct', 'cable', 'carrier']).optional(),
    discipline: z
      .enum(['Electrical', 'Plumbing', 'HVAC', 'Fire protection', 'Pipework', 'Other'])
      .optional(),
    system: property.optional(),
    material: property.optional(),
    specification: property.optional(),
    comment: z.string().max(1500).optional(),
  })
  .strict()
export type Distribution = z.infer<typeof Distribution>

export const BaseNode = z.object({
  object: z.literal('node').default('node'),
  id: z.string(), // objectId('node'), @Aymericr: Thing is if we specify objectId here, when using BaseNode.extend, TS complains that the id is not assignable to the more specific type in the extended node
  type: nodeType('node'),
  name: z.string().optional(),
  parentId: z.string().nullable().default(null),
  visible: z.boolean().optional().default(true),
  camera: CameraSchema.optional(),
  // Deliberately a record, not `z.json()`. The recursive JSON schema is the
  // most expensive member of every node that embeds it (`WallNode.parse` runs
  // ~1.5x faster without it) and, being self-referential, it also denies the
  // whole node tree zod 4.5's compiled parser: measured on `WallNode`,
  // `z.compile()` bought 1.0x with `z.json()` and 2.2x with this record.
  // Metadata is a flat bag of per-node extras, so an open object with
  // unchecked values is the whole contract we need.
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
  provenance: Provenance.optional(),
  distribution: Distribution.optional(),
})

export type BaseNode = z.infer<typeof BaseNode>
