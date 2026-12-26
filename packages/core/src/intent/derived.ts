import { isNativeWall } from '../schema/element-base-kinds'
import { isGeneralElement } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import { ownsVerticalExtent } from '../systems/circulation'
import { hasElementDatums, supportsIntent } from './bindings'
import { elementParamSchema } from './parameters'

export type IntentGet = (id: string) => AnyNode | undefined
export type DerivedParts = Readonly<Record<string, readonly string[]>>
export function heightParameter(node: AnyNode, get: IntentGet): string | undefined {
  if (!isGeneralElement(node)) return undefined
  const type = node.typeId ? get(node.typeId) : undefined
  const definition = type?.type === 'element-type' ? type : undefined
  return elementParamSchema(definition, node.shapeSource ?? definition?.shapeSource).find(
    (spec) => spec.axis === 'y' && spec.kind === 'number',
  )?.id
}

/** The sole classification of authored versus resolved components. */
export function derivedParts(node: unknown, get: IntentGet = () => undefined): DerivedParts {
  if (!supportsIntent(node)) return {}
  const planBinding = 'planBinding' in node ? node.planBinding : undefined
  const base = hasElementDatums(node) ? node.base : undefined
  const top = hasElementDatums(node) ? node.top : undefined
  const result: Record<string, string[]> = {}
  if (base) result.base = ['value']
  if (top) result.top = ['value']
  if (planBinding)
    result.planBinding = planBinding.secondary
      ? ['primary.value', 'secondary.value']
      : ['primary.value']
  const position = [
    ...(planBinding ? ['x', 'z'] : []),
    ...(base && !ownsVerticalExtent(node) ? ['y'] : []),
  ].sort()
  if (position.length && 'position' in node) result.position = position
  if ('surfaceBinding' in node && node.surfaceBinding) {
    result.position = ['x', 'y', 'z']
    if ('rotation' in node && typeof node.rotation === 'number') {
      if (
        node.surfaceBinding.pose !== 'vertical' ||
        /^(ridge|eave):/.test(node.surfaceBinding.feature)
      )
        result.rotation = ['*']
    } else result.rotation = node.surfaceBinding.pose === 'vertical' ? ['x', 'z'] : ['x', 'y', 'z']
  }
  if (top && isNativeWall(node)) {
    result.height = ['*']
    // By what it follows, not by what is stored: everybody has to agree on it before it is settled.
    if (top.feature === 'underside') result.topProfile = ['*']
  }
  if (top) {
    const key = heightParameter(node, get)
    if (key) result.params = [key]
  }
  return result
}

export function projectDerivedParts(
  field: string,
  value: unknown,
  parts: readonly string[] = [],
): unknown {
  if (parts.includes('*')) return null
  if (!parts.length || value === undefined || value === null) return value
  if ((field === 'position' || field === 'rotation') && Array.isArray(value))
    return value.map((entry, index) => (parts.includes(['x', 'y', 'z'][index]!) ? 0 : entry))
  const result = structuredClone(value) as Record<string, unknown>
  for (const part of parts) {
    const path = field === 'params' ? [part] : part.split('.')
    let parent = result
    for (const key of path.slice(0, -1)) parent = parent?.[key] as Record<string, unknown>
    if (parent) delete parent[path.at(-1)!]
  }
  return result
}
export function authoredProjection(node: unknown, get?: IntentGet): Record<string, unknown>
export function authoredProjection(
  field: string,
  value: unknown,
  node: unknown,
  get?: IntentGet,
): unknown
export function authoredProjection(
  first: unknown,
  second?: unknown,
  node?: unknown,
  get?: IntentGet,
): unknown {
  if (typeof first === 'string')
    return projectDerivedParts(first, second, derivedParts(node, get)[first])
  const result = { ...(first as Record<string, unknown>) }
  const parts = derivedParts(first, second as IntentGet | undefined)
  for (const [field, mask] of Object.entries(parts)) {
    if (mask.includes('*')) delete result[field]
    else if (field in result) result[field] = projectDerivedParts(field, result[field], mask)
  }
  return result
}

/** Keep parseable mixed fields, but never apply a peer's resolved components. */
export function mergeAuthoredParts(
  field: string,
  current: unknown,
  incoming: unknown,
  parts: readonly string[] = [],
): unknown {
  if (parts.includes('*')) return current
  if (!parts.length) return incoming
  if ((field === 'position' || field === 'rotation') && Array.isArray(incoming))
    return incoming.map((entry, index) =>
      parts.includes(['x', 'y', 'z'][index]!)
        ? Array.isArray(current)
          ? current[index]
          : 0
        : entry,
    )
  const result = projectDerivedParts(field, incoming, parts) as Record<string, unknown>
  if (!result || typeof result !== 'object') return result
  for (const part of parts) {
    const path = field === 'params' ? [part] : part.split('.')
    let from = current as Record<string, unknown> | undefined,
      to = result
    for (const key of path.slice(0, -1)) {
      from = from?.[key] as Record<string, unknown> | undefined
      to = to?.[key] as Record<string, unknown>
    }
    const key = path.at(-1)!
    // An earlier round may have collapsed a plan axis; its cache still follows its authored offset.
    if (to && field === 'planBinding' && key === 'value') to[key] = to.offset
    else if (to && from?.[key] !== undefined) to[key] = from[key]
  }
  return result
}
