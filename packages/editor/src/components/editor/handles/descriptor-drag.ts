import {
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  createAngleAccumulator,
  type ExtentHandle,
  getNodeIntentPlanAnchor,
  type HandleDragModifiers,
  type HandleEditPlan,
  type HandleReadout,
  isNativeWall,
  type PointHandle,
  type SceneApi,
  TUNING,
} from '@pascal-app/core'
import { fieldsPlan } from '../../../lib/edit-consent'
import { rebasePatch, rebaseStart } from '../../../lib/gesture-changes'
import { nodeWith, patchWith } from '../../../lib/node-with'
import { drawnEdit, editKey } from '../../../lib/shown-edit'
import useEditor, {
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
  isSnappingOff,
} from '../../../store/use-editor'
import { stopOf, useHandleReadout } from '../../../store/use-handle-readout'
import { alignExtent } from './extent-alignment'
import {
  createLinearResizeDragBinding,
  linearResizeFactor,
  type RelatedPreview,
} from './linear-resize-drag'
import { resolveResizeSnapValue } from './resize-snap'

/**
 * View-neutral handle drags. The 3D rig and the floor-plan layer turn a pointer
 * into one scalar or vector input; everything after that (snaps, bounds, the
 * descriptor's patch, its commit hook) is decided here, once, for both views.
 */
export type DescriptorDrag<I> = {
  /** The node the preview and commit land on (`target` redirect, or the node). */
  overrideId: AnyNodeId
  move(input: I, modifiers: HandleDragModifiers): Partial<AnyNode> | null
  commit?: (patch: Partial<AnyNode>) => void
  /** Previews of related nodes the last move asked for (an extent's `previewOverrides`). */
  related?: () => RelatedPreview
  /** The edit the last move planned: what is on screen, and what a release writes. */
  plan?: () => ShownPlan | null
  outline?: DraggedOutline
}

/** The closed outline a point drag shapes: its field, and where the point is, in the parent's frame. */
export type DraggedOutline = { field: string; at: () => [number, number, number] }

export type ShownPlan = {
  /** The whole edit as one string: the same for two that leave the scene alike. */
  readonly key: string
  readonly notice?: string | null
  /** It cannot be built. */
  refused: boolean
}

/** An edit read as it was planned; its key is worked out only when a release asks for it. */
export function shownAs(edit: HandleEditPlan, nodes: Readonly<Record<string, AnyNode>>): ShownPlan {
  let key: string | null = null
  return {
    get key() {
      key ??= editKey(edit, nodes)
      return key
    },
    notice: edit.notice,
    refused: !!edit.refused,
  }
}

type Bound<N> = number | ((node: N, sceneApi: SceneApi) => number) | undefined

export function resolveHandleBound<N>(
  bound: Bound<N>,
  fallback: number,
  node: N,
  sceneApi: SceneApi,
): number {
  if (bound === undefined) return fallback
  return typeof bound === 'function' ? bound(node, sceneApi) : bound
}

/**
 * A descriptor's own commit, planned from the node as it stands at the release: what someone else
 * changed during the drag is kept.
 */
function commitFromCurrent(
  descriptor: Pick<PointHandle<AnyNode>, 'commit'>,
  initialNode: AnyNode,
  overrideId: AnyNodeId,
  sceneApi: SceneApi,
  /** The node as it is stored, when the drag began from a turned one: the turn is an edit too. */
  authored = initialNode,
): (patch: Partial<AnyNode>, modifiers?: HandleDragModifiers) => void {
  const edited = overrideId === initialNode.id ? authored : sceneApi.get(overrideId)
  return (patch, modifiers) => {
    const node = sceneApi.get(initialNode.id as AnyNodeId) ?? initialNode
    const target = sceneApi.get(overrideId)
    const { commit } = descriptor
    commit?.(
      overrideId === initialNode.id ? rebaseStart(initialNode, patch, node) : node,
      edited && target
        ? (Object.assign(
            currentFields(patch, target),
            rebasePatch(edited, patch, target),
          ) as Partial<AnyNode>)
        : patch,
      sceneApi,
      modifiers,
    )
  }
}

