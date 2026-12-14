import { retainIntentIndexes } from '../intent/graph'
import { IntentIndexes } from '../intent/indexes'
import {
  BimClass,
  elementTypeFor,
  HELD_ELEMENT_CLASSES,
  isElementNode,
} from '../schema/element-classes'
import { AnyNode, type AnyNodeId, nodeKindsOf } from '../schema/types'
import {
  derivePortLinksSteps,
  linksOf,
  supportsPortLinks,
  validatePortLinkChanges,
} from '../services/port-links'
import { isPortNode, PORT_NODE_KINDS } from '../services/ports'
import { normalizeSceneRoots } from '../utils/normalize-scene-roots'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import {
  BASELINE_FAMILY_VERSIONS,
  type BuiltInKind,
  FAMILY_VERSIONS,
  familyVersionFields,
  newerFamily,
} from './family-versions'
import { collectReachableNodeIds, migrateLegacyNodes } from './legacy-scene'
import { NewerSceneVersionError, SceneUpgradeError, strictSceneUpgrades } from './upgrade-error'

export {
  BASELINE_FAMILY_VERSIONS,
  type BuiltInKind,
  FAMILY_VERSIONS,
  familyVersionFields,
  newerFamily,
  sparseFamilyVersions,
} from './family-versions'
export { NewerSceneVersionError, SceneUpgradeError } from './upgrade-error'

export type SceneQuarantine = {
  nodes: Record<string, unknown>
  versions: Record<string, number>
  links: Record<string, { parentId: string | null; index: number }>
  rootNodeIds: string[]
}
export type SceneVersionFields = {
  familyVersions?: Record<string, number>
  quarantine?: SceneQuarantine
}
export type StoredScene = SceneVersionFields & {
  nodes: Record<string, unknown>
  rootNodeIds: string[]
  materials?: Record<string, unknown>
}
export type CanonicalScene = StoredScene
export type UpgradeReport = {
  heldElements: number
  failures: SceneUpgradeError[]
  quarantined: string[]
  orphaned: string[]
}
export type UpgradeContext = { nodes: Readonly<Record<string, unknown>> }
export type FamilyUpgrader = {
  kind: BuiltInKind
  from: number
  to: number
  upgrade(node: Record<string, unknown>, ctx: UpgradeContext): Record<string, unknown>
}
export type NormalizeSceneOptions = {
  strict?: boolean
  pluginNormalizers?: readonly ((nodes: Record<string, unknown>) => Record<string, unknown>)[]
  upgraders?: readonly FamilyUpgrader[]
  versions?: Readonly<Record<string, number>>
}
const heldClasses: ReadonlySet<unknown> = new Set(HELD_ELEMENT_CLASSES)
const FAMILY_UPGRADERS: readonly FamilyUpgrader[] = [
  ...PORT_NODE_KINDS.map((kind) => ({
    kind,
    from: BASELINE_FAMILY_VERSIONS[kind],
    to: BASELINE_FAMILY_VERSIONS[kind] + 1,
    upgrade: (node: Record<string, unknown>) => node,
  })),
  ...(['duct-terminal', 'hvac-equipment', 'pipe-trap'] as const).map((kind) => ({
    kind,
    from: 2,
    to: 3,
    upgrade: (node: Record<string, unknown>) => node,
  })),
  { kind: 'procedural-item', from: 1, to: 2, upgrade: (node) => node },
  { kind: 'element', from: 5, to: 6, upgrade: (node) => node },
  ...(['spawn', 'robot', 'item', 'block', 'elevator'] as const).map((kind) => ({
    kind,
    from: BASELINE_FAMILY_VERSIONS[kind],
    to: FAMILY_VERSIONS[kind],
    upgrade: (node: Record<string, unknown>) => node,
  })),
  { kind: 'column', from: 2, to: 3, upgrade: (node) => node },
  { kind: 'shelf', from: 2, to: 3, upgrade: (node) => node },
  { kind: 'box-vent', from: 3, to: 4, upgrade: (node) => node },
  { kind: 'eyebrow-vent', from: 3, to: 4, upgrade: (node) => node },
  { kind: 'turbine-vent', from: 3, to: 4, upgrade: (node) => node },
  { kind: 'ridge-vent', from: 1, to: 2, upgrade: (node) => node },
  { kind: 'cupola', from: 4, to: 5, upgrade: (node) => node },
  { kind: 'solar-panel', from: 1, to: 2, upgrade: (node) => node },
  { kind: 'chimney', from: 1, to: 2, upgrade: (node) => node },
  { kind: 'gutter', from: 4, to: 5, upgrade: (node) => node },
  { kind: 'skylight', from: 1, to: 2, upgrade: (node) => node },

  { kind: 'wall', from: 11, to: 12, upgrade: (node) => node },
  { kind: 'element', from: 4, to: 5, upgrade: (node) => node },
  { kind: 'wall', from: 10, to: 11, upgrade: (node) => node },
  { kind: 'column', from: 1, to: 2, upgrade: (node) => node },
  {
    kind: 'structural-grid',
    from: 1,
    to: 2,
    upgrade(node, ctx) {
      const level = record(ctx.nodes[String(node.parentId)])
      if (level.type !== 'level') return node
      const building = record(ctx.nodes[String(level.parentId)])
      if (building.type !== 'building') throw new Error('Grid level has no building')
      return { ...node, parentId: building.id, showOnLevels: [level.id] }
    },
  },
  { kind: 'element', from: 3, to: 4, upgrade: (node) => node },
  { kind: 'element-type', from: 2, to: 3, upgrade: (node) => node },
  {
    kind: 'element',
    from: 2,
    to: 3,
    upgrade(node) {
      const bimClass = BimClass.parse(node.bimClass ?? node.type)
      const type = elementTypeFor(bimClass)
      if (type === node.type) return node
      const { bimClass: _bimClass, ...rest } = node
      return { ...rest, type }
    },
  },
]
const schemas: ReadonlyMap<string, (typeof AnyNode.options)[number]> = new Map(
  AnyNode.options.flatMap((schema) => nodeKindsOf(schema).map((kind) => [kind, schema] as const)),
)

