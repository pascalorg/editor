import {
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  createSceneApi,
  editRecord,
  freedPortLinks,
  type GesturePreview,
  nodeRegistry,
  openingFitsWall,
  opensHost,
  type PlacedDefinition,
  type PlacementEditPlan,
  type PortLink,
  placementEditChanges,
  placementEditPreview,
  placementEditSelection,
  placementNeeds,
  type Refusal,
  resolveConnectivityUpdates,
  settleStructuralRelations,
  supportsPortLinks,
  useScene,
  withPortPlacementLinks,
} from '@pascal-app/core'
import useInteractionScope from '../store/use-interaction-scope'
import { resolveHandles } from './direct-manipulation'
import { commitFreshPlacementSubtree } from './fresh-planar-placement'
import { changedFields, checkedProposal, same } from './gesture-changes'
import { publishIntentPlanSnap } from './intent-plan-move'
import { nodePatchesPreview } from './node-patch-preview'
import { nodeWith, patchWith } from './node-with'
import {
  type PlacementInput,
  type PlacementProposal,
  placementMessages,
  placeNode,
} from './placement-land'
import { stripPlacementMetadataFlags } from './placement-metadata'
import { groundRelativePlacementPosition } from './placement-presentation'
import { footprintSize, isOccupied } from './placement-room'
import { hostFields, hungFrom } from './placement-scene'
import { jointsCannotFollow } from './refusal'
import { type PreviewGesture, runGesture } from './run-gesture'
import { surfaceAttachmentUpdates } from './surface-attachment'

type PlanPreview = ReturnType<typeof placementEditPreview>

/** A stored thing is drawn where it is proposed; a new one still has its own preview. */
export const standsWhereProposed = (node: AnyNode) => !node.metadata?.isNew && 'position' in node

/** What a landing says of the surface it is on, without where on it. */
function onSurface({ surfaceBinding, wallT, ...landing }: Record<string, unknown>) {
  const { target, feature, pose } = (surfaceBinding ?? {}) as Record<string, unknown>
  return { ...landing, target, feature, pose }
}

function hostsOf(id: string | null | undefined, nodes: Readonly<Record<string, AnyNode>>) {
  const hosts: string[] = []
  for (let at = id; at && !hosts.includes(at); at = nodes[at]?.parentId) hosts.push(at)
  return hosts
}

/** The node as the scene keeps it: what says what holds it follows from its parent. */
function written(node: AnyNode): AnyNode {
  const { nodes } = useScene.getState()
  const there = editRecord(nodes) as Record<string, AnyNode>
  there[node.id] = node
  settleStructuralRelations(
    (id) => nodes[id as AnyNodeId],
    (id) => there[id],
    [node.id],
    (id, patch) => {
      there[id] = nodeWith(there[id], patch)
    },
  )
  return there[node.id]!
}

/** The new nodes of a plan that hang from the placed one. */
const ownParts = (plan: PlacementEditPlan): AnyNode[] =>
  (plan.creates ?? [])
    .filter(({ parentId }) => parentId === plan.node.id)
    .map(({ node, parentId }) => nodeWith(node, { parentId }))

/** A plan with what the landing asked for: on its own new nodes, else on the ones that stand. */
function withChanges(
  plan: PlacementEditPlan,
  changes: PlacementProposal['changes'],
): PlacementEditPlan {
  if (!changes?.length) return plan
  const asked = new Map(changes.map(({ id, data }) => [id, data]))
  const creates = plan.creates?.map((entry) => {
    const data = asked.get(entry.node.id)
    asked.delete(entry.node.id)
    return data ? { ...entry, node: nodeWith(entry.node, data) } : entry
  })
  return {
    ...plan,
    creates,
    changes: [...(plan.changes ?? []), ...[...asked].map(([id, data]) => ({ id, data }))],
  }
}

