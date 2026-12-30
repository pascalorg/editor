import { EXISTING_REFERENCES } from '../contracts/reference-inventory'

/** Editable scene references with graph validators; tree and derived fields stay separate. */
export const SCENE_REFERENCE_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(
    EXISTING_REFERENCES.filter(
      (reference) =>
        reference.namespace === 'node' &&
        (reference.path === 'typeId' || reference.path.endsWith('.target')),
    ).map((reference) => [reference.path, Object.freeze([...(reference.targetKinds ?? [])])]),
  ),
)

/** Every value a `ReferencePath` leads to. */
export function readPath(source: unknown, path: string): unknown[] {
  const segments = path.replace(/\[\]/g, '.[]').split('.')
  let current: unknown[] = [source]
  for (const segment of segments) {
    current = current.flatMap((value) => {
      if (value === null || typeof value !== 'object') return []
      if (segment === '[]') return Array.isArray(value) ? value : []
      if (segment === '@key') return Array.isArray(value) ? [] : Object.keys(value)
      if (segment === '*') return Array.isArray(value) ? [] : Object.values(value)
      return [(value as Record<string, unknown>)[segment]]
    })
  }
  return current
}

export function readReferenceIds(source: unknown, path: string): string[] {
  return readPath(source, path).filter((value): value is string => typeof value === 'string')
}

/** One index for persisted references. Parent/children have separate transaction semantics. */
const byField = new Map<string, (typeof EXISTING_REFERENCES)[number][]>()
for (const row of EXISTING_REFERENCES) {
  if (
    row.kind === '#scene' ||
    row.namespace !== 'node' ||
    row.extractor !== 'path' ||
    row.role === 'hierarchy'
  )
    continue
  const key = row.path.split(/[.[]/)[0]!
  const list = byField.get(key) ?? []
  list.push(row)
  byField.set(key, list)
}
/** A field (of this kind) that holds names to compare, never nodes to resolve: a plain value. */
export function isSceneLabelField(field: string, kind?: string) {
  return EXISTING_REFERENCES.some(
    (row) =>
      row.namespace === 'label' &&
      (!kind || row.kind === '*' || row.kind === kind) &&
      row.path.split(/[.[]/)[0] === field,
  )
}
export function sceneReferenceDeclarations(field: string, kind?: string) {
  const refs = byField.get(field) ?? []
  return kind ? refs.filter((r) => r.kind === '*' || r.kind === kind) : refs
}
export function sceneReferenceTargets(field: string, value: unknown, kind?: string): string[] {
  const targets = new Set<string>()
  if (value != null)
    for (const row of sceneReferenceDeclarations(field, kind))
      for (const id of readReferenceIds({ [field]: value }, row.path))
        if (!row.sentinels?.includes(id)) targets.add(id)
  return [...targets]
}
export function membershipFields(kind: string, targetKind: string) {
  return [...byField.keys()].filter((key) =>
    sceneReferenceDeclarations(key, kind).some(
      (row) => row.role === 'membership' && row.targetKinds?.includes(targetKind),
    ),
  )
}
export const sceneSpatialKinds: Record<string, string> = Object.fromEntries(
  [...byField].flatMap(([field, rows]) => {
    const kinds = new Set(
      rows.flatMap((row) =>
        !row.path.includes('.') &&
        (row.role === 'host' || row.role === 'membership') &&
        row.targetKinds?.length === 1
          ? row.targetKinds
          : [],
      ),
    )
    return kinds.size === 1 ? [[field, [...kinds][0]!]] : []
  }),
)
