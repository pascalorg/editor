import {
  type AnyNode,
  type AnyNodeId,
  assertDerivedNodeWrites,
  cloneNodesInto,
  collectionIdsOf,
  type ElementTypeNode,
  generateId,
  generateSceneMaterialId,
  getArtifactStore,
  getDoorHeadroom,
  isDerivedNode,
  isElementNode,
  isNativeConstruction,
  isNativeDoor,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  isNodeDuplicable,
  isStoreyContent,
  type LevelNode,
  nodeRegistry,
  type ParsedBuildJson,
  remapElementReferences,
  runAsSingleSceneHistoryStep,
  SceneMaterial,
  type SceneMaterialId,
  sceneRoles,
  scriptedSize,
  seatRoofs,
  storeyOf,
  useScene,
  validateWallOpeningSpans,
  type WallNode,
} from '@pascal-app/core'
import { clampDoorToWall, clampWindowToWall } from '@pascal-app/core/building'
import {
  familyVersionFields,
  normalizeStoredFragment,
  parseStoredNode,
  type SceneVersionFields,
} from '@pascal-app/core/scene-migrations'
import { ANY_NODE_KINDS } from '@pascal-app/core/schema'
import { useViewer } from '@pascal-app/viewer'
import useFloorplanMode from '../store/use-floorplan-mode'
import { type CarriedCopies, carryCopies, writeCopies } from './carried-copies'
import { putAway } from './in-hand'
import { referencedSceneMaterialIds, remapSceneMaterialRefs } from './scene-material-refs'

type ClipboardPayload = SceneVersionFields & {
  copiedAt: number
  materials: SceneMaterial[]
  nodes: AnyNode[]
  /** The project copied from, where the scripted nodes' artifacts live. */
  projectId: string | null
  rootIds: AnyNodeId[]
}

export type PasteResult = {
  /** A geometric refusal cancels the whole paste before materials or nodes are added. */
  blockedBy?: 'opening-span' | 'floor'
  createdMaterialIds: SceneMaterialId[]
  /** The copies in hand, when they were asked for to be carried. */
  carried?: CarriedCopies
  pastedIds: AnyNodeId[]
  /** Scripted nodes left out (with what they host): their artifacts could not come from the project they were copied from. */
  refusedIds: AnyNodeId[]
  /** Why they were left out, when any were. */
  refusal: PasteRefusal | null
  skippedIds: AnyNodeId[]
}

/**
 * `no-access`: the source project cannot be read any more (removed from it,
 * deleted, made private, another account). `no-copies`: its geometry is
 * readable but this script version cannot be copied. `failed`: the copy itself failed.
 */
export type PasteRefusal = 'no-access' | 'no-copies' | 'failed'

type Refused = { ids: ReadonlySet<AnyNodeId>; reason: PasteRefusal | null }
const NONE_REFUSED: Refused = { ids: new Set(), reason: null }

const SYSTEM_CLIPBOARD_KIND = 'pascal.scene-nodes'
const SYSTEM_CLIPBOARD_VERSION = 1

const COPYABLE_ROOT_TYPES = new Set<AnyNode['type']>([
  'wall',
  'fence',
  'door',
  'window',
  'column',
  'item',
  'slab',
  'ceiling',
  'roof',
  'stair',
  'spawn',
  'zone',
  'cabinet',
  'cabinet-module',
  'measurement',
])

let clipboardPayload: ClipboardPayload | null = null
let pendingSystemClipboardWrite: Promise<boolean> | null = null
const subscribers = new Set<() => void>()

function notifySubscribers() {
  for (const subscriber of subscribers) {
    subscriber()
  }
}

export function subscribeEditorClipboard(subscriber: () => void) {
  subscribers.add(subscriber)
  return () => {
    subscribers.delete(subscriber)
  }
}

export function getEditorClipboardSnapshot() {
  return clipboardPayload
}

export function hasEditorClipboard() {
  return !!clipboardPayload && clipboardPayload.rootIds.length > 0
}

