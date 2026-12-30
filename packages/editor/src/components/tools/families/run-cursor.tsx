import { formatFixed, usePascalI18n } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { LocalizedHtml as Html } from '@pascal-app/viewer/ui'
import { createPortal } from 'react-dom'
import { EDITOR_LAYER } from '../../../lib/constants'
import type { DrawingPreview } from '../../../lib/drawing-family'
import { RunDirectionFeedback } from '../../../lib/run/run-direction-feedback'
import { RUN_SNAP_CURSOR_COLOR, type RunPoint } from '../../../lib/run/run-geometry'
import { DimensionPill, type DimensionPillPart } from '../../editor/measurement-pill'
import { CursorSphere } from '../shared/cursor-sphere'

export function RunCursor({
  preview,
  profile,
}: {
  preview: DrawingPreview
  profile: Record<string, unknown>
}) {
  const i18n = usePascalI18n()
  const unit = useViewer((s) => s.unit)
  const { cursor, guide, points } = preview
  const start = points[0]
  if (!cursor || !guide) return null
  const { snap, mode, source, select } = guide
  const snapped = !!(guide.port || guide.body)
  const { routingMode, shape, width, height, diameter } = profile
  const delta = cursor.map((v, i) => v - (start?.[i] ?? 0))
  const parts: DimensionPillPart[] = delta.map((value, i) => ({
    value,
    prefix: 'XYZ'[i]!,
    key: 'xyz'[i]!,
    signed: !!start,
  }))
  if (start) parts.unshift({ key: 'length', prefix: 'L', value: Math.hypot(...delta) })
  if (shape && shape !== 'round')
    parts.push(
      { key: 'trunk-w', prefix: 'W', value: Number(width) },
      { key: 'trunk-h', prefix: 'H', value: Number(height) },
    )
  else parts.push({ key: 'diameter', prefix: 'Ø', value: Number(diameter) })
  const primary = start ? (mode === 'vertical' ? 'y' : 'length') : undefined
  const elevated = cursor[1] > 0.001
  const ground: RunPoint = [cursor[0], 0, cursor[2]]

  return (
    <>
      {start && (
        <mesh layers={EDITOR_LAYER} position={start}>
          <sphereGeometry args={[0.07, 16, 12]} />
          <meshBasicMaterial color="#818cf8" depthTest={false} />
        </mesh>
      )}
      {snap && (
        <Html style={{ pointerEvents: 'none' }}>
          {createPortal(
            <div
              style={{
                position: 'fixed',
                left: snap.x,
                top: snap.y,
                pointerEvents: 'none',
                zIndex: 110,
              }}
            >
              <div className="absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-emerald-500 bg-emerald-500/20 ring-2 ring-background" />
            </div>,
            document.body,
          )}
        </Html>
      )}
      {start && (
        <RunDirectionFeedback
          cursor={cursor}
          mode={mode}
          snapped={snapped}
          sourceDirection={source}
          start={start}
          onDirectionSelect={routingMode === 'vertical' ? undefined : select}
        />
      )}
      <CursorSphere
        color={snapped ? RUN_SNAP_CURSOR_COLOR : undefined}
        dotAtTip={elevated || undefined}
        height={elevated ? cursor[1] : undefined}
        position={elevated ? ground : cursor}
      />
      <group position={cursor}>
        <Html
          center
          position={[0, 1.45, 0]}
          style={{ pointerEvents: 'none', userSelect: 'none' }}
          zIndexRange={[100, 0]}
        >
          <div className="flex flex-col items-center gap-1">
            <DimensionPill parts={parts} primary={primary} unit={unit} />
            {start && routingMode === 'vertical' ? (
              <div className="rounded-full border border-border/60 bg-background/90 px-3 py-1 text-xs shadow-sm">
                {i18n._({
                  id: 'editor.tools.distribution.distributionRunTool.targetElevation',
                  message: 'Target elevation: {elevation} m · click or Enter to place',
                  values: { elevation: formatFixed(cursor[1], 2, i18n.getLocale()) },
                })}
              </div>
            ) : null}
          </div>
        </Html>
      </group>
    </>
  )
}
