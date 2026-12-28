import { formatAngleRadians } from '@pascal-app/core'
import { getSceneTheme, useViewer } from '@pascal-app/viewer'
import { EDITOR_LAYER } from '../../../lib/constants'
import type { DrawingPoint } from '../../../lib/drawing-family'
import { DraftMeasurementLabel } from './draft-measurement-label'
import { ToolPreviewLine } from './tool-preview-line'

const COLOR = '#818cf8'
const QUARTER = Math.PI / 2

/** The nearest axis to a leg and how far round from it the leg goes; null while it is a point. */
export function nearestAxisAngle(start: DrawingPoint, end: DrawingPoint) {
  const [dx, dz] = [end[0] - start[0], end[2] - start[2]]
  if (Math.hypot(dx, dz) < 0.01) return null
  const bearing = Math.atan2(dz, dx)
  const axis = Math.round(bearing / QUARTER) * QUARTER
  return { bearing, axis, angle: Math.abs(bearing - axis) }
}

function AxisLine({ at, turn }: { at: DrawingPoint; turn: number }) {
  return (
    <mesh
      frustumCulled={false}
      layers={EDITOR_LAYER}
      position={[at[0], at[1] + 0.026, at[2]]}
      raycast={() => {}}
      renderOrder={0}
      rotation-y={turn}
    >
      <boxGeometry args={[2000, 0.004, 0.035]} />
      <meshBasicMaterial
        color={COLOR}
        depthTest={false}
        depthWrite={false}
        opacity={0.36}
        transparent
      />
    </mesh>
  )
}

/**
 * What a straight leg is set out against: the axes through its start, the square across its end,
 * and the angle it makes with the nearest axis.
 */
export function DraftAxisGuides({ start, end }: { start: DrawingPoint; end: DrawingPoint | null }) {
  const isDark = useViewer((s) => getSceneTheme(s.sceneTheme).appearance === 'dark')
  const turned = end && nearestAxisAngle(start, end)
  const guides = [
    <AxisLine at={start} key="x" turn={0} />,
    <AxisLine at={start} key="z" turn={QUARTER} />,
  ]
  if (!end || !turned) return guides
  const { bearing, axis, angle } = turned
  const reach = Math.hypot(end[0] - start[0], end[2] - start[2])
  const radius = Math.min(0.82, Math.max(0.36, reach * 0.22))
  const around = (heading: number, out: number, up: number): DrawingPoint => [
    start[0] + Math.cos(heading) * out,
    start[1] + up,
    start[2] + Math.sin(heading) * out,
  ]
  return (
    <>
      {guides}
      <AxisLine at={[end[0], start[1], end[2]]} turn={QUARTER - bearing} />
      <ToolPreviewLine
        color={COLOR}
        lineWidth={2}
        points={Array.from({ length: 13 }, (_, i) =>
          around(axis + ((bearing - axis) * i) / 12, radius, 0.05),
        )}
      />
      <DraftMeasurementLabel
        color={isDark ? '#ffffff' : '#111111'}
        label={formatAngleRadians(angle)}
        position={around((axis + bearing) / 2, radius + 0.16, 0.16)}
        shadowColor={isDark ? '#111111' : '#ffffff'}
      />
    </>
  )
}