function collectSubtreeIds(
  nodes: Record<AnyNodeId, AnyNode>,
  rootId: AnyNodeId,
  ids: Set<AnyNodeId>,
) {
  if (ids.has(rootId)) return
  const node = nodes[rootId]
  if (!node || isDerivedNode(node)) return
  ids.add(rootId)
  if (isElementNode(node) && node.typeId) collectSubtreeIds(nodes, node.typeId, ids)
  if ('parts' in node && Array.isArray(node.parts))
    for (const part of node.parts) if (part.typeId) collectSubtreeIds(nodes, part.typeId, ids)

  if ('children' in node && Array.isArray(node.children)) {
    for (const childId of node.children as AnyNodeId[]) {
      collectSubtreeIds(nodes, childId, ids)
    }
  }
}

function hasSelectedAncestor(
  nodes: Record<AnyNodeId, AnyNode>,
  id: AnyNodeId,
  selectedIds: Set<AnyNodeId>,
) {
  let parentId = nodes[id]?.parentId as AnyNodeId | null
  // A loaded scene can keep a parent cycle, so stop at the first repeated ancestor.
  const visited = new Set<AnyNodeId>()

  while (parentId && !visited.has(parentId)) {
    if (selectedIds.has(parentId)) return true
    visited.add(parentId)
    parentId = nodes[parentId]?.parentId as AnyNodeId | null
  }

  return false
}

function isClipboardRoot(
  nodes: Record<AnyNodeId, AnyNode>,
  node: AnyNode,
  allowHostedOpening: boolean,
) {
  const parentId = node.parentId as AnyNodeId | null
  if (!parentId) return true
  const parent = nodes[parentId]
  if (parent?.type === 'level') return true
  if (
    allowHostedOpening &&
    (isNativeDoor(node) || isNativeWindow(node)) &&
    (isNativeWall(parent) || parent?.type === 'roof-segment')
  ) {
    return true
  }
  return parent?.type === 'building' && nodeRegistry.forNode(node)?.floorplanScope === 'building'
}

function isCopyableRootType(node: AnyNode) {
  if (isDerivedNode(node) || !isNodeDuplicable(node)) return false
  if ((isElementNode(node) && !isNativeConstruction(node)) || COPYABLE_ROOT_TYPES.has(node.type))
    return true
  const definition = nodeRegistry.forNode(node)
  return !!definition && definition.capabilities?.duplicable !== false
}

/** A cabinet stands in a run, so cabinets picked out of one are copied as a run of just those. */
function getPromotedCabinetRunId(
  nodes: Record<AnyNodeId, AnyNode>,
  node: AnyNode,
  selectedIds: Set<AnyNodeId>,
) {
  if (node.type !== 'cabinet-module') return null

  const parentId = node.parentId as AnyNodeId | null
  const parent = parentId ? nodes[parentId] : null
  if (parent?.type !== 'cabinet') return null
  if (!parentId) return null
  if (selectedIds.has(parentId)) return parentId

  return parentId
}

/** The members copied with a run: all of it when it is selected, else the selected ones. */
function withoutUnselectedModules(node: AnyNode, selectedIds: Set<AnyNodeId>): AnyNode {
  if (node.type !== 'cabinet' || selectedIds.has(node.id as AnyNodeId)) return node
  const children = (node.children as AnyNodeId[]).filter((id) => selectedIds.has(id))
  return children.length > 0 ? ({ ...node, children } as AnyNode) : node
}

function getPasteTargetLevel(targetLevelId?: AnyNodeId) {
  const scene = useScene.getState()
  const resolvedLevelId =
    targetLevelId ?? (useViewer.getState().selection.levelId as AnyNodeId | null)
  if (!resolvedLevelId) return null

  const level = scene.nodes[resolvedLevelId]
  return level?.type === 'level' ? level : null
}

// Types are scene roots, not children of the selected objects. Take only the
// definitions the selection reaches, each one once.
function requiredTypes(occurrences: AnyNode[], get: (id: AnyNodeId) => AnyNode | undefined) {
  const pending = new Set<AnyNodeId>()
  for (const n of occurrences) if (isElementNode(n) && n.typeId) pending.add(n.typeId)
  const types: ElementTypeNode[] = []
  for (const id of pending) {
    const node = get(id)
    if (!sceneRoles.elementType.node(node)) continue
    types.push(node)
    for (const part of node.parts ?? []) if (part.typeId) pending.add(part.typeId)
  }
  return types
}