/** The patch's fields as the node holds them: a commit still finds the ones the drag left alone. */
const currentFields = (patch: Partial<AnyNode>, node: AnyNode) =>
  Object.fromEntries(
    Object.keys(patch).map((key) => [key, (node as Record<string, unknown>)[key]]),
  ) as Partial<AnyNode>

export type ExtentDrag = DescriptorDrag<number> & {
  initialValue: number
  /** Pointer travel along the axis, in the node's local units, grows the value by this factor. */
  factor: number
  /** The factor for one tick: doubled while a `centerResize` extent resizes about its center. */
  factorFor(modifiers: HandleDragModifiers): number
  min: number
  max: number
  /** Snap (grid, magnetic, connection; Alt skips the optional ones) and clamp one raw value. */
  value(raw: number, modifiers: HandleDragModifiers, fallback: number): number
  /** The descriptor's patch for an already resolved value. */
  patch(value: number, modifiers: HandleDragModifiers): Partial<AnyNode>
}

/**
 * What a size of a wall that is dragged makes of the rooms, on every storey: said beside the
 * pointer, and drawn, before a release writes it. Null for anything but a wall.
 */
export function wallSizePlan(wall: AnyNode, sceneApi: SceneApi) {
  if (!isNativeWall(wall)) return null
  let shown: { nodes: object; key: string; edit: HandleEditPlan; plan: ShownPlan } | null = null
  return {
    show(data: Partial<AnyNode>, height: number) {
      const nodes = sceneApi.nodes()
      const key = JSON.stringify(Object.entries(data).map(([k, v]) => [k, v ?? null]))
      if (shown?.nodes !== nodes || shown.key !== key) {
        const edit = fieldsPlan(nodes, [{ id: wall.id, data }])
        shown = edit && { nodes, key, edit, plan: shownAs(edit, nodes) }
      }
      const edit = shown?.edit ?? null
      const [x, z] = getNodeIntentPlanAnchor(wall, nodes).center
      useHandleReadout.setState({
        nodeId: wall.id,
        items: [],
        drafts: [],
        edit,
        stop: stopOf(edit, [x, height, z]),
      })
    },
    plan: () => shown?.plan ?? null,
    related: (): RelatedPreview => shown?.edit.writes ?? [],
  }
}

/** The edit a drag last planned: what both views show of it, and what a release writes. */
function plannedEdit(nodeId: AnyNodeId, sceneApi: SceneApi) {
  let edit: HandleEditPlan | null = null
  let shown: ShownPlan | null = null
  let drawn: ReturnType<typeof drawnEdit> = { writes: [], drafts: [] }
  return {
    /** Takes the edit of this move, and gives what it does to the dragged node itself. */
    take(next: HandleEditPlan | null): Partial<AnyNode> | undefined {
      edit = next
      shown = edit && shownAs(edit, sceneApi.nodes())
      drawn = edit ? drawnEdit(edit, sceneApi.nodes()) : { writes: [], drafts: [] }
      return drawn.writes.find(([id]) => id === nodeId)?.[1]
    },
    say(items: readonly HandleReadout[], at: readonly number[]) {
      const point: [number, number, number] = [at[0]!, at[1]!, at[2]!]
      useHandleReadout.setState({
        nodeId,
        items,
        drafts: drawn.drafts,
        edit,
        stop: stopOf(edit, point),
      })
    },
    writes: () => drawn.writes,
    hooks: {
      plan: () => shown,
      related: () => drawn.writes,
      commit: () => {
        if (edit && !edit.refused) sceneApi.applyChanges?.(edit.changes)
      },
    },
  }
}