/** Alt puts down on its own what is otherwise joined to what it is put on. */
const isAlone = (node: AnyNode, input: PlacementInput | null) =>
  !!input?.alt && supportsPortLinks(node)

/** A plan for the draft of a copy, said of the node that takes its place. */
function planFor(plan: PlacementEditPlan, node: AnyNode): PlacementEditPlan {
  const named = <T extends string>(id: T) => (id === plan.node.id ? node.id : id) as T
  return {
    ...plan,
    node,
    links: plan.links?.map(({ id, links }) => ({
      id,
      links: links.map((link) => ({ ...link, target: named(link.target) })),
    })),
    transfers: plan.transfers?.map(({ id, parentId }) => ({ id, parentId: named(parentId) })),
    selection: plan.selection?.map(named),
  }
}

/**
 * What is put down, with what comes with it and the storey it goes to, and whether it can be there.
 * A copy brings its own parts; one that is moved, nothing.
 */
function planOf(
  node: AnyNode,
  { plan, arrive: arrives }: PlacedDefinition,
  as: 'new' | 'copy' | 'moved',
  input: PlacementInput,
): { plan: PlacementEditPlan | null; refused?: Refusal } {
  const nodes = useScene.getState().nodes
  const planned = plan?.(node, nodes)
  const refused = planned?.refused
  const own =
    as === 'moved' || !planned
      ? null
      : as === 'new'
        ? planned
        : { ...planned, creates: planned.creates?.filter(({ parentId }) => parentId !== node.id) }
  const arrive = isAlone(node, input) ? undefined : arrives
  if (!arrive || as === 'moved') return { plan: own, refused }
  const made: PlacementEditPlan = own ?? { node }
  const arrival = arrive(made.node, { nodes, levelId: input.parentId })
  return {
    refused,
    plan: {
      ...made,
      ...arrival,
      creates: [...(made.creates ?? []), ...(arrival.creates ?? [])],
      changes: [...(made.changes ?? []), ...(arrival.changes ?? [])],
    },
  }
}

/** Where a node stands and who owns it; what else a landing writes only says what it is on. */
const PLACE = new Set(['position', 'rotation', 'parentId'])

/**
 * Whether a node came down where it stood: nothing is written then, and what holds it stays. `own`
 * is what its kind or the person changed besides its place.
 */
const isUnmoved = (stood: AnyNode, node: AnyNode, own: object) =>
  Object.entries(changedFields(stood, node)).every(([field, value]) => {
    const had = (stood as Record<string, unknown>)[field]
    return (
      same(had, value, 1e-6) ||
      (!PLACE.has(field) && !(field in own) && (had == null || value == null))
    )
  })

/**
 * One controller per family; both canvas adapters supply the same host-local input.
 *
 * A move follows the stored node while it is in hand: each proposal starts from it as it stands
 * now, a release writes only what the move changed, and one deleted meanwhile stays deleted.
 */
