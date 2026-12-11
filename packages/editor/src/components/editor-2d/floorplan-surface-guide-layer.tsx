import type { OpeningGuide3D } from '../../store/use-opening-guides'
import { formatMeasurement } from '../editor/measurement-pill'

/** The plan projection of the same surface dimensions and badges drawn in 3D. */
export function FloorplanSurfaceGuideLayer({
  guides,
  unit,
  metricNotation,
  upp,
  rotation,
}: {
  guides: readonly OpeningGuide3D[]
  unit: 'metric' | 'imperial'
  metricNotation: 'meters' | 'millimeters'
  upp: number
  rotation: number
}) {
  return (
    <g pointerEvents="none">
      {guides.map((guide) => {
        const color =
          guide.kind === 'badge' ? '#ec4899' : guide.kind === 'align-line' ? '#ef4444' : '#6366f1'
        const at =
          guide.kind === 'badge' ? guide.at : guide.from.map((v, i) => (v + guide.to[i]!) / 2)
        const label =
          guide.kind === 'badge'
            ? '='
            : guide.kind === 'dimension'
              ? formatMeasurement(guide.value, unit, metricNotation)
              : null
        const width = (label?.length ?? 0) * 6 * upp + 10 * upp
        return (
          <g key={guide.id}>
            {guide.kind !== 'badge' && (
              <line
                x1={guide.from[0]}
                y1={guide.from[2]}
                x2={guide.to[0]}
                y2={guide.to[2]}
                stroke={color}
                strokeWidth={upp}
                strokeDasharray={guide.kind === 'align-line' ? `${4 * upp} ${3 * upp}` : undefined}
              />
            )}
            {label && (
              <g transform={`translate(${at[0]}, ${at[2]}) rotate(${-rotation})`}>
                <rect
                  x={-width / 2}
                  y={-9 * upp}
                  width={width}
                  height={18 * upp}
                  rx={3 * upp}
                  fill={color}
                />
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize={11 * upp}
                  fill="white"
                >
                  {label}
                </text>
              </g>
            )}
          </g>
        )
      })}
    </g>
  )
}