/** Extent drags take the raw scalar: initial value + travel × anchor factor. */
export function createExtentDrag({
  descriptor,
  initialNode,
  nodeId,
  sceneApi,
  modifiers,
}: {
  descriptor: ExtentHandle<AnyNode>
  initialNode: AnyNode
  nodeId: AnyNodeId
  sceneApi: SceneApi
  modifiers: HandleDragModifiers
}): ExtentDrag {
  const binding = createLinearResizeDragBinding({
    descriptor,
    initialNode,
    nodeId,
    sceneApi,
  })
  const commit = commitFromCurrent(descriptor, initialNode, binding.overrideId, sceneApi)
  let held = modifiers
  const min = resolveHandleBound(descriptor.min, Number.NEGATIVE_INFINITY, initialNode, sceneApi)
  const max = resolveHandleBound(descriptor.max, Number.POSITIVE_INFINITY, initialNode, sceneApi)
  const factor = linearResizeFactor(descriptor)
  const centerResizes = (mods: HandleDragModifiers) =>
    descriptor.centerResize === true &&
    descriptor.anchor !== 'center' &&
    (mods.ctrlKey === true || mods.metaKey === true)
  const value = (raw: number, mods: HandleDragModifiers, fallback: number) => {
    const snapped = resolveResizeSnapValue({
      rawValue: raw,
      fallbackValue: fallback,
      gridSnapEnabled: descriptor.gridSnap === true,
      gridSnapActive: isGridSnapActive() && !mods.altKey,
      gridSnapStep: useEditor.getState().gridSnapStep,
      magneticSnapActive: isMagneticSnapActive() && !mods.altKey,
      magneticSnap: descriptor.magneticSnap
        ? (v) => descriptor.magneticSnap?.(initialNode, v, sceneApi) ?? v
        : (v) => alignExtent(descriptor, initialNode, v, sceneApi, centerResizes(mods)),
      connectionSnapActive: !mods.altKey && !isSnappingOff(),
      connectionSnap: descriptor.connectionSnap
        ? (v) => descriptor.connectionSnap?.(initialNode, v, sceneApi) ?? v
        : undefined,
    })
    return Math.min(max, Math.max(min, snapped))
  }
  const initialValue = descriptor.currentValue(initialNode)
  let last = initialValue
  const { plan, readout } = descriptor
  const planned = plannedEdit(nodeId, sceneApi)

  const applyWithPlan = (next: number, mods: HandleDragModifiers): Partial<AnyNode> => {
    held = mods
    const from = plan ? (sceneApi.get(nodeId) ?? initialNode) : initialNode
    let patch = binding.apply(next, mods)
    if (plan) patch = patchWith(patch, planned.take(plan(from, patch, sceneApi, mods)))
    if (readout || plan) {
      const shown = nodeWith(from, patch)
      planned.say(
        readout?.(from, patch, sceneApi, mods) ?? [],
        descriptor.placement.position(shown, sceneApi),
      )
    }
    return patch
  }

  return {
    overrideId: binding.overrideId,
    ...(plan
      ? planned.hooks
      : {
          commit: descriptor.commit && ((patch) => commit(patch, held)),
          related: binding.related,
        }),
    initialValue,
    factor,
    factorFor: (mods) => (centerResizes(mods) ? factor * 2 : factor),
    min,
    max,
    value,
    patch: applyWithPlan,
    move(raw, mods) {
      last = value(raw, mods, last)
      return applyWithPlan(last, mods)
    },
  }
}

/**
 * The sweep a pointer makes about an angle handle's pivot, from the bearing at
 * grab. Whole-node rotation wraps to [-π, π]; other angle handles (a stair's
 * sweep) accumulate past a full turn.
 */
export function createAngleSweep(
  descriptor: Pick<AngleHandle, 'shape'>,
  initialBearing: number,
): (bearing: number) => number {
  if (descriptor.shape !== 'rotate') return createAngleAccumulator(initialBearing)
  return (bearing) =>
    Math.atan2(Math.sin(bearing - initialBearing), Math.cos(bearing - initialBearing))
}

