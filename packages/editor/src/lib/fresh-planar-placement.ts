import {
  type AnyNode,
  type AnyNodeId,
  beginSceneHistoryPauseSession,
  type CloneNodesIntoResult,
  cloneNodesInto,
  collectionIdsOf,
  collectSubtree,
  createSceneApi,
  type DocumentTx,
  type DuplicableConfig,
  getEffectiveNode,
  getSceneHistoryPauseDepth,
  getSurfaceProvider,
  indexedNodeRecord,
  isElementNode,
  isGeneralElement,
  nodeRegistry,
  resolveSurfacePlacement,
  runSceneHistoryDraftWrite,
  type SurfaceRejectReason,
  seatRoofs,
  useScene,
} from '@pascal-app/core'
import { remapNodeReferences } from '@pascal-app/core/clone-scene-graph'
import { evaluateRecipe, isProceduralItem } from '@pascal-app/core/procedural-items'
import useFloorplanMode from '../store/use-floorplan-mode'
import useInteractionScope from '../store/use-interaction-scope'
import usePlacementPreview from '../store/use-placement-preview'
import { nodeWith } from './node-with'
import { getPlacementMetadataRecord, stripPlacementMetadataFlags } from './placement-metadata'
import { roofRefusalWords } from './roof-refusal'
import {
  surfaceAttachmentId,
  surfaceAttachmentUpdates,
  surfaceFramePose,
  updateSurfaceNode,
} from './surface-attachment'

function cleanPlacementMetadata<N extends AnyNode>(node: N): N {
  return {
    ...node,
    metadata: stripPlacementMetadataFlags(node.metadata),
  } as N
}

function parentIdOf(node: AnyNode): AnyNodeId | undefined {
  const parentId = (node as { parentId?: AnyNodeId | null }).parentId
  return parentId ?? undefined
}

/**
 * The nodes the draft root names, outside its subtree and other than its parent, that name it
 * back (a corner window's partner, joined while the draft was in hand). The commit gives the
 * root a new id, so they are rewritten to name the committed node, never the deleted draft.
 */
function peerReferenceUpdates(
  nodes: Readonly<Record<string, AnyNode>>,
  root: AnyNode,
  subtreeIds: ReadonlySet<string>,
  committedId: AnyNodeId,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const named = new Set<string>()
  const visit = (value: unknown) => {
    if (typeof value === 'string') {
      if (nodes[value] && !subtreeIds.has(value) && value !== root.parentId) named.add(value)
    } else if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') Object.values(value).forEach(visit)
  }
  const {
    id: _id,
    parentId: _parentId,
    children: _children,
    ...fields
  } = root as AnyNode & {
    children?: unknown
  }
  visit(fields)
  const ids = new Map([[root.id, committedId as string]])
  return [...named].flatMap((id) => {
    const peer = nodes[id]!
    const remapped = remapNodeReferences(peer, ids) as Record<string, unknown>
    const data = Object.fromEntries(
      Object.entries(remapped).filter(
        ([key, value]) =>
          // Who stands under whom is written with the copy itself: the storey it is contained in
          // still lists the draft, which was a child of it until it was put on a wall.
          key !== 'children' &&
          JSON.stringify(value) !== JSON.stringify((peer as Record<string, unknown>)[key]),
      ),
    )
    return Object.keys(data).length ? [{ id: id as AnyNodeId, data: data as Partial<AnyNode> }] : []
  })
}

/**
 * Create ops for a clone of scene nodes: each copy joins the collections its
 * source is in, whatever its kind.
 */
export function copyCreateOps(
  cloned: CloneNodesIntoResult,
  parentId: AnyNodeId | undefined,
): { node: AnyNode; parentId?: AnyNodeId; collectionIds: ReturnType<typeof collectionIdsOf> }[] {
  const collections = useScene.getState().collections
  const sourceIds = new Map([...cloned.idMap].map(([source, copy]) => [copy, source]))
  return cloned.nodes.map((node, index) => ({
    node,
    ...(index === 0 && parentId ? { parentId } : {}),
    collectionIds: collectionIdsOf(collections, sourceIds.get(node.id as AnyNodeId)!),
  }))
}

