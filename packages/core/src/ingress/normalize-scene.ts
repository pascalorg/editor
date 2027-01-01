import { ZodError } from 'zod'
import { projectBuildUp } from '../document/type-build-up'
import { spatialOwner } from '../registry/element-host'
import { circulationExtent, ownsVerticalExtent, upgradeCirculation } from '../systems/circulation'
import { parseStoredNode } from './stored-node'

export { parseStoredNode } from './stored-node'

import { IntentIndexes } from '../intent/indexes'
import { retainIntentIndexes } from '../intent/level-index'
import { roofBehavior } from '../node-behaviors/roof-relations'
import { validateParsedElementRelations } from '../registry/validate-relations'
import {
  ELEMENT_ACTIVATIONS,
  type ElementBaseKinds,
  elementBaseKind,
  isNativeConstruction,
} from '../schema/element-base-kinds'
import {
  BimClass,
  elementRole,
  elementTypeFor,
  HELD_ELEMENT_CLASSES,
  isElementIn,
  isElementNode,
} from '../schema/element-classes'
import { type LevelNode, normalizeLevelLink } from '../schema/nodes/level'
import { matchingVentType, type RoofVentRecipe, roofVentType } from '../schema/nodes/roof-vent'
import {
  absorbHeldClass,
  constructionProfile,
  isHistoricalNative,
  sourceFamily,
  upgradeNative,
} from './construction'
import {
  familyBaseline,
  retiredVent,
  SHARED_ACTIVATION_VERSIONS,
  supportedVersion,
} from './family-versions'

export { activationVersions } from './family-versions'

import { AnyNode, type AnyNodeId } from '../schema/types'
import {
  derivePortLinksSteps,
  linksOf,
  supportsPortLinks,
  validatePortLinkChanges,
} from '../services/port-links'
import { isPortNode, PORT_NODE_KINDS } from '../services/ports'
import { cutHierarchyCyclesSteps } from '../utils/cut-hierarchy-cycles'
import { migrateElementShape } from '../utils/element-shape-migration'
import { healSceneNodesSteps } from '../utils/heal-scene-graph'
import { sanitizeItemAssetUrls } from '../utils/item-asset-urls'
import { materializeNodeDefaultsSteps } from '../utils/node-defaults'
import { normalizeSceneRootSteps } from '../utils/normalize-scene-roots'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import {
  BASELINE_FAMILY_VERSIONS,
  FAMILY_VERSIONS,
  familyVersionFields,
  newerFamily,
} from './family-versions'
import { migrateLegacyNodes, reachableNodeSteps } from './legacy-scene'
import { upgradeServiceProfile, upgradeSiteUnits } from './service-units'
import { copyRecord, finishSteps } from './steps'
import { withTerrainRecords } from './terrain-records'
import { NewerSceneVersionError, SceneUpgradeError, strictSceneUpgrades } from './upgrade-error'
import { prepareWallIncidences, projectWallIncidences } from './wall-incidences'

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
  wallLinks?: Record<string, import('../schema/port-link').PortLink[]>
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
  kind: keyof typeof BASELINE_FAMILY_VERSIONS
  from: number
  to: number
  upgrade(node: Record<string, unknown>, ctx: UpgradeContext): Record<string, unknown>
}
export type NormalizeSceneOptions = {
  elementBase?: ElementBaseKinds
  strict?: boolean
  /** Imported graphs may mix current versions with old structure. Inspection leaves
   * current schema defects visible to the caller's per-node diagnostics. */
  storedGraph?: 'repair' | 'inspect' | 'fragment' | 'projection'
  pluginNormalizers?: readonly ((nodes: Record<string, unknown>) => Record<string, unknown>)[]
  upgraders?: readonly FamilyUpgrader[]
  versions?: Readonly<Record<string, number>>
}
const heldClasses: ReadonlySet<unknown> = new Set(HELD_ELEMENT_CLASSES)
const isBuilding = (node: Record<string, unknown>) => node.type === 'building'
const FAMILY_UPGRADERS: readonly FamilyUpgrader[] = [
  { kind: 'site', from: 1, to: 2, upgrade: upgradeSiteUnits },
  ...PORT_NODE_KINDS.map((kind) => ({
    kind,
    from: ELEMENT_ACTIVATIONS[kind].version - 1,
    to: ELEMENT_ACTIVATIONS[kind].version,
    upgrade: (node: Record<string, unknown>) => upgradeServiceProfile(kind, node),
  })),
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
    to: BASELINE_FAMILY_VERSIONS[kind] + 1,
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
  { kind: 'dormer', from: 4, to: 5, upgrade: (node) => node },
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
      if (!isBuilding(building)) throw new Error('Grid level has no building')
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
      const type = elementTypeFor(bimClass, undefined, {})
      if (type === node.type) return node
      const { bimClass: _bimClass, ...rest } = node
      return { ...rest, type }
    },
  },
]
export function checkSourceVersions(
  scene: StoredScene,
  current: Readonly<Record<string, number>> = FAMILY_VERSIONS,
) {
  if (newerFamily(scene.familyVersions, current)) throw new NewerSceneVersionError()
  for (const [id, version] of Object.entries(scene.quarantine?.versions ?? {})) {
    const family = sourceFamily(record(scene.quarantine?.nodes[id]))
    const maximum = supportedVersion(family, current)
    if (
      !Number.isSafeInteger(version) ||
      version < 0 ||
      (maximum !== undefined && version > maximum)
    )
      throw new NewerSceneVersionError()
  }
}