export function createPlacementFamilyGesture(args: {
  node: AnyNode
  definition: PlacedDefinition
  moving?: boolean
  flipped?: boolean
  onPreview?: (proposal: PlacementProposal | null, drafts?: PlanPreview) => void
}) {
  let proposal: PlacementProposal | null = null
  const changed = checkedProposal()
  const stored = args.moving ? useScene.document.get(args.node.id) : undefined
  const chosen = stored ? changedFields(stored, args.node) : {}
  const current = (): AnyNode | undefined => {
    if (!stored) return args.node
    const node = useScene.document.get(args.node.id)
    return node && nodeWith(node, chosen)
  }
  let kept: AnyNode | undefined
  // What the last proposal was made from.
  let origin = args.node
  let seen: Readonly<Record<string, AnyNode>> | null = null
  let lastInput: PlacementInput | null = null
  const copy = !!args.moving && !!args.node.metadata?.isNew
  const as = copy ? 'copy' : stored ? 'moved' : 'new'
  let committedId = args.node.id
  let selection: string[] | null = null
  let landed: Record<string, unknown> | undefined
  let plan: PlacementEditPlan | null = null
  let unmoved = false
  let connectivity: ReturnType<typeof analyzePortConnectivity> | null = null
  let connected: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  let changes: PlacementProposal['changes']
  const joined = <C extends Parameters<typeof withPortPlacementLinks>[1]>(
    nodes: Readonly<Record<string, AnyNode>>,
    changes: C,
    node: AnyNode,
  ) =>
    isAlone(node, lastInput) || !supportsPortLinks(node)
      ? changes
      : withPortPlacementLinks(nodes, changes)
  // The parts the last plan gave the node: it lines up and lands by them, as it will stand.
  let parts: AnyNode[] = []
  const hostOverrides = new Map<string, { host: AnyNode; override: { children: string[] } }>()
  const refuse = (reason: string, node = proposal!.node) => {
    proposal = { ...proposal, node, valid: false, reason }
  }
  const stays = (node: AnyNode, at?: PlacementProposal): GesturePreview => {
    proposal = { ...at, node, valid: true }
    unmoved = true
    args.onPreview?.(proposal)
    return {}
  }
  const land = (
    origin: AnyNode,
    input: PlacementInput,
    nodes: Readonly<Record<string, AnyNode>>,
    own: readonly AnyNode[],
  ) => {
    let node = origin
    let scene: Readonly<Record<string, AnyNode>> = nodes
    if (own.length) {
      const overlay = editRecord(nodes)
      for (const part of own) overlay[part.id] = part
      node = nodeWith(node, { children: own.map(({ id }) => id) })
      scene = overlay
    }
    const next = placeNode(
      node,
      args.definition,
      { ...input, moving: as === 'moved' && !!stored, faces: args.moving },
      scene,
    )
    // What someone else changed since the pickup, and this move does not, stays theirs.
    const now = stored && useScene.document.get(origin.id)
    if (now && now.parentId === stored.parentId && next.node.parentId === stored.parentId) {
      const { position: _, ...theirs } = changedFields(stored, now) as Record<string, unknown>
      for (const key of Object.keys(changedFields(stored, next.node))) delete theirs[key]
      next.node = nodeWith(next.node, theirs)
    }
    // Alt lets an opening overlap another, never run past its wall.
    return next.valid && !openingFitsWall(next.node, scene)
      ? { ...next, valid: false, reason: placementMessages.fit() }
      : next
  }
  const edit: PreviewGesture<PlacementInput> = {
    begin() {},
    preview(input) {
      lastInput = input
      const nodes = useScene.getState().nodes
      const from = current()
      if (!from) {
        proposal = null
        args.onPreview?.(null)
        return {}
      }
      const host = input.host && nodes[input.host.id]
      if ((input.host && !host) || (input.parentId && !nodes[input.parentId])) {
        // What it was shown on is gone: it is in hand, and on nothing.
        proposal = null
        refuse(placementMessages.generic(), from)
        args.onPreview?.(proposal)
        return {}
      }
      input = { ...input, host }
      if (seen !== nodes) {
        seen = nodes
        origin = from
        connectivity = args.moving ? analyzePortConnectivity(from, nodes) : null
      }
      if (
        input.still &&
        !input.turn &&
        !input.rotationDelta &&
        !input.flipped &&
        !Object.keys(chosen).length
      ) {
        return stays(from)
      }
      unmoved = false
      proposal = land(origin, input, nodes, parts)
      selection = proposal.selection ?? null
      plan = null
      const stood = as === 'moved' && useScene.document.get(from.id)
      if (
        stood &&
        proposal.valid &&
        isUnmoved(stood, proposal.node, patchWith(chosen, proposal.fitted))
      ) {
        return stays(from, proposal)
      }
      let refused: Refusal | undefined
      if (proposal.valid) {
        const planned = () => planOf(proposal!.node, args.definition, as, input)
        ;({ plan, refused } = planned())
        const had = parts.length
        parts = plan ? ownParts(plan) : []
        // The first proposal had no parts to go by yet.
        if (!had && parts.length) {
          proposal = land(origin, input, nodes, parts)
          if (proposal.valid) ({ plan, refused } = planned())
        }
      }
      changes = proposal.changes
      if (as !== 'moved' && proposal.valid && changes?.length)
        plan = withChanges(plan ?? { node: proposal.node }, changes)
      if (plan) proposal.node = plan.node
      if (proposal.valid && refused && !(refused.alt && input.alt)) refuse(refused.reason)
      const { node: put } = proposal
      const movable = nodeRegistry.forNode(put)?.capabilities?.movable
      if (!input.alt && 'position' in put && movable?.isValidPosition) {
        const rotation = 'rotation' in put ? put.rotation : 0
        proposal.valid &&= movable.isValidPosition({
          node: put,
          position: put.position,
          rotation: (Array.isArray(rotation) ? rotation[1] : rotation) ?? 0,
          levelId: input.parentId,
          nodes,
        })
      }
      if (!input.alt && isOccupied(proposal.node, nodes)) refuse(placementMessages.blocked())
      // Alt takes it alone, off its joints.
      connected = []
      if (connectivity && !input.alt) {
        const updates = resolveConnectivityUpdates(connectivity, proposal.node)
        if (updates) connected = updates
        else refuse(jointsCannotFollow())
      }
      if (as === 'moved' && changes) connected = [...connected, ...(changes as typeof connected)]
      if (!proposal.valid && proposal.reason === undefined) refuse(placementMessages.generic())
      const picture = proposal.preview
      if (picture) {
        const checked = proposal
        return () => {
          const drawn = picture()
          args.onPreview?.(checked, drawn)
          return drawn
        }
      }
      publishIntentPlanSnap(proposal.bindingSnap ?? null)
      const drafts =
        plan && proposal.valid ? placementEditPreview({ ...plan, node: proposal.node }) : undefined
      args.onPreview?.(proposal, drafts)
      if (standsWhereProposed(origin) && as === 'moved') {
        const at = proposal.node as AnyNode & { position: [number, number, number] }
        // Refused, it is shown where it is pointed, and opens nothing there.
        const next = written(
          proposal.valid
            ? at
            : hungFrom(input.parentId, at, nodes, proposal.placementPoint !== undefined),
        ) as typeof at
        const pose = {
          position:
            nodeRegistry.forNode(next)?.floorplanScope === 'site'
              ? groundRelativePlacementPosition(next, origin, nodes)
              : next.position,
          ...('rotation' in next && { rotation: next.rotation }),
        }
        const {
          position: _,
          rotation,
          ...fields
        } = changedFields(useScene.document.get(next.id)!, next) as Record<string, unknown>
        const opens = opensHost(placementNeeds(args.definition, next))
        const landing = {
          ...fields,
          ...(!origin.visible && { visible: true }),
          // What opens its host is made for the side it is on.
          ...(opens && rotation !== undefined && { rotation }),
        }
        const hosts = hostsOf(next.parentId, nodes)
        if (hosts.includes(next.id)) return {}
        // The same landing while it stays on one surface: only its pose is told anew.
        if (!landed || !same(onSurface(landed), onSurface(landing))) landed = landing
        if (opens)
          for (const id of [origin.parentId, next.parentId])
            if (id) useScene.getState().markDirty(id as AnyNodeId)
        const moved = nodePatchesPreview([
          { id: next.id, data: pose as Partial<AnyNode> },
          ...connected,
          ...surfaceAttachmentUpdates(next.id, next.parentId, null),
        ])
        const own = { ...landed, ...moved.overrides?.[next.id] }
        return {
          ...moved,
          inputIds: hosts,
          // Someone else may rename or paint it meanwhile: only where it stands is read.
          inputFields: { [next.id]: [...PLACE, ...hostFields(next), ...Object.keys(landed)] },
          overrides: { ...moved.overrides, ...(Object.keys(own).length && { [next.id]: own }) },
        }
      }
      const openingOverrides: Record<string, Record<string, unknown>> = {}
      if (opensHost(placementNeeds(args.definition, proposal.node))) {
        for (const hostId of new Set([
          args.moving ? origin.parentId : null,
          proposal.valid ? proposal.node.parentId : null,
        ])) {
          const host = hostId ? nodes[hostId] : undefined
          if (!host || !('children' in host)) continue
          const children = [
            ...host.children.filter((id) => id !== origin.id),
            ...(proposal.valid && proposal.node.parentId === host.id ? [proposal.node.id] : []),
          ]
          // The same host override while its children stay put: a slide along one wall
          // changes only the opening, so the wall's renderer and its other openings rest.
          const held = hostOverrides.get(host.id)
          const override =
            held?.host === host && same(held.override.children, children)
              ? held.override
              : { children }
          openingOverrides[host.id] = override
          hostOverrides.set(host.id, { host, override })
          useScene.getState().markDirty(host.id)
        }
        openingOverrides[proposal.node.id] = { ...proposal.node }
      }
      // Cross-host openings render in their proposed host frame until the atomic commit.
      const joined = args.moving ? nodePatchesPreview(connected) : undefined
      if (proposal.valid) kept = proposal.node
      return {
        ...joined,
        draftNodes: drafts?.draftNodes ?? [proposal.node],
        overrides: {
          ...drafts?.overrides,
          ...joined?.overrides,
          ...openingOverrides,
          // Its own drawing is hidden: it opens what it is over all the same, and refused it is nowhere.
          ...(joined && {
            [origin.id]: { ...kept, ...(!proposal.valid && { parentId: null }), visible: false },
          }),
        },
      }
    },
    commit(tx) {
      publishIntentPlanSnap(null)
      if (!proposal?.valid || unmoved) return
      const metadata = stripPlacementMetadataFlags(
        tx.get(proposal.node.id)?.metadata ?? proposal.node.metadata,
      )
      const next = nodeWith(proposal.node, { metadata })
      for (const update of connected) tx.updateNode(update.id, update.data)
      if (stored && !copy && lastInput?.alt)
        for (const { id, data } of freedPortLinks(origin, (id) => tx.get(id as AnyNodeId)))
          tx.updateNode(id, data)
      // Bindings now own the surface frame; retire legacy named-surface attachments atomically.
      for (const update of surfaceAttachmentUpdates(next.id, next.parentId, null))
        tx.updateNode(update.id, update.data)
      if (as === 'moved') {
        if (!tx.get(next.id)) return
        if (origin.parentId !== next.parentId)
          tx.reparentNode(next.id, next.parentId as AnyNodeId | null)
        const asked = new Set([...Object.keys(chosen), ...Object.keys(changedFields(origin, next))])
        const changed = Object.entries(changedFields(tx.get(next.id)!, next)).filter(
          ([key]) => asked.has(key) && !['id', 'object', 'type', 'parentId'].includes(key),
        )
        const removals = changed.filter(([key, value]) => value === undefined).map(([key]) => key)
        const data = Object.fromEntries(
          changed.filter(([key]) => !removals.includes(key)),
        ) as Partial<AnyNode>
        const own = { id: next.id as AnyNodeId, data }
        const { update } = joined(
          {
            ...useScene.getState().nodes,
            [next.id]: nodeWith(origin, { parentId: next.parentId }),
          },
          { update: [...connected, own] },
          next,
        )
        for (const { id, data } of update)
          tx.updateNode(id, data, id === next.id ? removals : undefined)
        return
      }
      const { [origin.id]: _draft, ...before } = useScene.getState().nodes
      let whole: PlacementEditPlan = plan ? { ...plan, node: next } : { node: next }
      if (tx.get(next.id)) {
        // What stands for it in the scene gives way to the copy, which names what the plan makes,
        // such as the storey it goes to.
        const { creates, changes } = whole
        tx.applyNodeChanges(placementEditChanges({ creates, changes }))
        const placed = commitFreshPlacementSubtree(
          next.id,
          // What the landing took away goes too.
          { ...changedFields(tx.get(next.id)!, next), visible: true },
          undefined,
          tx,
        )
        if (!placed) return
        committedId = placed
        // A copy leaves its source's joints behind; the plan's are its own.
        const { links } = next as { links?: PortLink[] }
        whole = planFor(whole, nodeWith(tx.get(placed)!, links && { links }))
      }
      const planned = placementEditChanges(whole)
      const linked = joined(before, planned, whole.node)
      const stands = ({ node }: { node: AnyNode }) => !!tx.get(node.id)
      tx.applyNodeChanges({
        create: linked.create.filter((entry) => !stands(entry)),
        update: [
          // What went with the draft is in the copy.
          ...linked.update.filter(({ id }) => tx.get(id)),
          ...linked.create
            .filter(stands)
            .flatMap(({ node }) =>
              'links' in node && node.links ? [{ id: node.id, data: { links: node.links } }] : [],
            ),
        ],
        delete: planned.delete.filter((id) => tx.get(id)),
      })
      selection = proposal.selection ?? placementEditSelection(whole)
    },
    cancel() {
      proposal = null
      plan = null
      publishIntentPlanSnap(null)
      args.onPreview?.(null)
    },
  }
  return {
    edit,
    start: () => {
      const running = runGesture(edit, {
        kind: args.moving ? 'family-move' : 'family-place',
        gesture: args.node.id,
        keepSelection: true,
        // Its tool shows it anew, where it still can be.
        refresh: () => {},
        stale: stored ? () => !useScene.document.get(args.node.id) : undefined,
      })
      return {
        ...running,
        get active() {
          return running.active
        },
        get withdrawn() {
          return running.withdrawn
        },
        /** Stays live when the scene changed since and what it was shown on refuses it or is gone. */
        commit() {
          // Another owner shows it elsewhere: that is no place this one was let go at.
          const overtaken = running.overtaken(args.node.id)
          if (lastInput && (overtaken || seen !== useScene.getState().nodes) && proposal?.valid) {
            const on = proposal.node.parentId
            running.preview(lastInput)
            if (overtaken || proposal?.node.parentId !== on) return
          }
          if (proposal && !proposal.valid) return
          const scope = useInteractionScope.getState()
          try {
            running.commit()
          } catch (error) {
            useInteractionScope.setState(scope)
            committedId = args.node.id
            throw error
          }
          if (committedId !== args.node.id)
            useInteractionScope.getState().finishSubtree(args.node.id)
        },
      }
    },
    changed(click = false) {
      if (!proposal) return false
      const { node } = proposal
      const from = origin
      const host = lastInput?.host?.id
      return changed(() => {
        if (!stored) return [host, node.parentId]
        // Measure the part in hand, not the values its landing would write. A shorter
        // host can also stop taking the shown span where it was offered.
        const scene = createSceneApi(useScene)
        const size = resolveHandles(from).flatMap((h) => {
          if (h.kind !== 'extent' || !h.anchor || h.max == null || h.target) return []
          const limit = typeof h.max === 'function' ? h.max(node, scene) : h.max
          return [h.currentValue(from), h.currentValue(node) > limit + 1e-9]
        })
        return [host, node.parentId, size, footprintSize(from, scene.nodes())]
      }, click)
    },
    proposal: () => proposal,
    committedId: () => committedId,
    /** What the last commit selects: its plan's selection, else the committed node. */
    selection: () => selection ?? [committedId],
  }
}