function buildClipboardPayload(ids: AnyNodeId[]): ClipboardPayload | null {
  const scene = useScene.getState()
  const selectedIdSet = new Set(ids)
  const allowHostedOpening = ids.length === 1
  const promotedIds = ids.map((id) => {
    const node = scene.nodes[id]
    return node ? (getPromotedCabinetRunId(scene.nodes, node, selectedIdSet) ?? id) : id
  })
  const rootIds = Array.from(new Set(promotedIds)).filter((id) => {
    const node = scene.nodes[id]
    return (
      node &&
      isCopyableRootType(node) &&
      isClipboardRoot(scene.nodes, node, allowHostedOpening) &&
      !hasSelectedAncestor(scene.nodes, id, selectedIdSet)
    )
  })

  if (rootIds.length === 0) {
    return null
  }

  const roots = Object.fromEntries(
    rootIds.map((id) => [id, withoutUnselectedModules(scene.nodes[id]!, selectedIdSet)]),
  )
  const source = { ...scene.nodes, ...roots }
  const subtreeIds = new Set<AnyNodeId>()
  for (const rootId of rootIds) {
    collectSubtreeIds(source, rootId, subtreeIds)
  }

  const copiedNodes = [...subtreeIds]
    .map((id) => source[id])
    .filter((node): node is AnyNode => !!node)
    .map((node) => JSON.parse(JSON.stringify(node)) as AnyNode)
  const materialIds = referencedSceneMaterialIds(copiedNodes)

  return {
    ...familyVersionFields(),
    copiedAt: Date.now(),
    materials: [...materialIds]
      .map((id) => scene.materials[id])
      .filter((material): material is SceneMaterial => !!material)
      .map((material) => JSON.parse(JSON.stringify(material)) as SceneMaterial),
    nodes: copiedNodes,
    projectId: useViewer.getState().projectId,
    rootIds,
  }
}

function serializeClipboardPayload(payload: ClipboardPayload) {
  return JSON.stringify({
    kind: SYSTEM_CLIPBOARD_KIND,
    version: SYSTEM_CLIPBOARD_VERSION,
    payload,
  })
}

/**
 * A copied node, checked by core's schema or by the plugin's own. Undefined when its plugin is not
 * here. `parseStoredNode` itself keeps leaving plugin kinds alone: loading and undo hand them on as
 * they are saved, whichever plugins are installed.
 */
function parseCopiedNode(node: AnyNode, get: (id: string) => unknown): AnyNode | undefined {
  return (parseStoredNode(node, get) ?? nodeRegistry.forNode(node)?.schema.safeParse(node).data) as
    | AnyNode
    | undefined
}

function parseClipboardPayload(text: string): ClipboardPayload | null {
  try {
    const envelope = JSON.parse(text) as {
      kind?: unknown
      payload?: unknown
      version?: unknown
    }
    if (
      envelope.kind !== SYSTEM_CLIPBOARD_KIND ||
      envelope.version !== SYSTEM_CLIPBOARD_VERSION ||
      !envelope.payload ||
      typeof envelope.payload !== 'object'
    ) {
      return null
    }

    const candidate = envelope.payload as SceneVersionFields & {
      copiedAt?: unknown
      materials?: unknown
      nodes?: unknown
      projectId?: unknown
      rootIds?: unknown
    }
    if (
      typeof candidate.copiedAt !== 'number' ||
      !Array.isArray(candidate.nodes) ||
      !Array.isArray(candidate.rootIds) ||
      !candidate.rootIds.every((id) => typeof id === 'string')
    ) {
      return null
    }

    const materials = Array.isArray(candidate.materials)
      ? candidate.materials.map((material) => SceneMaterial.parse(material))
      : []
    const fragment = normalizeStoredFragment(
      candidate.nodes,
      candidate.rootIds,
      candidate.familyVersions,
      Object.fromEntries(materials.map((material) => [material.id, material])),
    )
    // Resolve legacy keys in the source graph. The paste then validates every
    // newly allocated identity before publishing the first create.
    const byId = new Map(fragment.nodes.map((node) => [node.id, node]))
    // One whose plugin is not here stays as it is, for the paste to leave out and list.
    const parsedNodes = fragment.nodes.map(
      (node) => parseCopiedNode(node, (id) => byId.get(id)) ?? node,
    )

    const rootIds = candidate.rootIds as AnyNodeId[]
    return {
      familyVersions: fragment.familyVersions,
      copiedAt: candidate.copiedAt,
      materials: Object.values(fragment.materials ?? {}).map((material) =>
        SceneMaterial.parse(material),
      ),
      nodes: parsedNodes,
      projectId: typeof candidate.projectId === 'string' ? candidate.projectId : null,
      rootIds,
    }
  } catch {
    return null
  }
}