/** Whole-node rotation snaps to the angle step (or descriptor `step`); Alt, `continuous` or snapping off keep it free. */
export function resolveAngleDelta(
  descriptor: Pick<AngleHandle, 'shape' | 'continuous' | 'step'>,
  sweep: number,
  altKey: boolean,
): number {
  if (descriptor.shape !== 'rotate' || descriptor.continuous || altKey || !isAngleSnapActive())
    return sweep
  const step = descriptor.step ?? TUNING.turn.step
  return Math.round(sweep / step) * step
}

/** Angle drags take the raw sweep from `createAngleSweep`. */
export function createAngleDrag({
  descriptor,
  initialNode,
  nodeId,
  sceneApi,
}: {
  descriptor: AngleHandle<AnyNode>
  initialNode: AnyNode
  nodeId: AnyNodeId
  sceneApi: SceneApi
}): DescriptorDrag<number> & { delta(sweep: number, altKey: boolean): number } {
  const delta = (sweep: number, altKey: boolean) => resolveAngleDelta(descriptor, sweep, altKey)
  const overrideId = descriptor.target?.(initialNode, sceneApi) ?? nodeId
  const { plan } = descriptor
  const planned = plannedEdit(nodeId, sceneApi)
  return {
    overrideId,
    delta,
    commit: descriptor.commit && commitFromCurrent(descriptor, initialNode, overrideId, sceneApi),
    ...(plan && planned.hooks),
    move: (sweep, mods) => {
      const from = plan ? (sceneApi.get(nodeId) ?? initialNode) : initialNode
      const patch = descriptor.apply(from, delta(sweep, mods.altKey), sceneApi) as Partial<AnyNode>
      if (!plan) return patch
      const own = planned.take(plan(from, patch, sceneApi, mods))
      planned.say([], descriptor.placement.position(from, sceneApi))
      return patchWith(patch, own)
    },
  }
}

/** Align a footprint's edges, not its centre, to the grid. */
function snapEdgesToGrid(center: number, size: number, step: number): number {
  if (!(step > 0) || !(size > 0)) return Math.round(center / step) * step
  const min = center - size / 2
  return Math.round(min / step) * step + size / 2
}

/**
 * Point drags take the pointer's travel in the node's parent frame. The dragged
 * point is the node's position when it has one, else the handle's own point.
 * The axis off the drag plane stays pinned.
 */
