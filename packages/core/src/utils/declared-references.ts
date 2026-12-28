import {
  EXISTING_REFERENCES,
  type ExistingReference,
  type ReferenceRemapSite,
  referencesForKind,
} from '../contracts/reference-inventory'
import { coreDefinition } from '../registry/core-definitions'
import { capabilityOf, nodeRegistry } from '../registry/registry'
import type { ReferenceDeclaration } from '../registry/types'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId } from '../schema'
import { isElementNode } from '../schema/element-classes'
import { readReferenceIds } from './scene-reference-fields'

type Link = ReferenceDeclaration & Partial<Pick<ExistingReference, 'remaps' | 'dropExternal'>>

// The fields every kind may have (its wall, its support) hold for a plugin's
// kinds too, declared or not. What such a kind declares itself comes first.
const none: readonly Link[] = []
const shared = new WeakMap<readonly Link[], readonly Link[]>()
export function referencesOf(node: AnyNode): readonly Link[] {
  const own: readonly Link[] = capabilityOf(node, 'refs') ?? none
  if (coreDefinition(node).refs) return own
  let all = shared.get(own)
  if (!all) {
    const paths = new Set(own.map((ref) => ref.path))
    all = [...own, ...referencesForKind('*').filter((ref) => !paths.has(ref.path))]
    shared.set(own, all)
  }
  return all
}

const paths = new Map<string, string[]>()
function steps(path: string) {
  let split = paths.get(path)
  if (!split) {
    split = path.replaceAll('[]', '.[]').split('.')
    paths.set(path, split)
  }
  return split
}

const fields = new WeakMap<readonly Link[], Map<string, Link[]>>()
export function presentReferences(node: AnyNode) {
  const refs = referencesOf(node)
  let roots = fields.get(refs)
  if (!roots) {
    roots = new Map()
    for (const ref of refs) {
      const key = steps(ref.path)[0]!
      if (!roots.has(key)) roots.set(key, [])
      roots.get(key)!.push(ref)
    }
    fields.set(refs, roots)
  }
  const present: Link[] = []
  for (const key of Object.keys(node)) {
    const group = roots.get(key)
    if (group) present.push(...group)
  }
  return present
}

export function copyLinks(
  node: AnyNode,
  ids: ReadonlyMap<string, string>,
  site: ReferenceRemapSite,
  dropExternal = false,
) {
  // Native segments use a live node id as their assembly key. Local part
  // keys have no entry in the scene id map and stay with their owner.
  if (isElementNode(node) && node.partOf)
    node.partOf.partId = ids.get(node.partOf.partId) ?? node.partOf.partId
  const links = presentReferences(node).filter(
    (ref) =>
      ref.namespace === 'node' &&
      ref.role !== 'content' &&
      (!ref.remaps ||
        ref.remaps.includes(site) ||
        (site === 'clone-scene-graph' && ref.path.startsWith('metadata.'))) &&
      ref.path !== 'parentId' &&
      ref.path !== 'children[]' &&
      (!ref.remaps || ref.path !== 'links[].target'),
  )
  rewriteLinks(
    node,
    links,
    (id, ref: Link) =>
      ids.get(id) ??
      ((dropExternal || (site !== 'clone-scene-graph' && ref.path.endsWith('.@key'))) &&
      ref.dropExternal
        ? undefined
        : id),
  )
}

function target(ref: ReferenceDeclaration, value: string) {
  const prefix = ref.prefix ?? ''
  return value.startsWith(prefix) && !ref.sentinels?.includes(value)
    ? value.slice(prefix.length)
    : undefined
}

type Field = Record<string, unknown>
type Rewrite = (value: unknown, keys: string[]) => unknown

// Only visit owned properties of a detached copy. Bind wildcards to the same
// array entry or record field when clearing a reference's companion data.
function edit(value: unknown, path: string[], rewrite: Rewrite, keys: string[] = []): void {
  if (!value || typeof value !== 'object') return
  const [step, ...rest] = path
  if (!step) return
  const record = value as Field
  if (step === '@key') {
    if (Array.isArray(value)) return
    const entries = Object.entries(record)
    for (const [key] of entries) delete record[key]
    for (const [key, entry] of entries) {
      const next = rewrite(key, keys)
      if (typeof next === 'string')
        Object.defineProperty(record, next, {
          value: entry,
          writable: true,
          enumerable: true,
          configurable: true,
        })
    }
    return
  }
  const many = step === '[]' || step === '*'
  if (many && (step === '[]') !== Array.isArray(value)) return
  for (const key of many ? Object.keys(record).reverse() : [step]) {
    if (!Object.hasOwn(record, key)) continue
    const bound = [...keys, key]
    if (rest.length) edit(record[key], rest, rewrite, bound)
    else {
      const next = rewrite(record[key], bound)
      if (next !== undefined) record[key] = next
      else if (Array.isArray(value)) value.splice(Number(key), 1)
      else delete record[key]
    }
  }
}

