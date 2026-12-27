'use client'

import { usePascalI18n } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  type PlacementTypingField,
  placementTypingReading,
  usePlacementTyping,
} from '../../../store/use-placement-typing'
import { MeasurementPillRow } from '../../editor/measurement-pill'

/**
 * The typed-entry HUD: the measurement pill, one field per label of the session. A typed value is
 * locked; an empty field reads what the pointer gives it. It only displays the session: keys reach
 * the active tool's own handler (`routePlacementTypingKey`), so the same HUD can sit in the 3D view
 * and the plan at once without competing for focus, and the pointer goes through it to the view it
 * is drawn over: taken here, it would leave the view, and what is typed for would go with it.
 */
export function PlacementCoordinateInput() {
  const i18n = usePascalI18n()
  const typing = usePlacementTyping()
  const { isActive, labels, activeField } = typing
  const unit = useViewer((state) => state.unit)
  const metricNotation = useViewer((state) => state.metricNotation)

  if (!isActive) return null

  return (
    <div className="pointer-events-none select-none" data-placement-coordinate-entry>
      <MeasurementPillRow>
        {labels.map((descriptor, index) => {
          const field = index as PlacementTypingField
          const label = i18n._(descriptor)
          const active = field === activeField
          const { typed, suffix, shown } = placementTypingReading(typing, field, {
            unit,
            metricNotation,
          })
          return (
            <span
              className="flex items-center gap-1.5"
              data-placement-coordinate-field={descriptor.id}
              key={descriptor.id}
            >
              <span className={active ? 'text-foreground' : 'text-muted-foreground'}>{label}</span>
              <span
                aria-label={label}
                className={`flex min-w-14 items-center justify-center rounded-sm border px-1 font-mono ${
                  active ? 'border-primary bg-card shadow-sm' : 'border-transparent'
                }`}
                role="status"
              >
                {typed ? (
                  <span className="font-medium text-foreground">
                    {typed}
                    {active ? <Caret /> : null}
                    <span className="text-muted-foreground">{suffix}</span>
                  </span>
                ) : (
                  <span className="text-muted-foreground">
                    {active ? <Caret /> : null}
                    {shown || '\u00a0'}
                  </span>
                )}
              </span>
            </span>
          )
        })}
      </MeasurementPillRow>
    </div>
  )
}

/** Where the next key goes. */
const Caret = () => (
  <span aria-hidden className="mx-px inline-block h-3 w-px bg-primary align-[-2px]" />
)
