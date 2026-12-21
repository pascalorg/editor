import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  type FenceGateNode,
  type InteractiveState,
  sceneRegistry,
  useInteractive,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { requestViewerFrame } from '@pascal-app/viewer'

/**
 * A gate's mechanism (the walkthrough's E, the viewer's callout) opens and closes it without
 * touching the document: its switch lives in `useInteractive.mechanisms`, and the angle the gate
 * is drawn at lives here, as a pose its geometry builder reads. The saved `openAngle` stays the
 * gate's resting state; an edit to it (the editor's E, the inspector, an undo) takes the gate back.
 */

/** Degrees a closed gate opens to, as the editor's E swings it (`interaction.ts`). */
const OPEN_ANGLE = 90
/** A full swing, as the editor's E runs it. */
const SWING_MS = 520
/** A swing that ends waits at most this many frames for its geometry rebuild before it reports. */
export const MAX_GATE_SETTLE_FRAMES = 120

type Swing = { from: number; to: number; startedAt: number | null; durationMs: number }

/** Angles drawn in place of the saved one. */
const poses = new Map<AnyNodeId, number>()
const swings = new Map<AnyNodeId, Swing>()
/** Gates whose swing has ended, with the frames left to wait for their rebuild. */
const settling = new Map<AnyNodeId, number>()

function isGate(node: AnyNode | undefined): node is FenceGateNode {
  return node?.type === 'fence-gate'
}

const savedAngle = (gate: FenceGateNode) => gate.openAngle ?? 0
const isSavedOpen = (gate: FenceGateNode) => savedAngle(gate) > 0.01

/** Whether the gate's mechanism is on: its switch when it has one, else its saved angle. */
export function isFenceGateOn(gate: FenceGateNode, state: InteractiveState): boolean {
  return state.mechanisms[gate.id as AnyNodeId] ?? isSavedOpen(gate)
}

/** The angle the gate is drawn at: its pose while it has one, else its saved angle. */
export function displayedFenceGateAngle(gate: FenceGateNode): number {
  return poses.get(gate.id as AnyNodeId) ?? savedAngle(gate)
}

/** The gate as its geometry is built: its saved fields, at the angle it is drawn at. */
export function withFenceGatePose<T extends AnyNode>(node: T): T {
  if (!isGate(node)) return node
  const pose = poses.get(node.id as AnyNodeId)
  return pose === undefined || pose === node.openAngle ? node : { ...node, openAngle: pose }
}

/** Whether the gate is mid-swing: its geometry is rebuilt every frame until it lands. */
export function isFenceGateSwinging(nodeId: string): boolean {
  return swings.has(nodeId as AnyNodeId)
}

/** Where a switch sends the gate: open keeps a saved open angle, else opens it fully. */
function targetAngle(gate: FenceGateNode, on: boolean | undefined): number {
  if (on === undefined) return savedAngle(gate)
  if (!on) return 0
  return isSavedOpen(gate) ? savedAngle(gate) : OPEN_ANGLE
}

/** `reportAtRest`: a switch sent it, and whoever waits for that hears it land even if it can't move. */
function startSwing(gate: FenceGateNode, to: number, reportAtRest: boolean) {
  const id = gate.id as AnyNodeId
  const from = displayedFenceGateAngle(gate)
  settling.delete(id)
  if (Math.abs(to - from) < 1e-6) {
    swings.delete(id)
    if (to === savedAngle(gate)) poses.delete(id)
    // Already where its switch sent it: it reports at rest on the next frame, as a landed swing
    // does. A switch taken away (a saved edit taking the gate back) sends nothing to wait for.
    if (reportAtRest) reportAtRestLater(id)
    return
  }
  swings.set(id, {
    from,
    to,
    startedAt: null,
    durationMs: SWING_MS * Math.max(0.15, Math.abs(to - from) / OPEN_ANGLE),
  })
  requestViewerFrame('fence-gate')
}

/**
 * Drops the gate's walkthrough state, switch included, so it is drawn at its saved angle. What
 * then saves its angle (the editor's swing landing, an edit, an undo) reports it at rest.
 */
export function releaseFenceGatePose(nodeId: AnyNodeId) {
  const had = poses.delete(nodeId) || swings.has(nodeId)
  swings.delete(nodeId)
  settling.delete(nodeId)
  useInteractive.getState().removeMechanism(nodeId)
  if (had && isGate(useScene.getState().nodes[nodeId])) useScene.getState().markDirty(nodeId)
}

/** Reports the gate at rest once its geometry is rebuilt (or at once, if it is gone). */
function reportAtRestLater(nodeId: AnyNodeId) {
  settling.set(nodeId, MAX_GATE_SETTLE_FRAMES)
  requestViewerFrame('fence-gate')
}

/**
 * The editor's own swing landed: reports the gate at rest, even when it landed on the angle already
 * saved (then no saved edit reports it, and a walkthrough collider would keep the old leaves).
 */
export function reportFenceGateAtRest(nodeId: AnyNodeId) {
  reportAtRestLater(nodeId)
}

