import { HANDLE_COLOR, POINT_LOOK } from '../../../lib/point-look'
import { MOVE_DOT_RADIUS, PLAN_POINT_SCALE } from './floorplan-handle-glyphs'

/** A point that may be added: smaller and quieter than a corner. */
export const ADDED_DOT_RADIUS = POINT_LOOK.quiet * PLAN_POINT_SCALE

/** The one look of a point in the plan, by the same measures as in 3D (`POINT_LOOK`). */
export function PlanPoint({
  x,
  y,
  adds = false,
  quiet = false,
  highlight = false,
  held = false,
}: {
  x: number
  y: number
  adds?: boolean
  quiet?: boolean
  highlight?: boolean
  held?: boolean
}) {
  const small = (adds || quiet) && !highlight && !held
  const { light, line, rim, middle } = POINT_LOOK
  const radius = POINT_LOOK[small ? 'quiet' : held ? 'held' : highlight ? 'hover' : 'rest']
  const arm = 2.6 * PLAN_POINT_SCALE
  const plus = adds && highlight && !held
  return (
    <g>
      {/* The one thing a pointer meets, there whatever is drawn: a browser sends no click for a press
          on something that has gone since. */}
      <circle
        cx={x}
        cy={y}
        data-plan-point-target
        fill="transparent"
        r={Math.max(MOVE_DOT_RADIUS.base, (POINT_LOOK.rest + POINT_LOOK.rim) * PLAN_POINT_SCALE)}
      />
      <g opacity={small ? POINT_LOOK.quietOpacity : undefined} pointerEvents="none">
        <circle cx={x} cy={y} fill={light} r={(radius + rim) * PLAN_POINT_SCALE} />
        <circle
          cx={x}
          cy={y}
          data-plan-point={small ? 'quiet' : held ? 'held' : 'point'}
          fill={held ? HANDLE_COLOR : light}
          r={(radius - line / 2) * PLAN_POINT_SCALE}
          stroke={HANDLE_COLOR}
          strokeWidth={line * PLAN_POINT_SCALE}
        />
        {plus ? (
          <path
            d={`M ${x - arm} ${y} H ${x + arm} M ${x} ${y - arm} V ${y + arm}`}
            stroke={HANDLE_COLOR}
            strokeWidth={1.8 * PLAN_POINT_SCALE}
          />
        ) : (
          !small &&
          !held && <circle cx={x} cy={y} fill={HANDLE_COLOR} r={middle * PLAN_POINT_SCALE} />
        )}
      </g>
    </g>
  )
}

/** An outline in hand that is not taken, as in 3D. */
export function RefusedOutline({ points }: { points: readonly (readonly [number, number])[] }) {
  return (
    <polygon
      data-refused-outline
      fill="#ef4444"
      fillOpacity={0.12}
      pointerEvents="none"
      points={points.map(([x, y]) => `${x},${y}`).join(' ')}
      stroke="#ef4444"
      strokeLinejoin="round"
      strokeWidth={2.5}
      vectorEffect="non-scaling-stroke"
    />
  )
}