export function normalizeIncomingNode(node: unknown): AnyNode {
  return AnyNode.parse(node)
}

export function familyVersionsCurrent(
  stored: Record<string, number> | undefined,
  current: Readonly<Record<string, number>> = FAMILY_VERSIONS,
): boolean {
  return (
    !newerFamily(stored, current) &&
    Object.entries(current).every(
      ([kind, version]) =>
        (stored?.[kind] ?? BASELINE_FAMILY_VERSIONS[kind as BuiltInKind]) === version,
    )
  )
}

function record(node: unknown): Record<string, unknown> {
  return node && typeof node === 'object' && !Array.isArray(node)
    ? (node as Record<string, unknown>)
    : {}
}
function childIds(node: unknown): string[] {
  const children = record(node).children
  return Array.isArray(children)
    ? children.filter((id): id is string => typeof id === 'string')
    : []
}
function parentId(node: unknown): string | null {
  const parent = record(node).parentId
  return typeof parent === 'string' ? parent : null
}
function references(node: unknown): string[] {
  const value = record(node)
  const ids: string[] = []
  for (const field of [
    'typeId',
    'hostedBy',
    'partOf',
    'supportedBy',
    'containedIn',
    'supportSlabId',
  ]) {
    if (typeof value[field] === 'string') ids.push(value[field])
    else {
      const ref = record(value[field])
      for (const key of ['hostId', 'assemblyId', 'nodeId', 'target'])
        if (typeof ref[key] === 'string') ids.push(ref[key])
    }
  }
  for (const field of ['base', 'top', 'planBinding', 'surfaceBinding']) {
    const visit = (binding: unknown) => {
      if (!binding || typeof binding !== 'object') return
      for (const [key, target] of Object.entries(binding)) {
        if (key === 'target' && typeof target === 'string') ids.push(target)
        else if (
          key === 'feature' &&
          typeof target === 'string' &&
          target.startsWith('countertop:')
        )
          ids.push(target.slice('countertop:'.length))
        else if (target && typeof target === 'object') visit(target)
      }
    }
    visit(value[field])
  }
  for (const part of Array.isArray(value.parts) ? value.parts : []) {
    const typeId = record(part).typeId
    if (typeof typeId === 'string') ids.push(typeId)
  }
  return ids
}

