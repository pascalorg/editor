import { finishSteps } from '../ingress/steps'
import { comparePlateComponents, floorPlateId } from '../lib/floor-plate-id'
import { remapPorchOwner } from '../lib/porch-framing-sync'
import type { NodePatch, SceneNodes } from '../lib/structure-kernel'
import {
  reconcileSceneStructureSteps,
  type SceneStructureInput,
  type SceneStructureResult,
  type StructureIdFactory,
} from '../lib/structure-reconcile'
import { zoneColorForSeed } from '../lib/zone-colors'
import { isImmutableNodeRecord } from '../runtime/node-queries'
import { changedNodeKeys, hasImmutableNodeBase } from '../runtime/record-edits'
import type { AnyNode, SlabNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { areSemanticValuesEqual } from './semantic-equal'

export function createStructureIdFactory(nodes: Record<string, unknown>) {
  const minted = new Set<string>()
  return (kind: Parameters<StructureIdFactory>[0], boundaryIds: readonly string[]) => {
    const seed = JSON.stringify([...new Set(boundaryIds)].sort())
    for (let attempt = 0; ; attempt++) {
      let hash = 0xcbf2_9ce4_8422_2325n
      for (const byte of new TextEncoder().encode(`${seed}|${kind}|${attempt}`)) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100_0000_01b3n)
      }
      const id = `${kind}_${hash.toString(36).padStart(16, '0')}`
      if (minted.has(id) || Object.hasOwn(nodes, id)) continue
      minted.add(id)
      return id
    }
  }
}

function boundaries(node: AnyNode, nodes: SceneNodes): string[] {
  if (node.type === 'zone') return [...node.boundaryWallIds, ...node.boundarySeparatorIds]
  const zoneIds = isNativeSlab(node)
    ? (node.zoneIds ?? [])
    : node.type === 'ceiling' && node.zoneId
      ? [node.zoneId]
      : []
  return [
    ...new Set(
      zoneIds.flatMap((id) => (nodes[id]?.type === 'zone' ? boundaries(nodes[id]!, nodes) : [])),
    ),
  ].sort()
}

function remapReferences<T extends object>(value: T, ids: Map<string, string>): T {
  const fields = value as Record<string, unknown>
  const changes: Record<string, unknown> = {}
  for (const key of [
    'id',
    'parentId',
    'zoneId',
    'supportSlabId',
    'deckSlabId',
    'surfaceId',
    'survivorId',
  ]) {
    const id = fields[key]
    if (typeof id === 'string' && ids.has(id)) changes[key] = ids.get(id)
  }
  // A materialized support and its authored reference must move together
  // when the kernel's provisional plate receives its final identity.
  const support = fields.supportedBy as { nodeId?: string } | undefined
  if (support?.nodeId && ids.has(support.nodeId))
    changes.supportedBy = { ...support, nodeId: ids.get(support.nodeId) }
  const surface = fields.surfaceBinding as { target?: string } | undefined
  if (surface?.target && ids.has(surface.target))
    changes.surfaceBinding = { ...surface, target: ids.get(surface.target) }
  // Only newly minted rooms are remapped; pick their colour from the final id before persistence.
  if (fields.type === 'zone' && typeof fields.id === 'string' && ids.has(fields.id))
    changes.color = zoneColorForSeed(ids.get(fields.id)!)
  const metadata = remapPorchOwner(fields.metadata as Record<string, unknown> | undefined, ids)
  if (metadata) changes.metadata = metadata
  for (const key of ['children', 'zoneIds', 'members']) {
    const references = fields[key]
    if (Array.isArray(references) && references.some((id) => ids.has(id))) {
      const mapped = references.map((id) => ids.get(id) ?? id)
      changes[key] =
        key === 'zoneIds' || (key === 'children' && fields.type === 'ceiling')
          ? mapped.sort()
          : mapped
    }
  }
  return Object.keys(changes).length ? { ...value, ...changes } : value
}

export function reconcileStructureWithStableIds(
  input: Omit<SceneStructureInput, 'mintId'>,
): SceneStructureResult {
  return finishSteps(reconcileStructureWithStableIdSteps(input))
}
export function* reconcileStructureWithStableIdSteps(
  input: Omit<SceneStructureInput, 'mintId'>,
): Generator<void, SceneStructureResult> {
  const { result, ids } = yield* planStableStructure(input)
  // Keyed plates already have their final ids. A graph with new records
  // still needs a fresh materialized dictionary and support indexes.
  if (!result.patches.some((patch) => patch.op === 'create')) return result
  return {
    ...result,
    nodes: Object.fromEntries(
      Object.entries(result.nodes).map(([id, node]) => [
        ids.get(id) ?? id,
        remapReferences(node, ids),
      ]),
    ),
    patches: stablePatches(result, ids),
    events: result.events.map((event) => remapReferences(event, ids)),
  }
}

type StructureWrites = { patches: NodePatch[]; levelMetrics: SceneStructureResult['levelMetrics'] }

/**
 * The last structure worked out. An edit is planned to be shown and asked about before it is
 * written, and its commit asks for the very same: it is worked out once. It is known by a copy of
 * what the edit makes, whose lists its caller can go on writing into, and handed out as a copy: the
 * kernel keeps the outlines of the rooms and floors that are in it.
 */