function duplicableConfigFor(node: AnyNode): DuplicableConfig | null {
  const duplicable = nodeRegistry.forNode(node)?.capabilities?.duplicable
  return duplicable && typeof duplicable === 'object' ? duplicable : null
}

export function duplicatesAsFreshSubtree(node: AnyNode): boolean {
  // A surface-local root needs the same attachment lifecycle even without descendants.
  if (surfaceAttachmentId(node) !== null) return true
  const policy = duplicableConfigFor(node)?.subtree
  return (
    policy === true ||
    (policy === 'with-children' && 'children' in node && node.children.length > 0)
  )
}

/**
 * Prepares a non-subtree duplicate without retaining ownership of the
 * original node's children. Subtree-capable kinds take the path above and
 * receive fresh descendant IDs; every other kind duplicates only its root.
 */
export function prepareFreshPlacementRootDuplicate(node: AnyNode): AnyNode {
  const duplicate = cloneNodesInto(
    [node],
    { rootId: node.id },
    (id) => useScene.getState().nodes[id],
  ).nodes[0] as unknown as Record<string, unknown> & {
    id?: AnyNodeId
    children?: unknown
    metadata?: unknown
  }
  // Assembly part keys refer to the allocated identity. Other draft
  // tools still allocate their final identity when placement starts.
  if (!duplicate.partOf) delete duplicate.id
  duplicate.metadata = {
    ...getPlacementMetadataRecord(stripPlacementMetadataFlags(duplicate.metadata)),
    isNew: true,
  }
  return duplicate as unknown as AnyNode
}

/**
 * Creates a fresh draft copy of a live subtree, with every child reference
 * rewired before move mode starts.
 */
export function createFreshPlacementSubtree(
  rootId: AnyNodeId,
  rootPatch: Partial<AnyNode> = {},
): AnyNodeId | null {
  const scene = useScene.getState()
  const subtree = collectSubtree(scene.nodes, rootId)
  if (!subtree) return null

  const baseRoot = nodeWith(subtree.root, rootPatch)
  const prepared = duplicableConfigFor(subtree.root)?.prepareSubtreeClone?.({
    root: baseRoot,
    descendants: subtree.descendants,
    rootId,
    rootPatch,
    nodes: scene.nodes,
  })
  const preparedRoot = prepared?.root ?? baseRoot
  const root = nodeWith(preparedRoot, {
    metadata: {
      ...getPlacementMetadataRecord(stripPlacementMetadataFlags(preparedRoot.metadata)),
      isNew: true,
    },
  })
  const descendants = (prepared?.descendants ?? subtree.descendants).map((node: AnyNode) => ({
    ...node,
    metadata: stripPlacementMetadataFlags(node.metadata),
  })) as AnyNode[]
  const parentId =
    prepared && Object.hasOwn(prepared, 'parentId')
      ? (prepared.parentId ?? undefined)
      : parentIdOf(root)
  const cloned = cloneNodesInto(
    [
      isGeneralElement(subtree.root) && isGeneralElement(root)
        ? { ...root, position: subtree.root.position }
        : root,
      ...descendants,
    ],
    {
      rootId,
      parentId,
      position: 'position' in root ? root.position : undefined,
    },
    (id) => scene.nodes[id],
  )
  cloned.nodes = cloned.nodes.map((node) => remapNodeReferences(node, cloned.idMap))

  scene.applyNodeChanges({
    create: copyCreateOps(cloned, parentId),
    update: surfaceAttachmentUpdates(cloned.rootId, parentId, surfaceAttachmentId(subtree.root)),
  })

  const created = useScene.getState().nodes[cloned.rootId]
  if (!created) return null
  useInteractionScope.getState().noteSubtreeCreation(created)
  return cloned.rootId
}

export function discardFreshPlacementSubtree(rootId: AnyNodeId): void {
  const scene = useScene.getState()
  if (!scene.nodes[rootId]) return
  scene.applyNodeChanges({
    delete: [rootId],
    update: surfaceAttachmentUpdates(rootId, null, null),
  })
}

