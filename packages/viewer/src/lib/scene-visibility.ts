import type { Object3D } from 'three'
import { BATCHED_LAYER, SCENE_LAYER, SHADOW_ONLY_LAYER } from './layers'

/**
 * Why an object is currently held off the scene layer.
 *
 * - `isolated` — outside the focused subtree of the viewer's isolation filter (paint isolation).
 * - `room-isolated` — hidden by interactive Blender `/` room isolation (`RoomIsolationSystem`).
 * - `distance-cull` — distant interior furniture culled beyond `INTERIOR_CULL_ENTER_M` (`InteriorCullSystem`).
 * - `capture-hidden` — hidden only for an in-flight capture tile (interior cutaway, `hideTypes`);
 *   never stripped by `temporarilyShowPresentation`.
 * - `shadow-only` — solo mode: out of the color passes, still casting shadows.
 * - `batched` — a merged mesh draws this geometry now; kept on `BATCHED_LAYER` for raycast picking.
 * - `ground-aside` — the site's ground while a level below grade is active: the floor is seen,
 *   and clicked, where the ground was.
 */
export type HiddenReason =
  | 'isolated'
  | 'room-isolated'
  | 'distance-cull'
  | 'capture-hidden'
  | 'shadow-only'
  | 'batched'
  | 'ground-aside'
  | 'xray'
  | 'unmerged'

/**
 * Single owner of `Object3D.layers` for every feature that hides an object.
 *
 * Isolation, solo's shadow-caster pass and batching all hide by clearing
 * {@link SCENE_LAYER}, and they overlap freely — an item can be merged into a
 * batch, then soloed, then isolated. While each stashed and restored the mask privately, the
 * second to finish wrote back a mask the first had since changed. Recording
 * *reasons* rather than masks makes the order irrelevant: the mask is
 * recomputed from the one snapshot taken when the first reason arrived, and
 * handed back only when the last one leaves.
 */
export const SCENE_VISIBILITY_CHANGED = Symbol('pascal:scene-visibility:changed')
function changed(obj: Object3D) {
  ;(obj as Object3D & { [SCENE_VISIBILITY_CHANGED]?: () => void })[SCENE_VISIBILITY_CHANGED]?.()
}

const HOLD = Symbol('pascal:scene-visibility:hold')

/** `applied`: the mask this hold last wrote, so a re-hide that changes nothing can return early. */
type Hold = { original: number; reasons: Set<HiddenReason>; applied?: number }

type Holder = Object3D & { [HOLD]?: Hold }
const effectiveHolds = new WeakMap<Object3D, Hold>()

function effectiveHoldOf(obj: Object3D): Hold | undefined {
  return effectiveHolds.get(obj) ?? (obj as Holder)[HOLD]
}

// Only containers that can mask individual instances may bypass a level's
// isolation. Reuse the same source holds for picking, drawing and captures.
const isolationBatches = new Map<Object3D, () => void>()

export function registerIsolationBatch(batch: Object3D, sync: () => void): () => void {
  isolationBatches.set(batch, sync)
  return () => {
    isolationBatches.delete(batch)
  }
}

export function isIsolationBatch(object: Object3D): boolean {
  return isolationBatches.has(object)
}

export function syncIsolationBatches(): void {
  for (const sync of isolationBatches.values()) sync()
}

/** The reasons that take a node out of the picture itself, so its copy in a batch goes too. */
const HIDES_BATCHED_COPY: readonly HiddenReason[] = ['isolated', 'room-isolated', 'capture-hidden']

/** Whether `source` is isolated out now, captures included: its batch must not draw it either. */
export function isIsolatedOut(source: Object3D): boolean {
  const reasons = effectiveHoldOf(source)?.reasons
  return !!reasons && HIDES_BATCHED_COPY.some((reason) => reasons.has(reason))
}

/**
 * Visits `root` and its ordinary drawable descendants without triggering
 * `CompilerStandIn.materialize()` or mutating compiled page/proxy meshes
 * (which `RenderCompiler` owns via `setVisibility`). Cameras are skipped.
 */
