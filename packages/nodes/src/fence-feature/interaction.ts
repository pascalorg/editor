import { type AnyNodeId, useInteractive, useLiveNodeOverrides, useScene } from '@pascal-app/core'
import {
  displayedFenceGateAngle,
  isFenceGateOn,
  releaseFenceGatePose,
  reportFenceGateAtRest,
} from './walk-pose'

type GateAnimation = { frame: number; target: number }
const animations = new Map<AnyNodeId, GateAnimation>()

export function toggleFenceGate(nodeId: AnyNodeId) {
  const node = useScene.getState().nodes[nodeId]
  if (node?.type !== 'fence-gate') return

  const previous = animations.get(nodeId)
  if (previous) window.cancelAnimationFrame(previous.frame)

  const overrides = useLiveNodeOverrides.getState()
  const liveAngle = overrides.get(nodeId)?.openAngle
  const from = typeof liveAngle === 'number' ? liveAngle : displayedFenceGateAngle(node)
  // Open or closed as the gate stands: its walkthrough switch, else its saved angle (as its button reads).
  const open = isFenceGateOn(node, useInteractive.getState())
  // This swing saves the angle: a pose the walkthrough left gives way to it, from where it stands.
  releaseFenceGatePose(nodeId)
  if (from !== (node.openAngle ?? 0)) overrides.set(nodeId, { openAngle: from })
  const target = previous ? (previous.target === 0 ? 90 : 0) : open ? 0 : 90
  const startedAt = window.performance.now()
  const duration = 520 * Math.max(0.15, Math.abs(target - from) / 90)
  const animation: GateAnimation = { frame: 0, target }

  const step = (time: number) => {
    const current = useScene.getState().nodes[nodeId]
    // Deletion, scene replacement, or an inspector edit invalidates this animation.
    if (current !== node) {
      animations.delete(nodeId)
      useLiveNodeOverrides.getState().clearFields(nodeId, ['openAngle'])
      return
    }

    const progress = Math.min(1, Math.max(0, (time - startedAt) / duration))
    const eased = progress * progress * (3 - 2 * progress)
    if (progress < 1) {
      // Live poses keep intermediate frames out of undo history.
      useLiveNodeOverrides.getState().set(nodeId, {
        openAngle: from + (target - from) * eased,
      })
      animation.frame = window.requestAnimationFrame(step)
      return
    }

    animations.delete(nodeId)
    useScene.getState().updateNode(nodeId, { openAngle: target })
    useLiveNodeOverrides.getState().clearFields(nodeId, ['openAngle'])
    reportFenceGateAtRest(nodeId)
  }

  animations.set(nodeId, animation)
  animation.frame = window.requestAnimationFrame(step)
}

/** R on a gate: swing to the fence's other side, as a door flips. */
export function flipFenceGate(nodeId: AnyNodeId) {
  const node = useScene.getState().nodes[nodeId]
  if (node?.type !== 'fence-gate') return
  useScene.getState().updateNode(nodeId, {
    swing: node.swing === 'outward' ? 'inward' : 'outward',
  })
}