function writeSystemClipboard(payload: ClipboardPayload) {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    pendingSystemClipboardWrite = null
    return
  }
  pendingSystemClipboardWrite = navigator.clipboard
    .writeText(serializeClipboardPayload(payload))
    .then(
      () => true,
      () => false,
    )
}

export function copySelectedNodesToEditorClipboard(selectedIds?: AnyNodeId[]) {
  const ids = selectedIds ?? (useViewer.getState().selection.selectedIds as AnyNodeId[])
  const payload = buildClipboardPayload(ids)
  if (!payload) return false

  clipboardPayload = payload
  notifySubscribers()
  writeSystemClipboard(payload)

  return true
}

/**
 * What a cut takes out of the scene: the copied roots, or only the copied cabinets where the rest
 * of their run stays.
 */
export function clipboardSourceIds(): AnyNodeId[] {
  const { nodes } = useScene.getState()
  const copied = new Map(clipboardPayload?.nodes.map((node) => [node.id as AnyNodeId, node]))
  return (clipboardPayload?.rootIds ?? []).flatMap((id) => {
    const [root, node] = [copied.get(id), nodes[id]]
    if (!(root && node && 'children' in root && 'children' in node)) return [id]
    const taken = root.children as AnyNodeId[]
    return taken.length < node.children.length ? taken : [id]
  })
}

export async function readEditorClipboardFromSystem() {
  const pendingWrite = pendingSystemClipboardWrite
  pendingSystemClipboardWrite = null
  if (pendingWrite && !(await pendingWrite)) {
    return hasEditorClipboard()
  }

  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
    return hasEditorClipboard()
  }

  let text: string
  try {
    text = await navigator.clipboard.readText()
  } catch {
    return hasEditorClipboard()
  }

  const payload = parseClipboardPayload(text)
  if (!payload) return false
  clipboardPayload = payload
  notifySubscribers()
  return true
}

/**
 * Clone the given nodes (subtrees included, ids remapped) onto the target /
 * active level in place — the same copy + paste pipeline in one step, WITHOUT
 * touching the user's editor clipboard. Selects the clones. Used by the group
 * action menu's Duplicate.
 */
export function duplicateNodesToLevel(
  ids: AnyNodeId[],
  targetLevelId?: AnyNodeId,
  carry = false,
): PasteResult | null {
  const payload = buildClipboardPayload(ids)
  if (!payload) return null
  return applyClipboardPayloadToLevel(payload, targetLevelId, NONE_REFUSED, carry)
}

export function pasteEditorClipboardToLevel(targetLevelId?: AnyNodeId): PasteResult | null {
  if (!clipboardPayload) return null
  return applyClipboardPayloadToLevel(clipboardPayload, targetLevelId)
}

export async function pasteSystemEditorClipboardToLevel(
  targetLevelId?: AnyNodeId,
  carry = false,
): Promise<PasteResult | null> {
  const projectId = useViewer.getState().projectId
  const store = getArtifactStore()
  if (!(await readEditorClipboardFromSystem()) || !clipboardPayload) return null
  if (projectId !== useViewer.getState().projectId || store !== getArtifactStore()) return null
  const payload = clipboardPayload
  const targetLevel = getPasteTargetLevel(targetLevelId)
  if (!targetLevel) return null
  const refused =
    payload.projectId && payload.projectId === projectId
      ? NONE_REFUSED
      : await copyArtifactsHere(payload)
  // Navigation can replace the scene while the server copies its artifacts.
  if (projectId !== useViewer.getState().projectId || store !== getArtifactStore()) return null
  return applyClipboardPayloadToLevel(payload, targetLevel.id, refused, carry)
}

/**
 * The script and GLB a scripted node, a room's floor script, a slab's surface script or a wall's
 * face scripts reference.
 */