export function traverseSceneVisibility(root: Object3D, visit: (obj: Object3D) => void): void {
  if (root.userData?.compilerPage || root.userData?.compilerProxy) return
  if (!(root as Object3D & { isCamera?: boolean }).isCamera) visit(root)
  if (root.userData?.compilerStandIn) return
  for (const child of root.children) traverseSceneVisibility(child, visit)
}

/**
 * Expands hidden host node IDs to their semantic descendants so compiled
 * `CompilerStandIn` children (mounted under `compiledRoot` rather than under
 * their React parent) receive the same visibility hold as ordinary descendants.
 * Whole levels stop expansion because `compiler-bridge` applies a storey-level
 * mask to every compiled page on that floor in one operation.
 */
export function expandHiddenHostIds(
  rootIds: Iterable<string>,
  nodes: Readonly<Record<string, { type?: string; children?: readonly string[] } | undefined>>,
): Set<string> {
  const expanded = new Set<string>()
  const visit = (id: string) => {
    if (expanded.has(id)) return
    expanded.add(id)
    const node = nodes[id]
    if (!node || node.type === 'level' || !node.children?.length) return
    for (const childId of node.children) visit(childId)
  }
  for (const id of rootIds) visit(id)
  return expanded
}

/** A level's isolation mask must not hide separately isolated compiled descendants. */
export function sceneMaskIgnoring(obj: Object3D, ignored: readonly HiddenReason[]): number {
  const hold = effectiveHoldOf(obj)
  if (!hold) return obj.layers.mask
  const reasons = new Set(hold.reasons)
  for (const reason of ignored) reasons.delete(reason)
  return heldMask(hold.original, reasons)
}

function captureMask(obj: Object3D): () => void {
  const mask = obj.layers.mask
  const hadEffective = effectiveHolds.has(obj)
  const hold = effectiveHolds.get(obj)
  return () => {
    obj.layers.mask = mask
    if (hadEffective && hold) effectiveHolds.set(obj, hold)
    else effectiveHolds.delete(obj)
    changed(obj)
  }
}

/** Holds `obj` off the scene layer for `reason`. Idempotent per reason. */
export function hideFromScene(obj: Object3D, reason: HiddenReason): void {
  const holder = obj as Holder
  // Solo re-hides whole levels every frame: when nothing rewrote the mask since, there is no work.
  const held = holder[HOLD]
  if (held?.reasons.has(reason) && held.applied === obj.layers.mask) return
  const hold = held ?? { original: obj.layers.mask, reasons: new Set<HiddenReason>() }
  holder[HOLD] = hold
  hold.reasons.add(reason)
  applyHold(obj, hold)
}

/** Drops `reason`, restoring the mask `obj` had before the first one arrived. */
export function showInScene(obj: Object3D, reason: HiddenReason): void {
  const holder = obj as Holder
  const hold = holder[HOLD]
  if (!hold) return

  hold.reasons.delete(reason)
  if (hold.reasons.size > 0) {
    applyHold(obj, hold)
    return
  }

  obj.layers.mask = hold.original
  delete holder[HOLD]
  effectiveHolds.delete(obj)
  changed(obj)
}

/** Layer eligibility before isolation, solo, batching or X-ray presentation holds. */
export function modelLayerMask(obj: Object3D): number {
  return (obj as Holder)[HOLD]?.original ?? obj.layers.mask
}

/** The reasons `obj` is held off the scene layer, if any. */
export function heldReasons(obj: Object3D): ReadonlySet<HiddenReason> | undefined {
  return (obj as Holder)[HOLD]?.reasons
}

/** Effective reasons currently active on `obj`, including temporary capture overrides. */
export function effectiveHeldReasons(obj: Object3D): ReadonlySet<HiddenReason> | undefined {
  const hold = effectiveHoldOf(obj)
  return hold && hold.reasons.size > 0 ? hold.reasons : undefined
}

export function temporarilyShowShadowOnly(root: Object3D): () => void {
  return temporarilyShowHeld(root, ['shadow-only'])
}