export function createPointDrag({
  descriptor,
  initialNode,
  nodeId,
  sceneApi,
  start,
  authored,
}: {
  descriptor: PointHandle<AnyNode>
  initialNode: AnyNode
  /** The stored node, when `initialNode` is it turned in the hand. */
  authored?: AnyNode
  nodeId: AnyNodeId
  sceneApi: SceneApi
  /** The dragged point in the parent frame at grab. */
  start: readonly [number, number, number]
}): DescriptorDrag<readonly [number, number, number]> {
  const planar = descriptor.plane === 'node-normal' ? 1 : 2
  const { writes, readout, plan } = descriptor
  let held: HandleDragModifiers | undefined
  let at: [number, number, number] = [...start]
  let owned: RelatedPreview = []
  let shown = '[]'
  const planned = plannedEdit(nodeId, sceneApi)
  type Reached = {
    patch: Partial<AnyNode>
    edit: HandleEditPlan | null
    at: [number, number, number]
    nodes: ReturnType<SceneApi['nodes']> | null
  }
  let reached: Reached = { patch: {}, edit: null, at: [...start], nodes: null }
  // The nodes the drag writes, as they were when it first showed them.
  const found = new Map<AnyNodeId, AnyNode | undefined>()
  const overrideId = descriptor.target?.(initialNode, sceneApi) ?? nodeId
  const commitOwn = commitFromCurrent(descriptor, initialNode, overrideId, sceneApi, authored)
  /** Whether a release now writes just what the drag shows, over the values it was drawn on. */
  const holds = (patch: Partial<AnyNode>) => {
    for (const [id, data] of owned) {
      const node = sceneApi.get(id) as Record<string, unknown> | undefined
      const drawn = found.get(id) as Record<string, unknown> | undefined
      if (!node || !drawn) {
        if (node !== drawn) return false
      } else if (Object.keys(data).some((key) => node[key] !== drawn[key])) return false
    }
    return JSON.stringify(writes?.(initialNode, patch, sceneApi, held)) === shown
  }
  return {
    overrideId,
    ...(descriptor.outline && { outline: { field: descriptor.outline, at: () => at } }),
    // What owns the edited point is written; the node's own patch only showed it. Someone else can
    // move, reshape or delete the owner between the last move and the release: theirs stands.
    ...(plan && planned.hooks),
    ...(writes && { related: () => owned }),
    ...((writes || descriptor.commit) && {
      commit: (patch: Partial<AnyNode>) => {
        if (writes && !holds(patch)) return
        if (descriptor.commit) {
          commitOwn(patch, held)
          return
        }
        const update = owned.map(([id, data]) => ({ id, data }))
        if (sceneApi.applyChanges) sceneApi.applyChanges({ update })
        else for (const { id, data } of update) sceneApi.update(id, data)
      },
    }),
    move(delta, mods) {
      const next: [number, number, number] = [
        start[0] + delta[0],
        start[1] + delta[1],
        start[2] + delta[2],
      ]
      // Pin the off-plane axis: Y on the floor plane, depth on a wall face.
      if (planar === 2) next[1] = start[1]
      else next[2] = start[2]
      const extents = descriptor.snapExtents?.(initialNode, sceneApi)
      if (extents && isGridSnapActive() && !mods.altKey) {
        const step = useEditor.getState().gridSnapStep
        next[0] = snapEdgesToGrid(next[0], extents[0], step)
        next[planar] = snapEdgesToGrid(next[planar], extents[1], step)
      }
      held = mods
      at = next
      // A plan is made from the node as it stands now: someone else can edit it during the drag.
      const from = plan && !authored ? (sceneApi.get(nodeId) ?? initialNode) : initialNode
      /** What the drag does with its point at a place; null where nothing would be left of a line. */
      const reach = (at: [number, number, number]): Reached | null => {
        const patch = descriptor.apply(from, at, sceneApi, mods) as Partial<AnyNode>
        const edit = plan?.(from, patch, sceneApi, mods) ?? null
        if (!Object.keys(patch).length || (edit?.refused && !edit.reason)) return null
        return { patch, edit, at, nodes: sceneApi.nodes() }
      }
      // From there it stays at the last place it could go, as the scene has that place now.
      const last = reached
      reached =
        reach(next) ??
        (last.nodes && last.nodes !== sceneApi.nodes()
          ? (reach(last.at) ?? { ...last, patch: {}, edit: null, nodes: null })
          : last)
      let { patch } = reached
      if (plan) {
        const { edit } = reached
        // A plan that changes nothing shows the node as it is, wherever the pointer went. One that
        // writes what owns the node's shape shows that shape on the node.
        const own = planned.take(edit)
        const stays =
          edit && !planned.writes().length && !edit.changes.update.some(({ id }) => id === nodeId)
        patch = stays ? {} : patchWith(patch, own)
      }
      if (readout || plan) planned.say(readout?.(from, patch, sceneApi, mods) ?? [], next)
      if (writes) {
        owned = writes(initialNode, patch, sceneApi, mods)
        shown = JSON.stringify(owned)
        for (const [id] of owned) if (!found.has(id)) found.set(id, sceneApi.get(id))
      }
      return patch
    },
  }
}