function artifactHashes(node: AnyNode): string[] {
  const sources =
    node.type === 'zone'
      ? [node.floor?.script]
      : isNativeSlab(node)
        ? [node.surfaceScript]
        : isNativeWall(node)
          ? [node.finishScripts?.a, node.finishScripts?.b]
          : ['source' in node ? node.source : undefined]
  return sources.flatMap((source) =>
    typeof source === 'object' && source?.kind === 'script' ? [source.script, source.artifact] : [],
  )
}

/**
 * A paste from another project first brings the artifacts its scripted nodes
 * reference into this one. Returns the nodes whose artifacts could not come,
 * which the paste leaves out with everything they host, and why.
 */
async function copyArtifactsHere(
  payload: Pick<ClipboardPayload, 'nodes' | 'projectId'>,
): Promise<Refused> {
  const store = getArtifactStore()
  const hashes = [...new Set(payload.nodes.flatMap(artifactHashes))]
  if (hashes.length === 0) return NONE_REFUSED

  let failed = false
  const missing = new Set(
    store.copyFrom
      ? payload.projectId
        ? await store.copyFrom(payload.projectId, hashes).catch(() => {
            failed = true
            return hashes
          })
        : hashes
      : hashes.filter((sha) => !store.url(sha)),
  )
  const ids = new Set<AnyNodeId>()
  let geometryMissing = false
  for (const node of payload.nodes) {
    const [script, artifact] = artifactHashes(node)
    if (!script || !artifact || !(missing.has(script) || missing.has(artifact))) continue
    ids.add(node.id as AnyNodeId)
    geometryMissing ||= missing.has(artifact)
  }
  if (ids.size === 0) return NONE_REFUSED
  return { ids, reason: failed ? 'failed' : geometryMissing ? 'no-access' : 'no-copies' }
}

/**
 * A build file loaded into another project first brings the artifacts its
 * scripted nodes reference from the project it was saved in, as a paste does.
 * Answers the build without the nodes whose artifacts could not come, nor
 * anything they host.
 */
export async function bringBuildArtifacts(build: ParsedBuildJson): Promise<{
  build: ParsedBuildJson
  refusedIds: AnyNodeId[]
  refusal: PasteRefusal | null
}> {
  const nodes = Object.values(build.nodes) as AnyNode[]
  // A file's origin is untrusted, even when it names this project. Older files can
  // still use artifacts already registered here, but cannot introduce missing ones.
  const refused = await copyArtifactsHere({
    nodes,
    projectId: build.projectId ?? useViewer.getState().projectId,
  })
  if (refused.ids.size === 0) return { build, refusedIds: [], refusal: null }

  const excluded = new Set<string>(refused.ids)
  for (let grew = true; grew; ) {
    grew = false
    for (const node of nodes) {
      if (node.parentId && excluded.has(node.parentId) && !excluded.has(node.id)) {
        excluded.add(node.id)
        grew = true
      }
    }
  }
  const kept: Record<string, unknown> = {}
  for (const node of nodes) {
    if (excluded.has(node.id)) continue
    const children = (node as { children?: unknown }).children
    kept[node.id] = Array.isArray(children)
      ? { ...node, children: children.filter((id) => !excluded.has(id as string)) }
      : node
  }
  const collections =
    build.collections &&
    Object.fromEntries(
      Object.entries(build.collections).map(([id, collection]) => [
        id,
        { ...collection, nodeIds: collection.nodeIds.filter((nodeId) => !excluded.has(nodeId)) },
      ]),
    )
  return {
    build: {
      ...build,
      nodes: kept,
      rootNodeIds: build.rootNodeIds.filter((id) => !excluded.has(id)),
      ...(collections ? { collections } : {}),
    },
    refusedIds: [...refused.ids],
    refusal: refused.reason,
  }
}