function* upgradeFamilySteps<T extends StoredScene>(
  scene: T,
  options: NormalizeSceneOptions,
  allowQuarantine: boolean,
  storedSource: StoredScene = scene,
): Generator<void, { scene: T & CanonicalScene; report: UpgradeReport }> {
  const strict = options.strict ?? strictSceneUpgrades()
  const current: Readonly<Record<string, number>> = options.versions ?? FAMILY_VERSIONS
  const stored: Readonly<Record<string, number>> = scene.familyVersions ?? {}
  if (newerFamily(stored, current)) throw new NewerSceneVersionError()
  const report: UpgradeReport = {
    heldElements: 0,
    failures: [],
    quarantined: [],
    orphaned: [],
  }
  if (
    familyVersionsCurrent(stored, current) &&
    !scene.quarantine &&
    !Object.values(scene.nodes).some((node) => supportsPortLinks(record(node) as AnyNode))
  ) {
    return {
      scene: withSparseVersions(scene, current),
      report,
    }
  }
  const upgraders = options.upgraders ?? FAMILY_UPGRADERS
  const original = { ...scene.nodes, ...scene.quarantine?.nodes }
  const nodes = { ...original }
  const failed = new Set<string>()
  const oldVersions: Record<string, number> = {}
  for (const [id, value] of Object.entries(original)) {
    yield
    const node = record(value)
    const family = isElementNode(node)
      ? 'element'
      : typeof node.type === 'string'
        ? node.type
        : 'unknown'
    let version =
      scene.quarantine?.versions[id] ??
      stored[family] ??
      BASELINE_FAMILY_VERSIONS[family as BuiltInKind]
    oldVersions[id] = version ?? 1
    if (scene.quarantine?.nodes[id] !== undefined) {
      const parent = scene.quarantine.links[id]?.parentId ?? parentId(node)
      if (parent && !original[parent]) {
        failed.add(id)
        report.orphaned.push(id)
        continue
      }
    }
    if (current[family] === undefined) {
      if (scene.quarantine?.nodes[id] !== undefined) failed.add(id)
      continue
    }
    if (current[family] <= BASELINE_FAMILY_VERSIONS[family as BuiltInKind]) continue
    try {
      if (version === undefined || version > current[family])
        throw new Error(`Unsupported family version ${version}`)
      let next = node
      while (version < current[family]) {
        const upgrader = upgraders.find((step) => step.kind === family && step.from === version)
        if (!upgrader || upgrader.to <= version || upgrader.to > current[family])
          throw new Error(`Missing upgrader from ${version}`)
        next = upgrader.upgrade(next, { nodes })
        version = upgrader.to
      }
      if (version !== oldVersions[id] || scene.quarantine?.nodes[id] !== undefined)
        schemas.get(String(next.type))?.parse(next)
      nodes[id] = next
    } catch (cause) {
      const error = new SceneUpgradeError(id, family, cause)
      if (strict || !allowQuarantine) throw error
      report.failures.push(error)
      failed.add(id)
    }
  }
  const legacyPorts = new Set<string>()
  for (const [id, value] of Object.entries(nodes)) {
    yield
    const node = value as AnyNode
    if (
      supportsPortLinks(node) &&
      !failed.has(id) &&
      (isPortNode(node)
        ? oldVersions[id]! <= BASELINE_FAMILY_VERSIONS[node.type]
        : !Object.hasOwn(record(original[id]), 'links'))
    )
      legacyPorts.add(id)
  }
  if (legacyPorts.size) {
    const validNodes = function* () {
      for (const [id, node] of Object.entries(nodes)) if (!failed.has(id)) yield node as AnyNode
    }
    const derived = yield* derivePortLinksSteps(validNodes())
    for (const [id, links] of derived) {
      yield
      if (legacyPorts.has(id))
        nodes[id] = { ...record(nodes[id]), links: links.filter((l) => legacyPorts.has(l.target)) }
    }
  }
  for (const [id, value] of Object.entries(nodes)) {
    yield
    if (failed.has(id) || !supportsPortLinks(value as AnyNode)) continue
    try {
      validatePortLinkChanges(
        [id],
        (key) => (failed.has(key) ? undefined : (nodes[key] as AnyNode)),
        () => undefined,
      )
    } catch (cause) {
      const error = new SceneUpgradeError(id, String(record(value).type), cause)
      if (strict || !allowQuarantine) throw error
      report.failures.push(error)
      failed.add(id)
    }
  }
  if (failed.size) {
    // Close over descendants and references, including instances of a held type.
    const dependents = new Map<string, Set<string>>()
    const depend = (target: string, id: string) => {
      let ids = dependents.get(target)
      if (!ids) {
        ids = new Set()
        dependents.set(target, ids)
      }
      ids.add(id)
    }
    for (const [id, node] of Object.entries(original)) {
      yield
      const parent = parentId(node)
      if (parent) depend(parent, id)
      for (const child of childIds(node)) depend(id, child)
      for (const target of references(node)) depend(target, id)
    }
    const pending = [...failed]
    while (pending.length) {
      yield
      const id = pending.pop()!
      for (const dependent of dependents.get(id) ?? []) {
        if (failed.has(dependent)) continue
        failed.add(dependent)
        pending.push(dependent)
      }
    }
  }
  const quarantine: SceneQuarantine = { nodes: {}, versions: {}, links: {}, rootNodeIds: [] }
  let roots = [...scene.rootNodeIds]
  for (const [id, node] of Object.entries(original)) {
    yield
    if (failed.has(id)) {
      quarantine.nodes[id] = scene.quarantine?.nodes[id] ?? storedSource.nodes[id] ?? node
      quarantine.versions[id] = oldVersions[id]!
      const parent = parentId(node)
      quarantine.links[id] = scene.quarantine?.links[id] ?? {
        parentId: parent,
        index: parent ? childIds(original[parent]).indexOf(id) : scene.rootNodeIds.indexOf(id),
      }
      if (scene.rootNodeIds.includes(id) || scene.quarantine?.rootNodeIds.includes(id))
        quarantine.rootNodeIds.push(id)
      delete nodes[id]
    } else {
      const children = childIds(nodes[id])
      if (children.some((child) => failed.has(child)))
        nodes[id] = {
          ...record(nodes[id]),
          children: children.filter((child) => !failed.has(child)),
        }
    }
  }
  roots = roots.filter((id) => !failed.has(id))
  const restored = Object.entries(scene.quarantine?.links ?? {})
    .filter(([id]) => !failed.has(id))
    .sort(([, a], [, b]) => a.index - b.index)
  for (const [id, link] of restored) {
    yield
    if (link.parentId) {
      const parent = nodes[link.parentId]
      if (!parent) continue
      const children = [...childIds(parent)]
      if (!children.includes(id)) children.splice(Math.max(0, link.index), 0, id)
      nodes[link.parentId] = { ...record(parent), children }
    } else if (scene.quarantine?.rootNodeIds.includes(id) && !roots.includes(id))
      roots.splice(Math.max(0, link.index), 0, id)
  }
  // Structural upgrades move ownership; commit both sides only after quarantine is known.
  for (const [id, node] of Object.entries(nodes)) {
    yield
    const before = parentId(original[id]),
      after = parentId(node)
    if (before === after) continue
    if (before && nodes[before])
      nodes[before] = {
        ...record(nodes[before]),
        children: childIds(nodes[before]).filter((child) => child !== id),
      }
    if (after && nodes[after])
      nodes[after] = {
        ...record(nodes[after]),
        children: [...new Set([...childIds(nodes[after]), id])],
      }
    roots = roots.filter((root) => root !== id)
    if (!after) roots.push(id)
  }
  for (const [id, value] of Object.entries(nodes)) {
    yield
    if (failed.has(id) || !supportsPortLinks(value as AnyNode)) continue
    const node = value as AnyNode
    nodes[id] = {
      ...node,
      links: linksOf(node).filter((link) => nodes[link.target] && !failed.has(link.target)),
    }
  }
  const result = withSparseVersions({ ...scene, nodes, rootNodeIds: roots }, current)
  if (failed.size) result.quarantine = quarantine
  else delete result.quarantine
  report.quarantined = [...failed]
  return { scene: result, report }
}