function namedSurfaceRejection(
  root: AnyNode,
  surfaceId: string | null,
  nodes: Readonly<Record<string, AnyNode>>,
): SurfaceRejectReason | null {
  if (surfaceId === null) return null
  const scene = createSceneApi({
    ...useScene,
    getState: () => ({ ...useScene.getState(), nodes }),
  })
  const host = root.parentId ? scene.get(root.parentId as AnyNodeId) : undefined
  if (!host || !('position' in root) || !('rotation' in root) || !Array.isArray(root.rotation))
    return 'no-surface'
  const surface = getSurfaceProvider(host)
    .surfaces?.(host, { scene })
    .find((s) => s.id === surfaceId)
  if (!surface) return 'no-surface'
  const pose = surfaceFramePose(
    root.parentId,
    surfaceId,
    root as {
      position: [number, number, number]
      rotation: [number, number, number]
    },
    false,
    nodes,
  )
  const capabilities = nodeRegistry.forNode(root)?.capabilities
  const evaluated = isProceduralItem(root) ? evaluateRecipe(root.recipe, root.parameters) : null
  const bounds =
    capabilities?.dragBounds?.(root, scene.nodes()) ??
    (evaluated
      ? {
          size: evaluated.dimensions,
          center: evaluated.min.map((v, i) => (v + evaluated.max[i]!) / 2) as [
            number,
            number,
            number,
          ],
        }
      : undefined)
  const size = bounds?.size ??
    capabilities?.floorPlaced?.footprint?.(root, { nodes: scene.nodes() }).dimensions ?? [0, 0, 0]
  const center = bounds?.center
  const localBounds = center
    ? {
        min: center.map((value, axis) => value - size[axis]! / 2) as [number, number, number],
        max: center.map((value, axis) => value + size[axis]! / 2) as [number, number, number],
      }
    : undefined
  let reason: SurfaceRejectReason | null = null
  const placement = resolveSurfacePlacement({
    host,
    surface,
    childKind: root.type,
    childId: root.id,
    childFootprint: {
      size,
      rotationY: pose.rotation[1],
      rotation: pose.rotation,
      localBounds,
    },
    hit: { point: pose.position, normalWorldY: 1 },
    origin: pose.position,
    scene,
    onReject: (value) => {
      reason = value
    },
  })
  if (!placement) return reason ?? 'no-surface'
  return null
}

/**
 * Runs a placement's one committing write as a history step. The moving node's gesture
 * sessions (the 2D move overlay's) are lifted for it; any other owner's pause still holds, so
 * the write then records nothing. A legacy caller's raw `temporal.pause()` is kept afterwards.
 */
function recordPlacementStep(rootId: AnyNodeId, wasTracking: boolean, write: () => void): void {
  const step = beginSceneHistoryPauseSession(useScene, { gesture: rootId })
  try {
    step.commitStep(write)
  } finally {
    step.end()
    if (!wasTracking && getSceneHistoryPauseDepth() === 0) useScene.temporal.getState().pause()
  }
}

/**
 * Replace the draft in one validated write. History already excludes fresh
 * subtrees, so this records one creation without first deleting the preview.
 */