/** Starts a swing for every gate whose switch changed. */
function followSwitches(state: InteractiveState, previous: InteractiveState) {
  if (state.mechanisms === previous.mechanisms) return
  const nodes = useScene.getState().nodes
  const ids = new Set([...Object.keys(state.mechanisms), ...Object.keys(previous.mechanisms)])
  for (const id of ids as Set<AnyNodeId>) {
    const on = state.mechanisms[id]
    if (on === previous.mechanisms[id]) continue
    const gate = nodes[id]
    if (isGate(gate)) startSwing(gate, targetAngle(gate, on), on !== undefined)
  }
}

/**
 * A gate removed, or its saved angle changed (the editor's swing landing, an edit, an undo, a
 * collaborator), leaves its walkthrough state behind, and reports its leaves at rest where they
 * now stand, so the walkthrough's collider follows.
 */
function followSaves(
  nodes: Readonly<Record<string, AnyNode>>,
  previous: Readonly<Record<string, AnyNode>>,
) {
  if (nodes === previous) return
  const ids = new Set<string>([
    ...poses.keys(),
    ...swings.keys(),
    ...Object.keys(useInteractive.getState().mechanisms),
    ...(sceneRegistry.byType['fence-gate'] ?? []),
  ])
  for (const id of ids) {
    const before = previous[id]
    if (!isGate(before)) continue
    const after = nodes[id]
    if (isGate(after) && savedAngle(after) === savedAngle(before)) continue
    releaseFenceGatePose(id as AnyNodeId)
    reportAtRestLater(id as AnyNodeId)
  }
}

/** Gates a live preview took back from the walkthrough, until the preview ends. */
const previewing = new Set<AnyNodeId>()

/**
 * A live preview of a gate's angle (an inspector drag, a script) takes the gate back from the
 * walkthrough as a saved edit does: the preview is drawn, not the pose it would sit under. When the
 * preview ends (committed, cancelled, or back on the saved angle) the gate reports its leaves at
 * rest where they now stand, so the walkthrough's collider follows.
 */
function followOverrides(
  overrides: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  previous: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
) {
  if (overrides === previous) return
  for (const id of new Set([...poses.keys(), ...swings.keys()])) {
    const override = overrides.get(id)
    if (override && override !== previous.get(id) && 'openAngle' in override) {
      releaseFenceGatePose(id)
      previewing.add(id)
    }
  }
  for (const id of previewing) {
    if ('openAngle' in (overrides.get(id) ?? {})) continue
    previewing.delete(id)
    // A preview is drawn by the live build, not the dirty set: the gate is marked dirty so its
    // report waits for the rebuild at the angle it now stands at.
    if (isGate(useScene.getState().nodes[id])) useScene.getState().markDirty(id)
    reportAtRestLater(id)
  }
}

/** Keeps the gates' poses in step with their switches, their saved state and live previews. */
export function watchFenceGatePoses(): () => void {
  const stopSwitches = useInteractive.subscribe(followSwitches)
  const stopSaves = useScene.subscribe((state, previous) =>
    followSaves(state.nodes, previous.nodes),
  )
  const stopOverrides = useLiveNodeOverrides.subscribe((state, previous) =>
    followOverrides(state.overrides, previous.overrides),
  )
  return () => {
    stopSwitches()
    stopSaves()
    stopOverrides()
  }
}

/**
 * One frame of the gates' swings at `now` (ms). A swinging gate is drawn at its eased angle and
 * rebuilt; one that lands reports `mechanism:settled` once its geometry has been rebuilt at rest
 * (it leaves the dirty set), or after `MAX_GATE_SETTLE_FRAMES` frames if that never happens.
 */
export function stepFenceGatePoses(now: number) {
  const scene = useScene.getState()
  for (const [id, swing] of swings) {
    const gate = scene.nodes[id]
    if (!isGate(gate)) {
      swings.delete(id)
      poses.delete(id)
      continue
    }
    if (swing.startedAt === null) swing.startedAt = now
    const progress = Math.min(1, Math.max(0, (now - swing.startedAt) / swing.durationMs))
    const eased = progress * progress * (3 - 2 * progress)
    if (progress < 1) {
      poses.set(id, swing.from + (swing.to - swing.from) * eased)
    } else {
      swings.delete(id)
      if (swing.to === savedAngle(gate)) poses.delete(id)
      else poses.set(id, swing.to)
      settling.set(id, MAX_GATE_SETTLE_FRAMES)
    }
    scene.markDirty(id)
  }
  if (swings.size > 0) requestViewerFrame('fence-gate')

  for (const [id, framesLeft] of settling) {
    // A gate removed meanwhile has no rebuild to wait for: its leaves are gone.
    if (isGate(scene.nodes[id]) && scene.dirtyNodes.has(id) && framesLeft > 1) {
      settling.set(id, framesLeft - 1)
      continue
    }
    settling.delete(id)
    emitter.emit('mechanism:settled', { nodeId: id })
  }
}

/** Forgets every gate's walkthrough state. For tests. */
export function resetFenceGatePoses() {
  for (const id of [...poses.keys(), ...swings.keys(), ...settling.keys()])
    useInteractive.getState().removeMechanism(id)
  poses.clear()
  swings.clear()
  settling.clear()
  previewing.clear()
}