/** Rewrites, in a detached value, what each `ReferencePath` leads to. */
export function editPaths(
  copy: object,
  paths: readonly string[],
  rewrite: (value: unknown) => unknown,
): void {
  for (const path of paths) edit(copy, steps(path), rewrite)
}

export function rewriteLinks(
  copy: AnyNode,
  refs: readonly ReferenceDeclaration[],
  resolve: (id: string, ref: ReferenceDeclaration) => string | undefined,
) {
  for (const ref of refs) {
    const path = steps(ref.path)
    edit(copy, path, (value, keys) => {
      if (typeof value !== 'string') return value
      const id = target(ref, value)
      if (id === undefined) return value
      const next = resolve(id, ref)
      if (next !== undefined) return (ref.prefix ?? '') + next
      for (const field of ref.dependents ?? []) {
        const dependent = [...steps(field)]
        for (let i = 0; i < dependent.length && dependent[i] === path[i] && i < keys.length; i++)
          dependent[i] = keys[i]!
        edit(copy, dependent, () => undefined)
      }
      return undefined
    })
  }
}

// Connections and level stops have transactional owners that repair both sides.
function detachable(ref: Link) {
  return (
    ref.namespace === 'node' &&
    ref.role !== 'hierarchy' &&
    ref.onDelete === 'drop' &&
    (!ref.remaps ||
      (ref.remaps.includes('delete-nodes') &&
        ref.role !== 'connection' &&
        !ref.targetKinds?.includes('level')))
  )
}
const detachableRows = EXISTING_REFERENCES.filter((ref) => ref.kind !== '#scene' && detachable(ref))

// Index inbound cascades once, before the deletion walk. A newly collected
// owner can itself own children and be the target of another cascade.
export function deletionLinks(nodes: Record<AnyNodeId, AnyNode>) {
  const cascades = new Map<string, AnyNodeId[]>()
  const kinds: string[] = []
  const detachedKinds = new Set<string>()
  for (const [kind, def] of nodeRegistry.entries()) {
    if (
      [def, ...Object.values(def.nativeRecipes ?? {})].some((d) =>
        d.capabilities.refs?.some((ref: Link) => !ref.remaps && detachable(ref)),
      )
    ) {
      detachedKinds.add(kind)
      for (const name of def.classKinds?.kinds ?? []) detachedKinds.add(name)
    }
    if (
      [def, ...Object.values(def.nativeRecipes ?? {})].some((d) =>
        d.capabilities.refs?.some((ref) => ref.onDelete === 'cascade' && !(ref as Link).remaps),
      )
    )
      kinds.push(kind, ...(def.classKinds?.kinds ?? []))
  }
  if (kinds.length)
    for (const node of queryNodes(nodes, { type: kinds })) {
      for (const ref of presentReferences(node)) {
        if (
          ref.namespace !== 'node' ||
          ref.role === 'hierarchy' ||
          ref.remaps ||
          ref.onDelete !== 'cascade'
        )
          continue
        for (const value of readReferenceIds(node, ref.path)) {
          const key = target(ref, value)
          if (key === undefined) continue
          const owners = cascades.get(key) ?? []
          owners.push(node.id)
          cascades.set(key, owners)
        }
      }
    }
  return {
    cascades,
    detach(deleted: ReadonlySet<AnyNodeId>, dirty: Set<AnyNodeId>) {
      if (!deleted.size) return
      const targets = new Set([...deleted].map((id) => nodes[id]?.type))
      for (const ref of detachableRows)
        if (
          !ref.targetKinds ||
          ref.targetKinds.some((kind) => targets.has(kind as AnyNode['type']))
        )
          detachedKinds.add(ref.kind)
      if (!detachedKinds.size) return
      for (const node of queryNodes(
        nodes,
        detachedKinds.has('*') ? {} : { type: [...detachedKinds] },
      )) {
        if (deleted.has(node.id)) continue
        const refs = presentReferences(node).filter(detachable)
        const lost = (key: string, ref: ReferenceDeclaration) => {
          const id = key as AnyNodeId
          return (
            deleted.has(id) && (!ref.targetKinds || ref.targetKinds.includes(nodes[id]?.type ?? ''))
          )
        }
        if (
          !refs.some((ref) =>
            readReferenceIds(node, ref.path).some((value) => {
              const id = target(ref, value)
              return id !== undefined && lost(id, ref)
            }),
          )
        )
          continue
        const copy = structuredClone(node)
        rewriteLinks(copy, refs, (key, ref) => (lost(key, ref) ? undefined : key))
        nodes[node.id] = copy
        dirty.add(node.id)
      }
    },
  }
}
