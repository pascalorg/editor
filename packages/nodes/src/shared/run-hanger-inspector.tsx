'use client'

import { type AnyNodeId, emitter, isNativeWall, usePascalI18n, useScene } from '@pascal-app/core'
import { SliderControl } from '@pascal-app/editor'
import { useMemo } from 'react'
import { isPortKind } from './linked-port'
import { useNodesFieldPreview } from './live-preview'
import { planRunHangerSlots, type SupportedRun } from './run-hangers'
import SystemCheckPanel from './system-check-panel'

export default function RunHangerInspector({ node }: { node: SupportedRun }) {
  const i18n = usePascalI18n()
  const nodes = useScene((state) => state.nodes)
  const { preview, clear } = useNodesFieldPreview()
  const slots = useMemo(() => planRunHangerSlots(node, nodes), [node, nodes])
  if (!node.autoHangers) return <SystemCheckPanel nodeId={node.id} nodes={nodes} />
  const hosts = Object.values(nodes).filter(
    (candidate) =>
      candidate.parentId === node.parentId &&
      (isNativeWall(candidate) || candidate.type === 'ceiling'),
  )
  const buildOverridePatch = (
    id: string,
    patch: { fraction?: number; skipped?: boolean; hostId?: string },
  ) => {
    const live = useScene.getState().nodes[node.id]
    if (!isPortKind(live, 'duct-segment') && !isPortKind(live, 'pipe-segment')) return null
    return {
      hangerOverrides: {
        ...live.hangerOverrides,
        [id]: { ...live.hangerOverrides?.[id], ...patch },
      },
    }
  }
  const update = (id: string, patch: { fraction?: number; skipped?: boolean; hostId?: string }) => {
    const data = buildOverridePatch(id, patch)
    if (data) useScene.getState().updateNode(node.id, data)
  }
  return (
    <>
      <SystemCheckPanel nodeId={node.id} nodes={nodes} />
      <section className="space-y-2 border-t px-3 py-3">
        <h3 className="text-sm font-medium">
          {i18n._({
            id: 'node.shared.runHangerInspector.individualHangers',
            message: 'Individual hangers',
          })}
        </h3>
        <p className="text-xs text-muted-foreground">
          {i18n._({
            id: 'node.shared.runHangerInspector.positionsAreMeasuredAlongEachPath',
            message:
              'Positions are measured along each path segment. Changing spacing regenerates the numbered slots.',
          })}
        </p>
        <div className="max-h-72 space-y-3 overflow-y-auto">
          {slots.map((slot, index) => {
            const a = node.path[slot.segmentIndex]!
            const b = node.path[slot.segmentIndex + 1]!
            const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
            const hostId = node.hangerOverrides?.[slot.id]?.hostId ?? ''
            return (
              <div key={slot.id} className="space-y-1 rounded border p-2 text-xs">
                <div className="flex justify-between">
                  <span>
                    {i18n._({
                      id: 'node.shared.runHangerInspector.hangerOnSegment',
                      message: 'Hanger {number} · segment {segment}',
                      values: { number: index + 1, segment: slot.segmentIndex + 1 },
                    })}
                  </span>
                  <label>
                    <input
                      type="checkbox"
                      checked={slot.skipped}
                      onChange={(event) => update(slot.id, { skipped: event.target.checked })}
                    />{' '}
                    {i18n._({ id: 'node.shared.runHangerInspector.skip', message: 'Skip' })}
                  </label>
                </div>
                {!slot.skipped && !slot.hanger && (
                  <p role="status" className="text-amber-600 dark:text-amber-400">
                    {i18n._({
                      id: 'node.shared.runHangerInspector.noSupportWithinReachMoveThe',
                      message: 'No support within reach. Move the hanger or choose another host.',
                    })}
                  </p>
                )}
                <SliderControl
                  ariaLabel={i18n._({
                    id: 'node.shared.runHangerInspector.positionLabel',
                    message: 'Hanger {number} position in metres',
                    values: { number: index + 1 },
                  })}
                  label={i18n._({
                    id: 'node.shared.runHangerInspector.positionM',
                    message: 'Position (m)',
                  })}
                  max={length}
                  min={0}
                  onCancel={clear}
                  onChange={(value) => {
                    if (!(Number.isFinite(value) && value >= 0 && value <= length && length > 0))
                      return
                    const data = buildOverridePatch(slot.id, { fraction: value / length })
                    if (data) preview([{ id: node.id, data }])
                  }}
                  onCommit={(value) => {
                    clear()
                    if (!(Number.isFinite(value) && value >= 0 && value <= length && length > 0))
                      return
                    const live = useScene.getState().nodes[node.id]
                    if (!isPortKind(live, 'duct-segment') && !isPortKind(live, 'pipe-segment'))
                      return
                    const currentFraction =
                      live.hangerOverrides?.[slot.id]?.fraction ?? slot.fraction
                    if (Math.abs(value - currentFraction * length) > 0.0005) {
                      update(slot.id, { fraction: value / length })
                    }
                  }}
                  precision={3}
                  restoreOnCommit={false}
                  step={0.1}
                  unit="m"
                  value={Number((slot.fraction * length).toFixed(3))}
                />
                <select
                  aria-label={i18n._({
                    id: 'node.shared.runHangerInspector.supportLabel',
                    message: 'Hanger {number} support',
                    values: { number: index + 1 },
                  })}
                  value={hostId}
                  className="w-full bg-background"
                  onChange={(event) => update(slot.id, { hostId: event.target.value })}
                >
                  <option value="">
                    {i18n._({
                      id: 'node.shared.runHangerInspector.automaticSupport',
                      message: 'Automatic support',
                    })}
                  </option>
                  {hostId && !hosts.some((host) => host.id === hostId) && (
                    <option value={hostId}>
                      {i18n._({
                        id: 'node.shared.runHangerInspector.missingSupport',
                        message: 'Missing support',
                      })}
                    </option>
                  )}
                  {hosts.map((host) => (
                    <option key={host.id} value={host.id}>
                      {host.name || host.type} · {host.id.slice(-6)}
                    </option>
                  ))}
                </select>
                {slot.hanger && (
                  <button
                    type="button"
                    className="underline"
                    onClick={() =>
                      emitter.emit('camera-controls:focus', {
                        nodeId: slot.hanger!.hostId as AnyNodeId,
                      })
                    }
                  >
                    {i18n._({
                      id: 'node.shared.runHangerInspector.revealSupport',
                      message: 'Reveal support',
                    })}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </section>
    </>
  )
}
