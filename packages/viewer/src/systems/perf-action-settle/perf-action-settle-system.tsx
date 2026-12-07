import { useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { useEffect } from 'react'
import { PERF_OVERLAY_ENABLED } from '../../lib/gpu-perf'
import { notifyPerfActionFrame } from '../../lib/perf-actions'
import { registerPerfPendingReader } from '../../lib/perf-pending-work'
import { getPendingWallRebuildCount } from '../wall/wall-system'

// Observe all island geometry producers before the engine's render phase.
// Presentation is acknowledged separately at the engine's actual GPU submission.
const SETTLE_PRIORITY = 100

const PerfActionSettleFrame = () => {
  useEffect(() => {
    const stops = [
      registerPerfPendingReader('dirty-nodes', () => useScene.getState().dirtyNodes.size > 0),
    ]
    return () => {
      for (const stop of stops) stop()
    }
  }, [])
  useFrame(() => {
    // The raw set size, deliberately: the dirty lifecycle now guarantees marks
    // are cleared when their node goes away (undo sweep) and never added for
    // consumerless kinds (GuardedDirtySet), so any lingering mark is a leak
    // that SHOULD fail settle instead of being filtered out here.
    const { dirtyNodes } = useScene.getState()
    notifyPerfActionFrame(dirtyNodes.size, getPendingWallRebuildCount())
  }, SETTLE_PRIORITY)
  return null
}

/**
 * Feeds the action-cost ledger (lib/perf-actions.ts) the per-frame settle
 * state: how much of the scene is still dirty and how many wall neighbour
 * rebuilds the wall system still owes. Without `?perf` the inner component
 * never mounts, so no useFrame subscriber is registered at all.
 */
export const PerfActionSettleSystem = () => {
  if (!PERF_OVERLAY_ENABLED) return null
  return <PerfActionSettleFrame />
}