let planned: {
  previousNodes: SceneNodes
  levelIds: string[]
  /** What the edit made of each node it changed. */
  changed: ReadonlyMap<string, AnyNode | undefined>
  writes: StructureWrites
} | null = null

/** Store writers need the same generated identities as a detached graph,
 * without enumerating every unrelated record to return a materialized map. */
export function planStableStructureWrites(
  input: Omit<SceneStructureInput, 'mintId'>,
): StructureWrites {
  const { nodes, previousNodes } = input
  const levelIds = input.levelIds && [...new Set(input.levelIds)]
  // Only of a scene nobody can write into is it known later what was planned.
  const changed =
    previousNodes && levelIds && isImmutableNodeRecord(previousNodes) && hasImmutableNodeBase(nodes)
      ? new Map([...changedNodeKeys(previousNodes, nodes)].map((id) => [id, nodes[id]]))
      : null
  if (planned && changed && isPlanned(planned, previousNodes!, levelIds!, changed))
    return structuredClone(planned.writes)
  const { result, ids } = finishSteps(planStableStructure(input))
  const writes = { patches: stablePatches(result, ids), levelMetrics: result.levelMetrics }
  planned = changed && {
    previousNodes: previousNodes!,
    levelIds: levelIds!,
    changed: structuredClone(changed),
    writes,
  }
  return structuredClone(writes)
}

/** Whether the last structure was planned from the same scene, for the same storeys and edit. */
function isPlanned(
  last: NonNullable<typeof planned>,
  previousNodes: SceneNodes,
  levelIds: string[],
  changed: ReadonlyMap<string, AnyNode | undefined>,
) {
  if (levelIds.length !== last.levelIds.length) return false
  if (!levelIds.every((id) => last.levelIds.includes(id))) return false
  for (const id of changedNodeKeys(last.previousNodes, previousNodes))
    if (!areSemanticValuesEqual(last.previousNodes[id], previousNodes[id])) return false
  const after = (of: typeof changed, id: string) => (of.has(id) ? of.get(id) : previousNodes[id])
  for (const id of new Set([...last.changed.keys(), ...changed.keys()]))
    if (!areSemanticValuesEqual(after(last.changed, id), after(changed, id))) return false
  return true
}

function stablePatches(result: SceneStructureResult, ids: Map<string, string>) {
  if (!ids.size) return result.patches
  return result.patches.map((patch) =>
    patch.op === 'create'
      ? { ...patch, node: remapReferences(patch.node, ids) }
      : patch.op === 'update'
        ? { ...patch, data: remapReferences(patch.data, ids) }
        : patch,
  )
}

function* planStableStructure(input: Omit<SceneStructureInput, 'mintId'>) {
  const provisional = createStructureIdFactory(input.nodes)
  const result = yield* reconcileSceneStructureSteps({
    ...input,
    mintId: (kind) => provisional(kind, []),
  })
  const created = result.patches.flatMap((patch) => (patch.op === 'create' ? [patch.node] : []))
  if (!created.length) return { result, ids: new Map<string, string>() }
  // The kernel's mint callback receives only a kind. Resolve the owning room
  // boundaries from its completed plan, without deriving construction a second time.
  const mint = createStructureIdFactory(input.nodes)
  const ids = new Map<string, string>()
  for (const node of created.sort((a, b) => {
    const key = (n: AnyNode) =>
      JSON.stringify([n.type, boundaries(n, result.nodes), 'polygon' in n ? n.polygon : []])
    const left = key(a),
      right = key(b)
    return left < right ? -1 : left > right ? 1 : 0
  })) {
    if (node.type === 'zone' || (isNativeSlab(node) && !node.plateRole) || node.type === 'ceiling')
      ids.set(node.id, mint(node.type, boundaries(node, result.nodes)))
  }
  const components = new Map<string, number>()
  const occupied = new Set(ids.values())
  const plates = created
    .filter(
      (node): node is SlabNode =>
        isNativeSlab(node) &&
        !!node.plateRole &&
        !(
          node.plateRole === 'base' &&
          node.zoneIds?.some((id) => {
            const zone = result.nodes[id]
            return zone?.type === 'zone' && !!zone.floor?.footprint
          })
        ),
    )
    .sort((a, b) =>
      comparePlateComponents(
        { outer: a.polygon, holes: a.holes },
        { outer: b.polygon, holes: b.holes },
      ),
    )
  for (const plate of plates) {
    yield
    const zoneIds = (plate.zoneIds ?? []).map((id) => ids.get(id) ?? id).sort()
    const key = JSON.stringify([
      plate.parentId,
      plate.plateRole === 'base' ? 'base' : 'room',
      zoneIds,
    ])
    let component = components.get(key) ?? 0
    let id: string
    do {
      id = floorPlateId(plate.parentId!, plate.plateRole!, zoneIds, component++)
    } while (occupied.has(id) || Object.hasOwn(input.nodes, id))
    occupied.add(id)
    components.set(key, component)
    ids.set(plate.id, id)
  }
  return { result, ids }
}
