'use client'

import { LAWN_LIMITS, usePascalI18n } from '@pascal-app/core'
import { type BrushGesture, createBrushGesture } from '@pascal-app/editor'
import { useMemo, useRef, useState } from 'react'
import { type LawnBrushState, lawnBrushConsumer } from './brush'
import { lawnRefusalMessage } from './refusal'

type Point = [number, number]

/**
 * One lawn brush per view: the shared gesture with the lawn consumer, and the message the view
 * shows (a refusal, or the warning near the point budget).
 */
export function useLawnBrush(siteId: string | undefined): {
  gesture: BrushGesture<LawnBrushState, Point>
  message: string | null
} {
  const i18n = usePascalI18n()
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const i18nRef = useRef(i18n)
  i18nRef.current = i18n
  const gesture = useMemo(
    () =>
      createBrushGesture(
        lawnBrushConsumer({
          siteId,
          onRefusal: (code) => setError(lawnRefusalMessage(code, i18nRef.current)),
          onPointCount: (count) => {
            // A sample that fits replaces any earlier refusal.
            setError(null)
            setWarning(
              count >= LAWN_LIMITS.maxStrokePoints * 0.9
                ? i18nRef.current._(
                    /* i18n */ {
                      id: 'node.lawn.brush.nearBudget',
                      message:
                        'Near this lawn’s {pointBudget}-point budget. Remove older strokes to make room.',
                      values: {
                        pointBudget: LAWN_LIMITS.maxStrokePoints.toLocaleString(
                          i18nRef.current.getLocale(),
                        ),
                      },
                    },
                  )
                : null,
            )
          },
        }),
      ),
    [siteId],
  )
  return { gesture, message: error ?? warning }
}