/** Strict API boundary: version upgrades only; no graph healing or quarantine. */
export function upgradeFamilies<T extends StoredScene>(
  scene: T,
  options: NormalizeSceneOptions = {},
): T & CanonicalScene {
  const { quarantine, ...live } = scene
  const steps = upgradeFamilySteps(live, { ...options, strict: true }, false)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return { ...step.value.scene, ...(quarantine ? { quarantine } : {}) } as T & CanonicalScene
}

/** Every stored-scene ingress enters here; replicas receive its canonical output. */
export function* normalizeSceneSteps<T extends StoredScene>(
  source: T,
  options: NormalizeSceneOptions = {},
): Generator<void, { scene: T & CanonicalScene; report: UpgradeReport }> {
  if (newerFamily(source.familyVersions, options.versions)) throw new NewerSceneVersionError()
  let scene = source
  for (const normalize of options.pluginNormalizers ?? []) {
    yield
    try {
      const nodes = normalize(scene.nodes)
      if (nodes !== scene.nodes) scene = { ...scene, nodes }
    } catch (cause) {
      const error = new SceneUpgradeError('scene', 'plugin', cause)
      console.error('[scene load] Plugin normalization failed; keeping stored nodes', error)
    }
  }
  const work = migrateLegacyNodes(scene.nodes)
  let step = work.next()
  while (!step.done) {
    yield
    step = work.next()
  }
  scene = {
    ...scene,
    nodes: step.value.nodes,
    // The wall legacy chain has now run; strict upgradeFamilies never performs this promotion.
    ...(scene.familyVersions?.wall !== undefined &&
    scene.familyVersions.wall < BASELINE_FAMILY_VERSIONS.wall
      ? { familyVersions: { ...scene.familyVersions, wall: BASELINE_FAMILY_VERSIONS.wall } }
      : {}),
    ...(Object.keys(step.value.mintedMaterials).length
      ? { materials: { ...step.value.mintedMaterials, ...scene.materials } }
      : {}),
  }
  yield
  // Stored orphans are discarded by graph normalization, not upgraded as live objects.
  // Prune them first so an obsolete schema on a deleted subtree cannot reject the load.
  const attached = { ...scene.nodes }
  for (const [id, node] of Object.entries(attached)) {
    const parent = parentId(node)
    if (parent && !attached[parent] && !scene.quarantine?.nodes[parent]) delete attached[id]
  }
  scene = { ...scene, nodes: attached }
  const result = yield* upgradeFamilySteps(scene, options, true, source)
  // Keep canonical loads copy-on-write; legacy pruning is never an operation validator.
  for (const error of result.report.failures)
    console.error('[scene load] Object held in quarantine', error)
  let nodes = result.scene.nodes
  nodes = { ...nodes }
  for (const [id, node] of Object.entries(nodes)) {
    yield
    const parent = parentId(node)
    if (parent && !nodes[parent]) delete nodes[id]
  }
  const roots = normalizeSceneRoots(nodes, result.scene.rootNodeIds)
  yield
  if (roots.length) {
    const reachable = collectReachableNodeIds(
      nodes as Record<string, AnyNode>,
      roots as AnyNodeId[],
    )
    for (const id of Object.keys(nodes)) {
      yield
      if (!reachable.has(id as AnyNodeId)) delete nodes[id]
    }
  }
  let unchangedNodes = Object.keys(nodes).length === Object.keys(source.nodes).length
  const intentIndexes = new IntentIndexes()
  // The old chain parses several families on every load. Retain unchanged objects.
  for (const [id, node] of Object.entries(nodes)) {
    yield
    if (node !== source.nodes[id] && sameSerializedValue(node, source.nodes[id]))
      nodes[id] = source.nodes[id]
    if (nodes[id] !== source.nodes[id]) unchangedNodes = false
    intentIndexes.node(undefined, nodes[id] as AnyNode)
    if (isElementNode(record(node)) && heldClasses.has(record(node).bimClass))
      result.report.heldElements++
  }
  if (unchangedNodes) nodes = source.nodes
  retainIntentIndexes(nodes, intentIndexes)
  const sameRoots =
    roots.length === result.scene.rootNodeIds.length &&
    roots.every((id, index) => id === result.scene.rootNodeIds[index])
  const canonical = {
    ...result.scene,
    nodes,
    rootNodeIds: sameRoots ? result.scene.rootNodeIds : roots,
  }
  if (
    nodes === source.nodes &&
    sameRoots &&
    !source.quarantine &&
    familyVersionsCurrent(source.familyVersions, options.versions) &&
    canonical.materials === source.materials &&
    areSemanticValuesEqual(canonical.familyVersions, source.familyVersions)
  )
    return { ...result, scene: source as T & CanonicalScene }
  return { ...result, scene: canonical }
}

export function normalizeScene<T extends StoredScene>(
  scene: T,
  options: NormalizeSceneOptions = {},
) {
  const steps = normalizeSceneSteps(scene, options)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

function withSparseVersions<T extends StoredScene>(
  scene: T,
  versions: Readonly<Record<string, number>>,
): T & CanonicalScene {
  const { familyVersions: _old, ...rest } = scene
  const fields = familyVersionFields(versions)
  return areSemanticValuesEqual(scene.familyVersions, fields.familyVersions)
    ? scene
    : ({ ...rest, ...fields } as T & CanonicalScene)
}

function sameSerializedValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const a = Object.entries(left).filter(([, value]) => value !== undefined)
  const b = Object.entries(right).filter(([, value]) => value !== undefined)
  return (
    a.length === b.length &&
    a.every(([key, value], i) => key === b[i]?.[0] && sameSerializedValue(value, b[i]?.[1]))
  )
}