function applyClipboardPayloadToLevel(
  copied: ClipboardPayload,
  targetLevelId?: AnyNodeId,
  { ids: refused, reason: refusal }: Refused = NONE_REFUSED,
  carry = false,
): PasteResult | null {
  if (carry) putAway()
  const aimedLevel = getPasteTargetLevel(targetLevelId)
  if (!aimedLevel) return null
  // A plugin that is not here, or refuses the node, loses only that node and what it hosts.
  const unknown = copied.nodes.filter(
    (node) =>
      !refused.has(node.id as AnyNodeId) &&
      !ANY_NODE_KINDS.has(node.type) &&
      !nodeRegistry.forNode(node)?.schema.safeParse(node).success,
  )
  const leftOut = new Set([...refused, ...unknown.map((node) => node.id as AnyNodeId)])
  const payload = leftOut.size > 0 ? withoutRefusedSubtrees(copied, leftOut) : copied

  const scene = useScene.getState()
  // A paste lands on one level. On a roof level, one carrying anything a storey holds (walls,
  // rooms, items, cabinets, …) goes to the storey it covers, whole: the row in view was the roof's,
  // the plan is the storey's, and a roof in it that bears there is seated back up.
  const rootIdSet = new Set(payload.rootIds)
  const targetLevel = payload.nodes.some(
    (node) => rootIdSet.has(node.id as AnyNodeId) && isStoreyContent(node.type, node.metadata),
  )
    ? ((scene.nodes[storeyOf(scene.nodes, aimedLevel.id) as AnyNodeId] as LevelNode | undefined) ??
      aimedLevel)
    : aimedLevel
  const materialIdMap = new Map<SceneMaterialId, SceneMaterialId>()
  const materialsToCreate: SceneMaterial[] = []

  for (const material of payload.materials) {
    const oldId = material.id as SceneMaterialId
    const existing = scene.materials[oldId]
    if (existing && JSON.stringify(existing) === JSON.stringify(material)) {
      materialIdMap.set(oldId, oldId)
      continue
    }
    const nextId = existing ? generateSceneMaterialId() : oldId
    materialIdMap.set(oldId, nextId)
    materialsToCreate.push({ ...material, id: nextId })
  }

  const definitions = new Map(payload.nodes.map((n) => [n.id, n]))
  const types = requiredTypes(payload.nodes, (id) => definitions.get(id)).map((type) =>
    remapSceneMaterialRefs(structuredClone(type), materialIdMap),
  )
  // A collision further down an assembly also changes its parent's definition.
  // Resolve those conflicts before remapping the references in the new roots.
  const imported = new Set<AnyNodeId>()
  const typeIds = new Map<AnyNodeId, AnyNodeId>()
  for (const type of types) {
    const existing = scene.nodes[type.id]
    if (!existing) imported.add(type.id)
    else if (JSON.stringify(existing) !== JSON.stringify(type)) {
      imported.add(type.id)
      typeIds.set(type.id, generateId('element-type'))
    }
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const type of types) {
      if (
        imported.has(type.id) ||
        !type.parts?.some((part) => part.typeId && typeIds.has(part.typeId))
      )
        continue
      imported.add(type.id)
      typeIds.set(type.id, generateId('element-type'))
      changed = true
    }
  }
  const roots = types.filter((type) => imported.has(type.id))
  for (const type of roots) {
    type.id = (typeIds.get(type.id) ?? type.id) as ElementTypeNode['id']
    remapElementReferences(type, typeIds)
  }
  const skippedIds = unknown.map((node) => node.id as AnyNodeId)
  const members = payload.nodes.filter((node) => {
    if (sceneRoles.elementType.node(node)) return false
    if (!isDerivedNode(node)) return true
    skippedIds.push(node.id)
    return false
  })
  const parents = new Map<AnyNodeId, AnyNodeId>()
  for (const node of members)
    if (rootIdSet.has(node.id)) {
      const buildingId = targetLevel.parentId
      parents.set(
        node.id,
        nodeRegistry.forNode(node)?.floorplanScope === 'building' &&
          buildingId &&
          scene.nodes[buildingId]?.type === 'building'
          ? buildingId
          : targetLevel.id,
      )
    }
  const rootId = parents.keys().next().value
  if (!rootId) {
    return {
      createdMaterialIds: [],
      pastedIds: [],
      refusedIds: [...refused],
      refusal,
      skippedIds,
    }
  }

  const { nodes: copies, idMap } = cloneNodesInto(
    members,
    { rootId, parents, idMap: typeIds },
    (id) => scene.nodes[id],
  )
  const sourceIds = new Map([...idMap].map(([source, copy]) => [copy, source]))
  const originals = new Map(members.map((node) => [node.id, node]))
  const copiesById = new Map<string, AnyNode>([...roots, ...copies].map((node) => [node.id, node]))
  const pastedNodes = copies.map((copy) => {
    const clone = remapSceneMaterialRefs(copy, materialIdMap)
    const original = originals.get(sourceIds.get(copy.id)!)!
    if (clone.type === 'zone' && original.parentId !== clone.parentId && clone.floor?.footprint) {
      const { footprint: _footprint, ...floor } = clone.floor
      clone.floor = floor
    }
    // A roof standing on a roof that was not copied stays on it while it is there.
    if (sceneRoles.roof.node(clone) && sceneRoles.roof.node(original)) {
      const { support, supportedBy } = original
      if (
        support?.kind === 'roof' &&
        !idMap.has(support.roofSegmentId) &&
        scene.nodes[support.roofSegmentId]
      )
        Object.assign(clone, { support, supportedBy })
    }
    const metadata = { ...(clone.metadata as Record<string, unknown>) }
    delete metadata.isNew
    delete metadata.isTransient
    const result = parseCopiedNode(
      { ...clone, metadata } as AnyNode,
      (id) => scene.nodes[id] ?? copiesById.get(id),
    )
    if (!result) throw new Error('Unknown clipboard node')
    return result
  })
  const unfit = fitOpeningsToPastedWalls(pastedNodes, scene.nodes)
  if (unfit.size) {
    for (const id of unfit) skippedIds.push(sourceIds.get(id)!)
    for (let index = pastedNodes.length - 1; index >= 0; index--)
      if (unfit.has(pastedNodes[index]!.id as AnyNodeId)) pastedNodes.splice(index, 1)
  }

  // A roof pasted onto the walls that carry it goes to the level above them, in the paste itself.
  const { changes } = seatRoofs(scene.nodes, {
    create: [...roots, ...pastedNodes].map((node) => ({
      node,
      parentId: (node.parentId as AnyNodeId | null) ?? undefined,
      // A copy is in its source's collections; an item brings them in its own `collectionIds`.
      ...(node.type !== 'item' &&
        !sceneRoles.elementType.node(node) && {
          collectionIds: collectionIdsOf(scene.collections, sourceIds.get(node.id as AnyNodeId)!),
        }),
    })),
  })
  const blocked = (
    blockedBy: NonNullable<PasteResult['blockedBy']>,
    message: string,
  ): PasteResult => {
    useFloorplanMode.getState().showNotice(message)
    return {
      blockedBy,
      createdMaterialIds: [],
      pastedIds: [],
      refusedIds: [...refused],
      refusal,
      skippedIds,
    }
  }
  // Check the destination, including the copied hosts, before writing even
  // the first material. The hosted patch writer checks the same floor intent.
  const proposed = new Map(pastedNodes.map((node) => [node.id, node]))
  try {
    validateWallOpeningSpans(
      (id) => proposed.get(id as AnyNodeId) ?? scene.nodes[id as AnyNodeId],
      proposed.keys(),
      () => [],
    )
    assertDerivedNodeWrites(scene.nodes, changes)
  } catch (error) {
    if (error instanceof Error) {
      if ('code' in error && error.code === 'room_floor_conflict')
        return blocked('floor', error.message)
      if (/exceeds wall/.test(error.message))
        return blocked(
          'opening-span',
          'An opening extends beyond the copied wall. Adjust the opening before copying it.',
        )
    }
    throw error
  }
  const carried = carry ? carryCopies(changes, materialsToCreate) : undefined
  if (!carry) runAsSingleSceneHistoryStep(useScene, () => writeCopies(changes, materialsToCreate))

  const nodes = useScene.getState().nodes
  const pastedNodeIds = new Set(pastedNodes.map((node) => node.id as AnyNodeId))
  const pastedRootIds = payload.rootIds
    .map((rootId) => idMap.get(rootId))
    .filter((id): id is AnyNodeId => !!id && pastedNodeIds.has(id))
  const rootLevel = nodes[(nodes[pastedRootIds[0]!]?.parentId ?? '') as AnyNodeId]

  useViewer.getState().setSelection({
    levelId: rootLevel?.type === 'level' ? rootLevel.id : targetLevel.id,
    selectedIds: pastedRootIds,
  })

  return {
    carried,
    createdMaterialIds: materialsToCreate.map((material) => material.id as SceneMaterialId),
    pastedIds: pastedRootIds,
    refusedIds: [...refused],
    refusal,
    skippedIds,
  }
}