export function commitFreshPlacementSubtree(
  rootId: AnyNodeId,
  rootPatch: Partial<AnyNode>,
  onReject?: (reason: SurfaceRejectReason) => void,
  transaction?: DocumentTx,
): AnyNodeId | null {
  const scene = useScene.getState()
  // With what the same step has already changed: the draft as it landed, the storey it goes to.
  const nodes = transaction
    ? indexedNodeRecord(transaction.get, transaction.byKind, () =>
        transaction.query({}).map(({ id }) => id),
      )
    : scene.nodes
  const subtree = collectSubtree(nodes, rootId)
  if (!subtree || scene.readOnly) return null

  const merged = Object.entries(nodeWith(subtree.root, rootPatch))
  let root = cleanPlacementMetadata(
    Object.fromEntries(merged.filter(([, value]) => value !== undefined)) as AnyNode,
  )
  // Set down on another host, the copy is that one's: its kind reads the link from its new place.
  if (
    isElementNode(root) &&
    root.parentId !== subtree.root.parentId &&
    root.hostedBy?.hostId === subtree.root.parentId
  )
    root = nodeRegistry.forNode(root)!.schema.parse({ ...root, hostedBy: undefined }) as AnyNode
  const surfaceId =
    !('surfaceBinding' in root && root.surfaceBinding) && root.parentId === subtree.root.parentId
      ? surfaceAttachmentId(subtree.root, nodes)
      : null
  const rejection = namedSurfaceRejection(root, surfaceId, nodes)
  if (rejection) {
    onReject?.(rejection)
    return null
  }
  const descendants = subtree.descendants.map((node) =>
    cleanPlacementMetadata(getEffectiveNode(node)),
  )
  const parentId = parentIdOf(root)
  const cloned = cloneNodesInto(
    [
      isGeneralElement(subtree.root) && isGeneralElement(root)
        ? { ...root, position: subtree.root.position }
        : root,
      ...descendants,
    ],
    {
      rootId,
      parentId,
      replaceDraft: true,
      position: 'position' in root ? root.position : undefined,
    },
    (id) => nodes[id],
  )
  cloned.nodes = cloned.nodes.map((node) =>
    remapNodeReferences(
      node.id === cloned.rootId && 'surfaceBinding' in root && root.surfaceBinding
        ? nodeWith(node, {
            surfaceBinding: root.surfaceBinding,
            surfaceRotation: root.surfaceRotation,
          })
        : node,
      cloned.idMap,
      false,
    ),
  )
  // The drafts' memberships, read before they are deleted.
  const create = copyCreateOps(cloned, parentId)
  const updates = surfaceAttachmentUpdates(rootId, null, null, nodes)
  for (const update of surfaceAttachmentUpdates(cloned.rootId, parentId, surfaceId, nodes)) {
    const attachments = { ...(update.data as { attachments: Record<string, string> }).attachments }
    delete attachments[rootId]
    const previous = updates.findIndex((entry) => entry.id === update.id)
    const merged = { id: update.id, data: { attachments } }
    if (previous === -1) updates.push(merged)
    else updates[previous] = merged
  }
  const subtreeIds = new Set([rootId, ...descendants.map((node) => node.id)])
  for (const update of peerReferenceUpdates(nodes, root, subtreeIds, cloned.rootId))
    if (!updates.some((entry) => entry.id === update.id)) updates.push(update)

  // A roof dropped onto the walls that carry it goes to the level above them, in the same step.
  const seat = seatRoofs(nodes, { create, update: updates, delete: [rootId] })
  if ('kind' in seat) {
    useFloorplanMode.getState().showNotice(roofRefusalWords(seat))
    return null
  }
  const seated = seat.changes

  const scope = useInteractionScope.getState()
  const factoryCreated =
    scope.ownedSubtree?.creation.rootId === rootId || scope.pendingSubtree?.rootId === rootId
  const temporal = useScene.temporal.getState()
  const wasTracking = temporal.isTracking
  if (transaction) {
    transaction.applyNodeChanges(seated)
  } else if (!factoryCreated && descendants.length === 0 && surfaceId === null) {
    // Preserve the established root-only lifecycle for placements outside the subtree factory.
    runSceneHistoryDraftWrite(() => {
      updateSurfaceNode(rootId, {}, null)
      useScene.getState().deleteNode(rootId)
    })
    recordPlacementStep(rootId, wasTracking, () =>
      useScene.getState().applyNodeChanges({ create: seated.create, update: seated.update }),
    )
  } else {
    recordPlacementStep(rootId, wasTracking, () => {
      try {
        // applyNodeChanges validates the complete proposed graph before publishing any part of it.
        scene.applyNodeChanges(seated)
        for (const node of [subtree.root, ...subtree.descendants]) scene.clearDirty(node.id)
      } catch (error) {
        // Zustand publishes before notifying subscribers. A subscriber error must restore
        // the draft and its ownership/history, never masquerade as a placement refusal.
        useScene.temporal.getState().pause()
        try {
          if (useScene.getState() !== scene) useScene.setState(scene, true)
        } finally {
          useInteractionScope.setState(scope)
          useScene.temporal.setState(temporal)
        }
        throw error
      }
    })
  }
  if (!transaction) {
    useInteractionScope.getState().finishSubtree(rootId)
    if (usePlacementPreview.getState().node?.id === rootId) usePlacementPreview.getState().clear()
  }
  return cloned.rootId
}