/**
 * Lifts what the user's view holds back under `root` — solo's shadow-only
 * levels, paint isolation, and manual `/` room isolation — for one capture: an
 * interior view shows its floor whole, whatever the user isolated. Never lifts
 * capture-owned `'capture-hidden'` holds or batching holds.
 */
export function temporarilyShowPresentation(root: Object3D): () => void {
  const restore = temporarilyShowHeld(root, [
    'shadow-only',
    'isolated',
    'room-isolated',
    'distance-cull',
  ])
  syncIsolationBatches()
  return () => {
    restore()
    syncIsolationBatches()
  }
}

/**
 * The site's ground surfaces set aside, or stood back on, for one capture, whatever the person's
 * view holds: a picture of a floor below grade sees through the ground, one of the whole building
 * stands on it. The returned function gives the person's view back.
 */
export function temporarilySetGroundAside(
  surfaces: readonly Object3D[],
  aside: boolean,
): () => void {
  if (!aside) {
    const restores = surfaces.map((surface) => temporarilyShowHeld(surface, ['ground-aside']))
    return () => {
      for (const restore of restores) restore()
    }
  }
  const held = surfaces.filter((surface) => !(surface as Holder)[HOLD]?.reasons.has('ground-aside'))
  for (const surface of held) hideFromScene(surface, 'ground-aside')
  return () => {
    for (const surface of held) showInScene(surface, 'ground-aside')
  }
}

/** Add a capture-only mask without changing the live visibility reasons or batching. */
export function temporarilyHideFromScene(root: Object3D, reason: HiddenReason): () => void {
  const masks = new Map<Object3D, () => void>()
  traverseSceneVisibility(root, (obj) => {
    masks.set(obj, captureMask(obj))
    const hold = effectiveHoldOf(obj)
    const reasons = new Set(hold?.reasons)
    // Changing level presentation must not reveal isolated geometry or duplicate batch shadows.
    reasons.delete('shadow-only')
    reasons.add(reason)
    applyHold(obj, { original: hold?.original ?? modelLayerMask(obj), reasons })
  })
  return () => {
    for (const restore of masks.values()) restore()
  }
}

/** Temporarily lift specific visibility reasons under `root` without mutating live holds. */
export function temporarilyShowHeld(root: Object3D, lifted: readonly HiddenReason[]): () => void {
  const masks = new Map<Object3D, () => void>()
  traverseSceneVisibility(root, (obj) => {
    const hold = effectiveHoldOf(obj)
    if (!hold || !lifted.some((reason) => hold.reasons.has(reason))) return
    masks.set(obj, captureMask(obj))
    const reasons = new Set(hold.reasons)
    for (const reason of lifted) reasons.delete(reason)
    // A capture needs the original scene geometry, while editor overlays and
    // the reasons not lifted (batching, capture-hidden) retain their own masks.
    if (reasons.size === 0) {
      obj.layers.mask = hold.original
      effectiveHolds.set(obj, { original: hold.original, reasons: new Set() })
      changed(obj)
    } else applyHold(obj, { original: hold.original, reasons })
  })
  return () => {
    for (const restore of masks.values()) restore()
  }
}

function heldMask(original: number, reasons: ReadonlySet<HiddenReason>): number {
  if (!reasons.size) return original
  let mask = original & ~(1 << SCENE_LAYER)
  if (reasons.has('batched')) mask |= 1 << BATCHED_LAYER
  else if (reasons.has('shadow-only')) mask |= 1 << SHADOW_ONLY_LAYER
  if (
    reasons.has('isolated') ||
    reasons.has('room-isolated') ||
    reasons.has('distance-cull') ||
    reasons.has('capture-hidden') ||
    reasons.has('xray') ||
    reasons.has('unmerged')
  ) {
    mask &= ~((1 << SHADOW_ONLY_LAYER) | (1 << BATCHED_LAYER))
  }
  return mask
}

function applyHold(obj: Object3D, hold: Hold): void {
  obj.layers.mask = heldMask(hold.original, hold.reasons)
  hold.applied = obj.layers.mask
  effectiveHolds.set(obj, { original: hold.original, reasons: new Set(hold.reasons) })
  changed(obj)
}
