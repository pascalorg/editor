import { ZodError } from 'zod'
import { EXISTING_REFERENCES } from '../contracts/reference-inventory'
import { constructionBranch } from '../schema/construction'
import { isNativeConstruction } from '../schema/element-base-kinds'
import { elementRole } from '../schema/element-classes'
import { materializeNodeDefaultsSteps } from '../utils/node-defaults'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { type ConstructionProfile, constructionProfile } from './construction'
import { familyBaseline } from './family-versions'
import { finishSteps } from './steps'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

/** Validate a record after versioned ingress. A retained key is vouched for by
 * its graph. New creations still go through normalizeIncomingNode. */
export function parseStoredNode(
  node: Record<string, unknown>,
  get: (id: string) => unknown,
  {
    profile = constructionProfile(),
    retained = true,
    previous,
  }: {
    profile?: ConstructionProfile
    retained?: boolean
    previous?: unknown
  } = {},
): Record<string, unknown> | undefined {
  const { schemas, kinds } = profile
  const schema = schemas.get(String(node.type))
  if (!schema) return
  const parsed = schema.safeParse(node)
  if (parsed.success) return parsed.data
  // Old documents may carry arbitrary IDs, untyped child orders or missing
  // fields on records predating versioned ingress. Keep those values on reload.
  // Writes still validate the full schema and the dictionary key must match.
  const native: boolean = isNativeConstruction(node)
  const role = elementRole(node, kinds)
  const legacy = retained && (!role || (role === 'occurrence' && native))
  const issues = parsed.error.issues.filter((issue) => {
    const { code, path } = issue
    const [field, index] = path
    // A derived membership can acquire an old id after load. Its graph
    // target must prove the kind that a freshly minted prefix would imply.
    if (
      legacy &&
      code === 'invalid_format' &&
      issue.format === 'template_literal' &&
      path.length === 2 &&
      typeof field === 'string' &&
      typeof index === 'number' &&
      Array.isArray(node[field])
    ) {
      const id = node[field][index]
      const target = typeof id === 'string' && id ? record(get(id)) : undefined
      if (
        target &&
        target.id === id &&
        EXISTING_REFERENCES.some(
          (ref) =>
            ref.kind === node.type &&
            ref.namespace === 'node' &&
            ref.role === 'membership' &&
            ref.path === `${field}[]` &&
            typeof target.type === 'string' &&
            ref.targetKinds?.includes(target.type),
        )
      )
        return false
    }
    if (
      previous &&
      typeof field === 'string' &&
      !['id', 'children', 'containedIn'].includes(field) &&
      !areSemanticValuesEqual(node[field], record(previous)[field])
    )
      return true
    // Older unstepped families never validated enum or generator literals.
    // They remain readable even after the document version table is stamped.
    if (
      legacy &&
      code === 'invalid_value' &&
      typeof field === 'string' &&
      field !== 'type' &&
      (profile.versions[String(node.type)] === familyBaseline(String(node.type)) ||
        (native && field === 'doorCategory')) &&
      (typeof node[field] === 'string' || typeof node[field] === 'number')
    )
      return false
    if (
      legacy &&
      field === 'id' &&
      typeof node.id === 'string' &&
      node.id.length &&
      record(get(node.id)).id === node.id
    )
      return false
    if (
      legacy &&
      field === 'children' &&
      Array.isArray(node.children) &&
      node.children.every((id) => typeof id === 'string')
    )
      return false
    if (
      legacy &&
      native &&
      field === 'containedIn' &&
      typeof node.containedIn === 'string' &&
      record(get(node.containedIn)).id === node.containedIn
    )
      return false
    if (
      legacy &&
      (code === 'invalid_type' || code === 'invalid_value' || code === 'invalid_union') &&
      typeof field === 'string' &&
      (node[field] == null ||
        path.reduce<unknown>(
          (value, key) =>
            value && typeof value === 'object'
              ? (value as Record<PropertyKey, unknown>)[key]
              : undefined,
          node,
        ) === null) &&
      (profile.versions[String(node.type)] === familyBaseline(String(node.type)) ||
        constructionBranch(schema, node).shape[field]?.safeParse(undefined).success)
    )
      return false
    // Hosts validate their own reciprocal plugin children on strict writes.
    if (field !== 'children' || typeof index !== 'number' || !Array.isArray(node.children))
      return true
    const id = node.children[index]
    if (typeof id !== 'string') return true
    const child = record(get(id))
    return (
      child.id !== id ||
      child.parentId !== node.id ||
      typeof child.type !== 'string' ||
      !child.type ||
      schemas.has(child.type)
    )
  })
  if (!issues.length) {
    const id = String(node.id)
    return finishSteps(materializeNodeDefaultsSteps({ [id]: node }, undefined, schemas)).nodes[id]
  }
  // A stored source identity may exceed today's writer caps. Keep it verbatim
  // while still applying all other schema checks and defaults.
  if (
    !retained ||
    (previous && !areSemanticValuesEqual(node.provenance, record(previous).provenance)) ||
    issues.some((issue) => issue.code !== 'too_big' || issue.path[0] !== 'provenance')
  )
    throw issues.length === parsed.error.issues.length ? parsed.error : new ZodError(issues)
  const { provenance, ...fields } = node
  return { ...parseStoredNode(fields, get, { profile, retained }), provenance }
}

/** The document also supports incomplete fragments during repair. An edit
 * to a readable node must never make it unreadable. */
export function validateStoredEdit(
  node: Record<string, unknown>,
  previous: Record<string, unknown>,
  get: (id: string) => unknown,
) {
  try {
    parseStoredNode(node, get)
  } catch (error) {
    if (!(error instanceof ZodError)) throw error
    try {
      parseStoredNode(previous, get)
    } catch (prior) {
      if (prior instanceof ZodError) return
      throw prior
    }
    throw error
  }
}