/**
 * A door or window pasted with its wall is held inside it the way the door and window tools place
 * one: a wall pasted under a lower storey would otherwise leave a tall window poking above it. A
 * door whose leaves carry something the wall has no room for (an operator box, or on the wall face
 * the leaves lapping the head and their rail) is left out, as the panel refuses such an edit: its
 * id is returned and its wall no longer lists it. Any other door keeps today's paste.
 */
function fitOpeningsToPastedWalls(
  pasted: AnyNode[],
  sceneNodes: Record<AnyNodeId, AnyNode>,
): Set<AnyNodeId> {
  const unfit = new Set<AnyNodeId>()
  const hosts = new Set<string>()
  const byId = Object.fromEntries(pasted.map((node) => [node.id, node])) as Record<
    AnyNodeId,
    AnyNode
  >
  let nodes: Record<AnyNodeId, AnyNode> | undefined
  pasted.forEach((node, index) => {
    if (!isNativeDoor(node) && !isNativeWindow(node)) return
    const wall = node.parentId ? byId[node.parentId as AnyNodeId] : undefined
    if (!isNativeWall(wall)) return
    // A scripted opening is as tall as what its script built, as the wall cuts it.
    const [width, height] = node.source
      ? scriptedSize(node.source.manifest)
      : [node.width, node.height]
    nodes ??= { ...sceneNodes, ...byId }
    const [x, y, z] = node.position
    if (isNativeDoor(node)) {
      // The write refuses an opening past its wall's end, so every door slides along to fit. One
      // whose leaves carry parts over its cutout (an operator box, or on the wall face the leaves
      // lapping the head and their rail) also has its transom shrunk, or stays out; any other door
      // keeps its transom, as before.
      const fit = clampDoorToWall(wall, x, width, height, node, nodes)
      const carries = !node.source && getDoorHeadroom({ ...node, transomHeight: 0 }) > node.height
      if (carries && !fit.fits) {
        unfit.add(node.id as AnyNodeId)
        hosts.add(wall.id)
        return
      }
      const transomHeight = (carries ? fit.transomHeight : undefined) ?? node.transomHeight
      if (fit.clampedX !== x || fit.clampedY !== y || transomHeight !== node.transomHeight)
        pasted[index] = { ...node, position: [fit.clampedX, fit.clampedY, z], transomHeight }
      return
    }
    const { clampedX, clampedY } = clampWindowToWall(wall, x, y, width, height, nodes)
    if (clampedX !== x || clampedY !== y)
      pasted[index] = { ...node, position: [clampedX, clampedY, z] }
  })
  pasted.forEach((node, index) => {
    if (!hosts.has(node.id)) return
    const wall = node as WallNode
    pasted[index] = {
      ...wall,
      children: wall.children.filter((id) => !unfit.has(id as AnyNodeId)),
    } as AnyNode
  })
  return unfit
}

function withoutRefusedSubtrees(
  payload: ClipboardPayload,
  refused: ReadonlySet<AnyNodeId>,
): ClipboardPayload {
  const children = new Map<string, AnyNodeId[]>()
  for (const node of payload.nodes) {
    if (!node.parentId) continue
    const siblings = children.get(node.parentId) ?? []
    siblings.push(node.id as AnyNodeId)
    children.set(node.parentId, siblings)
  }
  const excluded = new Set(refused)
  for (const id of excluded) {
    for (const childId of children.get(id) ?? []) excluded.add(childId)
  }
  const nodes = payload.nodes.filter((node) => !excluded.has(node.id as AnyNodeId))
  const kept = new Set(nodes.map((node) => node.id))
  const materialIds = referencedSceneMaterialIds(nodes)
  return {
    ...payload,
    materials: payload.materials.filter((material) =>
      materialIds.has(material.id as SceneMaterialId),
    ),
    nodes,
    rootIds: payload.rootIds.filter((id) => kept.has(id)),
  }
}
