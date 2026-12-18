'use client'

import {
  getWallTrimFaces,
  usePascalI18n,
  type WallTrimConfig,
  type WallTrimSpan,
} from '@pascal-app/core'
import { SliderControl } from '@pascal-app/editor'

/** Bounds remain editable in the same wall inspector that edits the moulding. */
export function WallTrimBounds({
  trim,
  length,
  unit: _unit,
  onChange,
}: {
  trim: WallTrimConfig
  length: number
  unit: 'metric' | 'imperial'
  onChange: (patch: Partial<WallTrimConfig>) => void
}) {
  const i18n = usePascalI18n()
  const spans = trim.spans
  const changeSpans = (next: WallTrimSpan[] | undefined) => {
    const faces = [...new Set(next?.map((span) => span.face))]
    onChange({
      spans: next,
      sides: faces.length === 2 ? 'both' : (faces[0] ?? trim.sides),
    })
  }
  const update = (index: number, patch: Partial<WallTrimSpan>) =>
    changeSpans(spans?.map((span, i) => (i === index ? { ...span, ...patch } : span)))
  const button = 'rounded-full border border-border/50 px-2.5 py-0.5 text-xs hover:bg-accent'
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <button
          className={button}
          type="button"
          onClick={() =>
            changeSpans([
              ...(spans ??
                getWallTrimFaces(trim.sides).map((face) => ({ face, u0: 0, u1: length }))),
              ...(spans ? [{ face: getWallTrimFaces(trim.sides)[0]!, u0: 0, u1: length }] : []),
            ])
          }
        >
          {i18n._({ id: 'node.wall.trim.addStretch', message: 'Add stretch' })}
        </button>
        {spans !== undefined && (
          <button className={button} type="button" onClick={() => changeSpans(undefined)}>
            {i18n._({ id: 'node.wall.trim.wholeFace', message: 'Whole face' })}
          </button>
        )}
      </div>
      {spans?.map((span, index) => (
        <div className="flex items-center gap-1" key={`${index}-${span.face}`}>
          <select
            aria-label={i18n._({ id: 'node.wall.trim.face', message: 'Trim face' })}
            value={span.face}
            onChange={(event) => update(index, { face: event.target.value as 'a' | 'b' })}
          >
            {(['a', 'b'] as const).map((face) => (
              <option key={face} value={face}>
                {face.toUpperCase()}
              </option>
            ))}
          </select>
          {(['u0', 'u1'] as const).map((bound) => {
            const label =
              bound === 'u0'
                ? i18n._({ id: 'node.wall.trim.start', message: 'Start' })
                : i18n._({ id: 'node.wall.trim.end', message: 'End' })
            const min = bound === 'u0' ? 0 : Math.min(length, (span.u0 ?? 0) + 0.01)
            const max = bound === 'u0' ? Math.max(0, (span.u1 ?? length) - 0.01) : length
            const current = span[bound] ?? (bound === 'u0' ? 0 : length)
            return (
              <div className="min-w-0 flex-1" key={bound}>
                <SliderControl
                  label={label}
                  max={max}
                  min={min}
                  onChange={(metres) => {
                    if (!Number.isFinite(metres)) return
                    if (bound === 'u0' ? metres < (span.u1 ?? length) : metres > (span.u0 ?? 0))
                      update(index, { [bound]: metres })
                  }}
                  precision={2}
                  step={0.05}
                  unit="m"
                  value={current}
                />
              </div>
            )
          })}
          <button
            className={button}
            type="button"
            onClick={() => changeSpans(spans.filter((_, i) => i !== index))}
          >
            {i18n._({ id: 'node.wall.panel.remove', message: 'Remove' })}
          </button>
        </div>
      ))}
    </div>
  )
}
