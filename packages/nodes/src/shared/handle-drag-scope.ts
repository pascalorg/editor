import { type AnyNodeId, useScene } from '@pascal-app/core'
import { type HeldPress, holdPress, type PressEvent } from '@pascal-app/editor'
import { useEffect, useRef } from 'react'

export type HoldHandle = (
  nodeId: string,
  handle: string,
  press: PressEvent,
  drag: { onMove: (event: PointerEvent) => void; finish: (commit: boolean) => void },
) => HeldPress

/**
 * Holds one host component's selection handles, each claiming the `handle-drag` scope. The snap
 * helpers (`isGridSnapActive()` and friends) resolve the kind's snap context from that scope, and
 * the HUD shows its chip; with no scope, Select mode reads every snap mode as off. `finish` ends
 * the drag once: with true at its own release, with false at whatever calls a press off
 * (`holdPress`), when the node is deleted, and when the host unmounts.
 */
export function useHandleDragScope(): HoldHandle {
  const live = useRef<HeldPress | null>(null)
  useEffect(() => () => live.current?.cancel('unmount'), [])
  return (nodeId, handle, press, { onMove, finish }) => {
    live.current = holdPress({
      press,
      kind: 'handle-drag',
      scope: { kind: 'handle-drag', nodeId, handle },
      stale: () => !useScene.getState().nodes[nodeId as AnyNodeId],
      onMove,
      onRelease: () => finish(true),
      onCancel: () => finish(false),
    })
    return live.current
  }
}