export function normalizeIncomingNode(node: unknown): AnyNode {
  return AnyNode.parse(node)
}

export function familyVersionsCurrent(
  stored: Record<string, number> | undefined,
  current: Readonly<Record<string, number>> = FAMILY_VERSIONS,
): boolean {
  return (
    !newerFamily(stored, current) &&
    !Object.keys(stored ?? {}).some((kind) => retiredVent(kind, current)) &&
    Object.entries(current).every(
      ([kind, version]) => (stored?.[kind] ?? familyBaseline(kind)) === version,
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
export function sceneDependencies(node: unknown): string[] {
  const value = record(node)
  const ids: string[] = []
  for (const field of [
    'typeId',
    'hostedBy',
    'partOf',
    'supportedBy',
    'containedIn',
    'supportSlabId',
    'wallId',
    'dormerId',
    'roofSegmentId',
    'hostRoofId',
    'hostRoofSegmentId',
    'fromLevelId',
    'toLevelId',
    'defaultLevelId',
    'deckSlabId',
    'destinationSurfaceId',
    'gutterId',
    'hostZoneId',
    'corner',
    'support',
    'attachTo',
    'attachment',
    'hostWallId',
  ]) {
    if (typeof value[field] === 'string') ids.push(value[field])
    else {
      const ref = record(value[field])
      for (const key of [
        'hostId',
        'assemblyId',
        'nodeId',
        'target',
        'partnerId',
        'roofSegmentId',
        'wallId',
        'slabId',
        'id',
      ])
        if (typeof ref[key] === 'string') ids.push(ref[key])
    }
  }
  for (const field of [
    'servedLevelIds',
    'disabledLevelIds',
    'serviceOnlyLevelIds',
    'showOnLevels',
    'zoneIds',
    'associatedZoneIds',
  ]) {
    const refs = value[field]
    if (Array.isArray(refs)) for (const ref of refs) if (typeof ref === 'string') ids.push(ref)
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
  for (const id of Object.keys(record(value.attachments))) ids.push(id)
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
  beforeRepair: StoredScene['nodes'] = scene.nodes,
): Generator<void, { scene: T & CanonicalScene; report: UpgradeReport }> {
  const strict = options.strict ?? strictSceneUpgrades()
  // A stored fragment can be detached while it waits for placement. Only
  // strict spatial documents have an owner for every historic boundary.
  const handedIn = options.strict === true && !options.storedGraph
  const spatialDocument =
    handedIn && scene.rootNodeIds.some((id) => spatialOwner(scene.nodes[id] as AnyNode, 'storey'))
  const profile = constructionProfile(options.elementBase)
  const { kinds } = profile
  const current = options.versions ?? profile.versions
  const stored: Readonly<Record<string, number>> = scene.familyVersions ?? {}
  if (newerFamily(stored, current)) throw new NewerSceneVersionError()
  const report: UpgradeReport = {
    heldElements: 0,
    failures: [],
    quarantined: [],
    orphaned: [],
  }
  const currentVersions = familyVersionsCurrent(stored, current)
  const currentOnly = currentVersions && !scene.quarantine
  const inspect = allowQuarantine && options.storedGraph === 'inspect' && currentVersions
  const parseStored = (node: Record<string, unknown>) =>
    parseStoredNode(node, (id) => scene.nodes[id], {
      profile,
      retained: allowQuarantine && !scene.quarantine?.nodes[String(node.id)],
    })
  const failed = new Set<string>()
  const invalidLinks = new Set<string>()
  if (currentOnly && !profile.active) {
    let live = scene.nodes
    // Check links during validation. A current graph never needs proximity derivation.
    for (const id in scene.nodes) {
      yield
      const node = scene.nodes[id] as AnyNode
      try {
        if (!node || typeof node.type !== 'string' || node.id !== id)
          throw new Error('Invalid node identity')
        if (!inspect) parseStored(node)
        if (supportsPortLinks(node)) {
          validatePortLinkChanges(
            [id],
            (key) => scene.nodes[key] as AnyNode,
            () => undefined,
          )
          const links = linksOf(node)
          if (links.some((link) => !scene.nodes[link.target])) {
            if (live === scene.nodes) live = yield* copyRecord(scene.nodes)
            live[id] = { ...node, links: links.filter((link) => scene.nodes[link.target]) }
          }
        }
      } catch (cause) {
        const error = new SceneUpgradeError(id, String(node?.type), cause)
        if (strict || !allowQuarantine) throw error
        report.failures.push(error)
        failed.add(id)
      }
    }
    if (!failed.size)
      return {
        scene: withSparseVersions(
          live === scene.nodes ? scene : { ...scene, nodes: live },
          current,
        ),
        report,
      }
  }
  const upgraders = options.upgraders ?? FAMILY_UPGRADERS
  const migratedNative = new Set<string>()
  const ventIds: string[] = []
  const typeIds: string[] = []
  const fail = (id: string, family: string, cause: unknown) => {
    const error = new SceneUpgradeError(id, family, cause)
    if (strict || !allowQuarantine) throw error
    report.failures.push(error)
    failed.add(id)
  }
  const original = yield* copyRecord(scene.nodes)
  for (const id in scene.quarantine?.nodes) {
    yield
    original[id] = scene.nodes[id] ?? scene.quarantine!.nodes[id]
  }
  const nodes = yield* copyRecord(original)
  const oldVersions: Record<string, number> = {}
  for (const id in original) {
    yield
    const value = original[id]
    const node = record(value)
    const family = sourceFamily(node)
    const activation = elementBaseKind(family, kinds)
    // Repair creates native records (e.g. a dormer's inline window) in the
    // pre-activation schema even if the saved family itself is already current.
    const generated = activation && !Object.hasOwn(beforeRepair, id) && !scene.quarantine?.nodes[id]
    const detachedCurrent =
      activation &&
      !generated &&
      !scene.quarantine?.nodes[id] &&
      stored[family] === undefined &&
      !isHistoricalNative(record(beforeRepair[id]), undefined, kinds)
    let version = detachedCurrent
      ? activation.version
      : generated
        ? activation.version - 1
        : (scene.quarantine?.versions[id] ?? stored[family] ?? familyBaseline(family))
    oldVersions[id] = version ?? 1
    if (scene.quarantine?.nodes[id] !== undefined) {
      const parent = scene.quarantine.links[id]?.parentId ?? parentId(node)
      if (parent && !original[parent]) {
        failed.add(id)
        report.orphaned.push(id)
        continue
      }
    }
    const retired = retiredVent(family, current)
    const destination = supportedVersion(family, current)
    if (destination === undefined) {
      if (scene.quarantine?.nodes[id] !== undefined) failed.add(id)
      continue
    }
    try {
      if (version === undefined || version > destination)
        throw new Error(`Unsupported family version ${version}`)
      let next = node
      if (
        currentVersions &&
        !scene.quarantine?.nodes[id] &&
        (retired || (family === 'element' && elementBaseKind(node.bimClass, kinds)))
      ) {
        throw new Error('Non-canonical current family tag')
      }
      while (version < destination) {
        const step = upgraders.find((step) => step.kind === family && step.from === version)
        if (step) {
          if (step.to <= version || step.to > destination)
            throw new Error(`Invalid upgrader from ${version}`)
          next = step.upgrade(next, { nodes })
          version = step.to
        } else if (
          profile.active &&
          (version + 1 === activation?.version ||
            ((family === 'element' || family === 'element-type') &&
              version + 1 === SHARED_ACTIVATION_VERSIONS[family]))
        ) {
          version++
        } else throw new Error(`Missing upgrader from ${version}`)
      }
      if (
        retired ||
        (activation &&
          oldVersions[id]! < activation.version &&
          (generated ||
            scene.quarantine?.nodes[id] !== undefined ||
            isHistoricalNative(node, stored[family], kinds)))
      ) {
        migratedNative.add(id)
        next = upgradeNative(
          next,
          profile,
          (key) => original[key] as Record<string, unknown> | undefined,
        )
      }
      if (
        spatialDocument &&
        activation?.traits.includes('joins') &&
        migratedNative.has(id) &&
        !next.containedIn
      )
        throw new Error('A wall requires a spatial container')
      if (profile.active) next = absorbHeldClass(next, kinds)
      if (retired) ventIds.push(id)
      if (family === 'element-type') typeIds.push(id)
      if (
        !profile.active &&
        (version !== oldVersions[id] || scene.quarantine?.nodes[id] !== undefined)
      )
        parseStored(next)
      nodes[id] = next
    } catch (cause) {
      fail(id, family, cause)
    }
  }
  // The old reference lived on the drop alone. Build the run half only at
  // that version boundary, after both records have been upgraded in any order.
  if (kinds.downspout && kinds.gutter)
    for (const id of migratedNative) {
      yield
      if (failed.has(id)) continue
      const node = nodes[id] as AnyNode
      const peer = roofBehavior(node)?.restorePeer?.(node, (key) =>
        failed.has(key) ? undefined : (nodes[key] as AnyNode | undefined),
      )
      if (peer) nodes[peer.id] = peer
    }
  // Port evaluation reads geometry. Hold invalid records before any such read.
  if (profile.active) {
    for (const id in nodes) {
      yield
      if (failed.has(id)) continue
      const node = record(nodes[id])
      try {
        if (node.id !== id || typeof node.type !== 'string')
          throw new Error('Invalid node identity')
        if (inspect && !scene.quarantine?.nodes[id]) continue
        const shared = elementRole(node, kinds) !== undefined
        if (!shared && isNativeConstruction(node)) throw new Error('Inactive native construction')
        // A partial public rendering has its own schema. Its unstepped
        // records need not be complete editable nodes.
        if (!shared && options.storedGraph === 'projection') continue
        // Partial records may omit fields (for instance a preview's asset).
        // Explicit values still have to pass the same checks as a full record.
        let parsed
        try {
          parsed = parseStored(node)
        } catch (error) {
          if (
            !shared &&
            options.storedGraph === 'fragment' &&
            error instanceof ZodError &&
            error.issues.every(
              ({ path }) => typeof path[0] === 'string' && node[path[0]] === undefined,
            )
          )
            continue
          throw error
        }
        if (shared) {
          // Keep unknown extension data and materialise the selected branch's defaults once.
          nodes[id] = { ...node, ...parsed }
        }
      } catch (cause) {
        if (
          cause instanceof ZodError &&
          cause.issues.every((issue) => issue.path[0] === 'links') &&
          isPortNode({ type: String(node.type) })
        )
          invalidLinks.add(id)
        fail(id, sourceFamily(record(original[id])), cause)
      }
    }
  }
  // Resolve the new limits only after siblings, supports and storeys have all
  // been parsed. A checkpoint and its first edit must agree on binding caches.
  for (const id of migratedNative) {
    yield
    const node = nodes[id] as AnyNode
    if (failed.has(id) || !ownsVerticalExtent(node) || !node.parentId || !nodes[node.parentId])
      continue
    try {
      const member = { ...node }
      upgradeCirculation(member, nodes as Record<string, AnyNode>)
      const extent = circulationExtent(member, nodes as Record<string, AnyNode>)
      if (member.base) member.base = { ...member.base, value: extent.base }
      if (member.top) member.top = { ...member.top, value: extent.top }
      nodes[id] = member
    } catch (cause) {
      fail(id, sourceFamily(record(original[id])), cause)
    }
  }
  const general = (node: AnyNode) =>
    profile.active && isElementIn(node, kinds) && !isNativeConstruction(node)
  const legacyPorts = new Set<string>()
  if (!currentOnly)
    for (const id in nodes) {
      yield
      const value = nodes[id]
      const node = value as AnyNode
      if (
        !failed.has(id) &&
        !general(node) &&
        supportsPortLinks(node) &&
        (isPortNode(node)
          ? oldVersions[id]! <= BASELINE_FAMILY_VERSIONS[node.type]
          : !Object.hasOwn(record(original[id]), 'links'))
      )
        legacyPorts.add(id)
    }
  if (legacyPorts.size) {
    const validNodes = function* () {
      for (const id in nodes)
        if (!failed.has(id) && !general(nodes[id] as AnyNode)) yield nodes[id] as AnyNode
    }
    const derived = yield* derivePortLinksSteps(validNodes())
    for (const [id, links] of derived) {
      yield
      if (legacyPorts.has(id))
        nodes[id] = { ...record(nodes[id]), links: links.filter((l) => legacyPorts.has(l.target)) }
    }
  }
  for (const id in nodes) {
    yield
    const value = nodes[id]
    if (failed.has(id) || general(value as AnyNode) || !supportsPortLinks(value as AnyNode))
      continue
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
      invalidLinks.add(id)
    }
  }
  if (profile.active && (current.element ?? 0) >= SHARED_ACTIVATION_VERSIONS.element) {
    for (const id in nodes) {
      yield
      if (failed.has(id)) continue
      const node = nodes[id] as AnyNode
      try {
        if (inspect && !scene.quarantine?.nodes[id]) continue
        // The dependency closure below holds children with a failed parent.
        // Its invalid geometry cannot provide a surface frame for this pass.
        if (node.parentId && failed.has(node.parentId)) continue
        validateParsedElementRelations(
          node,
          (key) => nodes[key] as AnyNode | undefined,
          profile,
          allowQuarantine,
          // On an unknown host, what was held stays held and a scene handed in attaches nothing.
          allowQuarantine && !scene.quarantine?.nodes[id] && !handedIn,
        )
      } catch (cause) {
        fail(id, sourceFamily(record(original[id])), cause)
      }
    }
  }
  const joins = kinds.wall
    ? yield* prepareWallIncidences(nodes, migratedNative, scene.quarantine, fail, scene.rootNodeIds)
    : []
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
    for (const id in original) {
      yield
      const node = original[id]
      yield
      const parent = parentId(node)
      if (parent) depend(parent, id)
      for (const child of childIds(node)) {
        yield
        depend(id, child)
      }
      const type = record(node).type
      if (
        profile.active &&
        typeof type === 'string' &&
        (isPortNode({ type }) ||
          elementBaseKind(type, ELEMENT_ACTIVATIONS)?.traits.includes('ports'))
      ) {
        const links = record(nodes[id]).links
        for (const link of Array.isArray(links) ? links : []) {
          if (typeof link?.target !== 'string') continue
          // A broken half belongs to its author. Healthy peers shed only that half.
          if (!original[link.target] || invalidLinks.has(id) || invalidLinks.has(link.target))
            continue
          depend(link.target, id)
          depend(id, link.target)
        }
      }
      for (const target of sceneDependencies(node)) {
        yield
        depend(target, id)
      }
    }
    const pending = [...failed]
    while (pending.length) {
      yield
      const id = pending.pop()!
      for (const dependent of dependents.get(id) ?? []) {
        yield
        if (failed.has(dependent)) continue
        failed.add(dependent)
        pending.push(dependent)
      }
    }
  }
  const quarantine: SceneQuarantine = { nodes: {}, versions: {}, links: {}, rootNodeIds: [] }
  if (kinds.wall) projectWallIncidences(joins, nodes, failed, scene.quarantine, quarantine)
  let roots = [...scene.rootNodeIds]
  // Only surviving legacy occurrences need a new type. Reuse even a user-named
  // type, choosing by id so dictionary iteration and retry order cannot affect it.
  if (ventIds.length) {
    const types = new Map<string, string>()
    const generatedRoots: string[] = []
    for (const id of typeIds) {
      yield
      const type = nodes[id]
      if (failed.has(id) || !isNativeConstruction(type)) continue
      const recipe = type.shapeSource.recipeId
      if (matchingVentType(type, recipe) && id < (types.get(recipe) ?? '\uffff'))
        types.set(recipe, id)
    }
    for (const id of ventIds) {
      yield
      if (failed.has(id)) continue
      const vent = record(nodes[id])
      if (vent.typeId || !isNativeConstruction(vent)) continue
      const recipe = vent.shapeSource.recipeId as RoofVentRecipe
      let typeId = types.get(recipe)
      if (!typeId) {
        const type = roofVentType(recipe, (key) => (failed.has(key) ? true : nodes[key]))
        typeId = type.id
        nodes[typeId] = type
        generatedRoots.push(typeId)
        types.set(recipe, typeId)
      }
      nodes[id] = { ...vent, typeId }
    }
    // JSONB reorders dictionary keys. Root order participates in the checkpoint hash.
    roots.push(...generatedRoots.sort())
  }
  for (const id in original) {
    yield
    const node = original[id]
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
      const children = childIds(parent).filter((child) => child !== id)
      children.splice(Math.max(0, link.index), 0, id)
      nodes[link.parentId] = { ...record(parent), children }
    } else if (scene.quarantine?.rootNodeIds.includes(id) && !roots.includes(id))
      roots.splice(Math.max(0, link.index), 0, id)
  }
  const records = nodes as Record<string, AnyNode>
  const read = (key: string) => records[key]
  const cache = (key: string, fields: Record<string, unknown>) => {
    records[key] = { ...records[key], ...fields } as AnyNode
  }
  // Structural upgrades move ownership; commit both sides only after quarantine is known.
  for (const id in nodes) {
    yield
    const node = nodes[id]
    if (isNativeConstruction(node)) projectBuildUp(records[id]!, read, cache)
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
  for (const id in nodes) {
    yield
    const value = nodes[id]
    if (failed.has(id) || general(value as AnyNode) || !supportsPortLinks(value as AnyNode))
      continue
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
  checkSourceVersions(scene, options.versions ?? constructionProfile(options.elementBase).versions)
  const { quarantine, ...live } = withTerrainRecords(scene)
  const steps = upgradeFamilySteps(live, { ...options, strict: true }, false)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return { ...step.value.scene, ...(quarantine ? { quarantine } : {}) } as T & CanonicalScene
}

/** Check the source before host plugins run. Their functions cannot cross the worker boundary. */
function* normalizeScenePluginSteps<T extends StoredScene>(
  source: T,
  normalizers: NormalizeSceneOptions['pluginNormalizers'],
  current: Readonly<Record<string, number>> = FAMILY_VERSIONS,
): Generator<void, T> {
  checkSourceVersions(source, current)
  let scene = source
  for (const normalize of normalizers ?? []) {
    yield
    try {
      const nodes = normalize(scene.nodes)
      if (nodes !== scene.nodes) scene = { ...scene, nodes }
    } catch (cause) {
      const error = new SceneUpgradeError('scene', 'plugin', cause)
      console.error('[scene load] Plugin normalization failed; keeping stored nodes', error)
    }
  }
  return scene
}

export function normalizeScenePlugins<T extends StoredScene>(
  source: T,
  normalizers: NonNullable<NormalizeSceneOptions['pluginNormalizers']>,
): T {
  return finishSteps(normalizeScenePluginSteps(source, normalizers))
}

function* withoutCycles<T extends StoredScene>(scene: T): Generator<void, T> {
  const nodes = yield* cutHierarchyCyclesSteps(scene.nodes, scene.rootNodeIds)
  return nodes === scene.nodes ? scene : { ...scene, nodes }
}

/** Every stored-scene ingress enters here; replicas receive its canonical output. */
export function* normalizeSceneSteps<T extends StoredScene>(
  source: T,
  options: NormalizeSceneOptions = {},
): Generator<void, { scene: T & CanonicalScene; report: UpgradeReport }> {
  const profile = constructionProfile(options.elementBase)
  const current = options.versions ?? profile.versions
  let scene = yield* normalizeScenePluginSteps(source, options.pluginNormalizers, current)
  const currentVersions = familyVersionsCurrent(scene.familyVersions, current)
  if (!currentVersions) scene = withTerrainRecords(scene)
  // A published partial view has no complete scene tree to reconcile.
  // Run the very same family steps without synthesizing omitted scene data.
  if (options.storedGraph === 'projection') {
    const result = yield* upgradeFamilySteps(scene, options, true)
    return { ...result, scene: yield* withoutCycles(result.scene) }
  }
  // A live identity wins over a stale held copy, including its version, slot and join row.
  if (scene.quarantine) {
    const held = scene.quarantine
    const collisions = Object.keys(held.nodes).filter((id) => Object.hasOwn(scene.nodes, id))
    if (collisions.length) {
      const quarantine = structuredClone(held)
      for (const id of collisions) {
        delete quarantine.nodes[id]
        delete quarantine.versions[id]
        delete quarantine.links[id]
        delete quarantine.wallLinks?.[id]
      }
      quarantine.rootNodeIds = quarantine.rootNodeIds.filter(
        (id) => !Object.hasOwn(scene.nodes, id),
      )
      scene = {
        ...scene,
        quarantine: Object.keys(quarantine.nodes).length ? quarantine : undefined,
      }
    }
  }
  const beforeRepair = scene
  const currentOnly = currentVersions && !scene.quarantine
  // Imports can declare current families while carrying only raw inputs.
  // Once the graph has derived construction, inspection must preserve the
  // authored room identities and cuts instead of deriving them a second time.
  let inspectingSnapshot = false
  if (currentOnly && options.storedGraph === 'inspect') {
    for (const id in scene.nodes) {
      yield
      const row = record(scene.nodes[id])
      if (
        row.boundary === 'auto' ||
        row.autoFromWalls === true ||
        record(row.metadata).floorOwnershipMigrated === true
      ) {
        inspectingSnapshot = true
        break
      }
    }
  }
  const currentSnapshot =
    currentOnly &&
    (!options.storedGraph || options.storedGraph === 'fragment' || inspectingSnapshot)
  // An agent sees a loop reported and edits around it, so inspection keeps it. For the rest it
  // goes before healing, which reads a loop as stale links and would drop the nodes in it.
  const inspecting = options.storedGraph === 'inspect'
  if (!currentSnapshot && !inspecting) scene = yield* withoutCycles(scene)
  if (currentSnapshot) {
    // An agent may inspect a graph with one-sided parent links. Repair its
    // hierarchy without running historical geometry migrations on live edits.
    if (options.storedGraph === 'inspect') {
      const { nodes } = yield* healSceneNodesSteps(scene.nodes)
      scene = { ...scene, nodes: nodes as typeof scene.nodes }
    }
    const defaults = yield* materializeNodeDefaultsSteps(scene.nodes, undefined, profile.schemas)
    const nodes = defaults.changed ? defaults.nodes : yield* copyRecord(defaults.nodes)
    for (const id in nodes) {
      yield
      const node = nodes[id]
      if (typeof record(node).type !== 'string') continue
      const current = sanitizeItemAssetUrls(migrateElementShape(node as AnyNode))
      const instanceOf = current.type === 'level' && normalizeLevelLink(current.instanceOf)
      nodes[id] =
        instanceOf && instanceOf !== (current as LevelNode).instanceOf
          ? ({ ...current, instanceOf } as AnyNode)
          : current
    }
    scene = { ...scene, nodes }
  } else {
    // Retry held records only in the versioned pass. Legacy repair can mint
    // children and materials, which must never escape an unsuccessful retry.
    const migrated = yield* migrateLegacyNodes(
      scene.nodes,
      source.familyVersions,
      profile,
      currentVersions,
    )
    scene = {
      ...scene,
      nodes: migrated.nodes,
      // The wall legacy chain has now run; strict upgradeFamilies never performs this promotion.
      ...(scene.familyVersions?.wall !== undefined &&
      scene.familyVersions.wall < BASELINE_FAMILY_VERSIONS.wall
        ? { familyVersions: { ...scene.familyVersions, wall: BASELINE_FAMILY_VERSIONS.wall } }
        : {}),
      ...(Object.keys(migrated.mintedMaterials).length
        ? { materials: { ...migrated.mintedMaterials, ...scene.materials } }
        : {}),
    }
  }
  yield
  if (currentVersions) scene = withTerrainRecords(scene)
  // Stored orphans are discarded by graph normalization, not upgraded as live objects.
  // Prune them first so an obsolete schema on a deleted subtree cannot reject the load.
  // The current path above always owns its dictionary. Legacy migration may return the input.
  const attached = currentSnapshot ? scene.nodes : yield* copyRecord(scene.nodes)
  for (const id in attached) {
    yield
    const node = attached[id]
    const parent = parentId(node)
    if (parent && !attached[parent] && !scene.quarantine?.nodes[parent]) delete attached[id]
  }
  scene = { ...scene, nodes: attached }
  const result = yield* upgradeFamilySteps(scene, options, true, source, beforeRepair.nodes)
  // Keep canonical loads copy-on-write; legacy pruning is never an operation validator.
  for (const error of result.report.failures)
    console.error('[scene load] Object held in quarantine', error)
  // Upgrade returns the owned dictionary or a replacement. Only records are shared.
  // The upgrade can reparent nodes and bring held records back, so their links are checked here.
  let { nodes } = inspecting ? result.scene : yield* withoutCycles(result.scene)
  for (const id in nodes) {
    yield
    const node = nodes[id]
    const parent = parentId(node)
    if (parent && !nodes[parent]) delete nodes[id]
  }
  const roots = yield* normalizeSceneRootSteps(nodes, result.scene.rootNodeIds, profile.kinds)
  yield
  if (roots.length) {
    const reachable = yield* reachableNodeSteps(
      nodes as Record<string, AnyNode>,
      roots as AnyNodeId[],
    )
    for (const id of Object.keys(nodes)) {
      yield
      if (!reachable.has(id as AnyNodeId)) delete nodes[id]
    }
  }
  let unchangedNodes = true
  let nodeCount = 0
  const intentIndexes = new IntentIndexes()
  // The old chain parses several families on every load. Retain unchanged objects.
  for (const id in nodes) {
    yield
    const node = nodes[id]
    nodeCount++
    const original = source.nodes[id]
    if (node !== original && sameSerializedValue(node, original)) nodes[id] = original
    if (nodes[id] !== original) unchangedNodes = false
    intentIndexes.node(undefined, nodes[id] as AnyNode)
    if (isElementNode(record(node)) && heldClasses.has(record(node).bimClass))
      result.report.heldElements++
  }
  if (unchangedNodes && nodeCount === Object.keys(source.nodes).length) nodes = source.nodes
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
    familyVersionsCurrent(source.familyVersions, current) &&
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

/**
 * Transfer payloads have no source storey. Detach external ownership before
 * running the document reader, retaining local hosts, assembly order and types.
 * An absent version map explicitly denotes a legacy payload.
 */
export function normalizeStoredFragment(
  records: readonly unknown[],
  rootIds: readonly string[],
  familyVersions: SceneVersionFields['familyVersions'],
  materials?: StoredScene['materials'],
) {
  const roots = new Set(rootIds)
  const nodes: Record<string, Record<string, unknown>> = Object.create(null)
  for (const raw of records) {
    const node = record(raw)
    if (
      typeof node.id !== 'string' ||
      !node.id ||
      typeof node.type !== 'string' ||
      Object.hasOwn(nodes, node.id)
    )
      throw new Error('Invalid stored fragment identity')
    nodes[node.id] = { ...node }
  }
  if (!roots.size || roots.size !== rootIds.length || rootIds.some((id) => !nodes[id]))
    throw new Error('Invalid stored fragment roots')
  for (const [id, node] of Object.entries(nodes)) {
    if (roots.has(id)) {
      node.parentId = null
      for (const key of [
        'hostedBy',
        'partOf',
        'wallId',
        'roofSegmentId',
        'dormerId',
        'roofFace',
        'dormerFace',
      ])
        delete node[key]
    }
    if ('containedIn' in node && !nodes[String(node.containedIn)]) node.containedIn = null
    if (Array.isArray(node.children)) node.children = node.children.filter((child) => nodes[child])
    if (Array.isArray(node.links)) node.links = node.links.filter((link) => nodes[link?.target])
    if (node.gutterId && !nodes[String(node.gutterId)]) {
      delete node.gutterId
      delete node.outletId
    }
    const support = record(node.support)
    if (support.roofSegmentId && !nodes[String(support.roofSegmentId)]) {
      node.support = { kind: 'level' }
      delete node.supportedBy
    }
    if (
      node.supportedBy &&
      record(node.supportedBy).nodeId !== 'ground' &&
      !nodes[String(record(node.supportedBy).nodeId)]
    ) {
      delete node.supportedBy
      delete node.supportSlabId
    }
    if (node.surfaceBinding && !nodes[String(record(node.surfaceBinding).target)]) {
      delete node.surfaceBinding
      delete node.surfaceRotation
    }
  }
  const { scene } = normalizeScene(
    { nodes, rootNodeIds: [...roots], familyVersions, materials },
    { strict: true, storedGraph: 'fragment' },
  )
  for (const id of Object.keys(nodes))
    if (!Object.hasOwn(scene.nodes, id)) throw new Error('Missing stored fragment member')
  return {
    nodes: Object.values(scene.nodes) as AnyNode[],
    familyVersions: scene.familyVersions,
    materials: scene.materials,
  }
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
