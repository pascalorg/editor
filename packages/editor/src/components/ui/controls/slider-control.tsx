'use client'

import {
  acquireSceneInteraction,
  formatNumber,
  parseLocalizedNumber,
  useLocale,
  usePascalI18n,
} from '@pascal-app/core'
import { useCallback, useEffect, useRef, useState } from 'react'
import { previewByHand } from '../../../lib/edit-consent'
import { watchIdle } from '../../../lib/interaction-idle'
import { lingoUnitSpec, measurementHint, parseMeasurement } from '../../../lib/measurement-parser'
import { type RunningGesture, runGesture } from '../../../lib/run-gesture'
import { useLinearDisplay } from '../../../lib/use-linear-display'
import { cn } from '../../../lib/utils'

export interface SliderControlProps {
  label: React.ReactNode
  /** Accessible name when `label` is not a plain string or needs extra context. */
  ariaLabel?: string
  value: number
  onChange: (value: number) => void
  onDragStart?: () => void
  onCommit?: (value: number) => void
  /**
   * The preview is over and its commit is next, not yet begun. For a caller that previews by
   * writing: it takes those writes back here, so the commit's one step starts from before them.
   */
  onRelease?: () => void
  onCancel?: () => void
  previewWhileTyping?: boolean
  min?: number
  max?: number
  precision?: number
  step?: number
  className?: string
  unit?: string
  restoreOnCommit?: boolean
  mixed?: boolean
  /**
   * The readout of a value, in its display unit, when it differs from the value edited (an angle
   * read within ±180° whose stored turn is kept): typing, dragging and stepping use the value.
   */
  readout?: (displayValue: number) => number
  /** Read in place of the value, where one number does not say it; editing is of the value. */
  valueText?: string
  /** Optional inline/row chip (e.g. an intent datum chip with menu and Unbind). */
  chip?: React.ReactNode
  /** Inline accessible status shown when a typed or dragged value hits a physical limit. */
  clampMessage?: string | null
  /** Fired whenever an edited value is clamped to `min` or `max` (or `null` when unclamped). */
  onClamp?: (info: { requested: number; clamped: number; limit: 'min' | 'max' } | null) => void
}

export function parseSliderBareValue(text: string, locale: string): number | null {
  return parseLocalizedNumber(text, locale)
}

function stepPrecision(s: number): number {
  if (s <= 0) return 0
  return Math.max(0, Math.ceil(-Math.log10(s)))
}

/** What takes the arrow keys itself while it has the focus. */
const TAKES_KEYS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="textbox"]'

function getStepMultiplier(modifiers: {
  shiftKey?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
}): number {
  if (modifiers.shiftKey) return 10
  if (modifiers.metaKey || modifiers.ctrlKey || modifiers.altKey) return 0.1
  return 1
}

function getAdjustedStep(
  baseStep: number,
  modifiers: {
    shiftKey?: boolean
    metaKey?: boolean
    ctrlKey?: boolean
    altKey?: boolean
  },
): number {
  return baseStep * getStepMultiplier(modifiers)
}

export function SliderControl({
  label,
  ariaLabel,
  value,
  onChange,
  onDragStart,
  onCommit,
  onRelease,
  onCancel,
  previewWhileTyping = false,
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
  precision: storedPrecision = 0,
  step: storedStep = 1,
  className,
  unit = '',
  restoreOnCommit = true,
  mixed = false,
  readout,
  valueText,
  chip,
  clampMessage,
  onClamp,
}: SliderControlProps) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const accessibleName = ariaLabel ?? (typeof label === 'string' ? label : undefined)
  // Values and bounds stay in meters; gestures and input use the displayed unit.
  const { isImperial, displayUnit, parseUnit, precision, step, toDisplay, toStored } =
    useLinearDisplay(unit, storedPrecision, storedStep)
  const formatDisplay = useCallback(
    (displayValue: number) =>
      formatNumber(displayValue, {
        locale,
        min: precision,
        max: precision,
      }),
    [locale, precision],
  )

  const [isEditing, setIsEditing] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [isHovered, setIsHovered] = useState(false)
  const [inputValue, setInputValue] = useState(() => formatDisplay(toDisplay(value)))
  // Live readout while dragging. Multi-edit previews write live overrides
  // instead of the scene, so `value` would otherwise stay frozen even though
  // the meshes are moving.
  const [dragDisplay, setDragDisplay] = useState<number | null>(null)

  const dragRef = useRef<{
    // Original value at drag start — preserved across modifier re-anchors so
    // undo/redo rolls back to the pre-drag state, not to a mid-drag anchor.
    originValue: number
    latestValue: number
    changed: boolean
    /** Where the pointer is, when that would take a room away: the value stays short of it. */
    beyond: number | null
    // Anchor pointer position and value — updated whenever modifier keys
    // change so the delta calculation continues smoothly from the current
    // position at the new step size.
    anchorX: number
    anchorValue: number
    stepMultiplier: number
    gesture: RunningGesture<number>
  } | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onDragStartRef = useRef(onDragStart)
  onDragStartRef.current = onDragStart
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit
  const releaseRef = useRef(onRelease)
  releaseRef.current = onRelease
  const cancelRef = useRef(onCancel)
  cancelRef.current = onCancel
  const editingRef = useRef(false)
  const inputDirtyRef = useRef(false)
  const typingPreviewedRef = useRef(false)
  const labelRef = useRef<HTMLDivElement>(null)
  const shown = dragDisplay ?? value
  const valueRef = useRef(shown)
  valueRef.current = shown

  const clamp = useCallback((val: number) => Math.min(Math.max(val, min), max), [min, max])
  const clampWithReport = useCallback(
    (val: number) => {
      const clamped = clamp(val)
      if (onClamp) {
        if (val < min - 1e-9) onClamp({ requested: val, clamped, limit: 'min' })
        else if (val > max + 1e-9) onClamp({ requested: val, clamped, limit: 'max' })
        else onClamp(null)
      }
      return clamped
    },
    [clamp, min, max, onClamp],
  )
  // Apply a signed display-unit delta to a stored value, rounding in the
  // display unit and clamping in the stored unit.
  const applyDisplayDelta = useCallback(
    (storedValue: number, displayDelta: number, displayStep: number) =>
      clampWithReport(
        toStored(
          Number.parseFloat(
            (toDisplay(storedValue) + displayDelta).toFixed(stepPrecision(displayStep)),
          ),
        ),
      ),
    [clampWithReport, toDisplay, toStored],
  )

  const commitSingleStep = useCallback((nextValue: number, options?: { previewed?: boolean }) => {
    const gesture = runGesture<number>(
      {
        begin: () => {},
        preview: (val) => {
          if (!options?.previewed && onCommitRef.current) {
            previewByHand(() => onChangeRef.current(val))
          }
          return {}
        },
        commit: () => {
          if (onCommitRef.current) {
            onCommitRef.current(nextValue)
          } else {
            onChangeRef.current(nextValue)
          }
        },
        cancel: () => {
          cancelRef.current?.()
        },
      },
      { kind: 'slider', keepSelection: true },
    )
    gesture.preview(nextValue)
    releaseRef.current?.()
    gesture.commit()
  }, [])

  useEffect(() => {
    if (!isEditing) {
      setInputValue(formatDisplay(toDisplay(value)))
    }
  }, [value, isEditing, toDisplay, formatDisplay])

  // Wheel support on the label
  useEffect(() => {
    const el = labelRef.current
    if (!el) return
    const handleWheel = (e: WheelEvent) => {
      if (isEditing || dragRef.current) return
      e.preventDefault()
      const direction = e.deltaY < 0 ? 1 : -1
      const s = getAdjustedStep(step, e)
      const final = applyDisplayDelta(valueRef.current, direction * s, s)
      if (final !== valueRef.current) {
        commitSingleStep(final)
      }
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [isEditing, step, applyDisplayDelta, commitSingleStep])

  // Arrow key support while hovered
  useEffect(() => {
    if (!isHovered || isEditing || isDragging) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (dragRef.current || document.activeElement?.closest(TAKES_KEYS)) return
      let direction = 0
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') direction = 1
      else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') direction = -1
      if (direction !== 0) {
        e.preventDefault()
        const s = getAdjustedStep(step, e)
        const final = applyDisplayDelta(valueRef.current, direction * s, s)
        if (final !== valueRef.current) {
          commitSingleStep(final)
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isHovered, isEditing, isDragging, step, applyDisplayDelta, commitSingleStep])

  const handleLabelPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (isEditing || dragRef.current) return
      e.preventDefault()
      const originValue = valueRef.current
      const dragState = {
        originValue,
        latestValue: originValue,
        changed: false,
        beyond: null as number | null,
        anchorX: e.clientX,
        anchorValue: originValue,
        stepMultiplier: getStepMultiplier(e),
        gesture: null as unknown as RunningGesture<number>,
      }
      // What others do meanwhile waits, as for any press: else it would be written over unseen.
      const letGo = acquireSceneInteraction()
      const idle = watchIdle(() => gesture.cancel())
      const gesture = runGesture<number>(
        {
          begin: () => {
            onDragStartRef.current?.()
          },
          preview: (nextValue) => {
            // Only forward live moves when the caller separates preview from commit
            // (or explicitly opts out of commit-only mode for local UI state). Legacy
            // single-callback callers keep zero document writes until commit.
            if (
              (onCommitRef.current || !restoreOnCommit) &&
              !previewByHand(() => onChangeRef.current(nextValue), { ask: true })
            ) {
              dragState.beyond = nextValue
              return {}
            }
            dragState.beyond = null
            dragState.latestValue = nextValue
            dragState.changed = true
            valueRef.current = nextValue
            setDragDisplay(nextValue)
            return {}
          },
          commit: () => {
            if (onCommitRef.current) {
              onCommitRef.current(dragState.latestValue)
            } else if (
              restoreOnCommit &&
              dragState.changed &&
              dragState.originValue !== dragState.latestValue
            ) {
              onChangeRef.current(dragState.latestValue)
            }
          },
          cancel: () => {
            dragRef.current = null
            setIsDragging(false)
            setDragDisplay(null)
            cancelRef.current?.()
          },
        },
        {
          kind: 'slider',
          onEnd: () => {
            idle.stop()
            letGo()
          },
        },
      )
      dragState.gesture = gesture
      gesture.capturePointer(e.currentTarget, e.pointerId)
      dragRef.current = dragState
      setIsDragging(true)
    },
    [isEditing, restoreOnCommit],
  )

  const handleLabelPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return
      const multiplier = getStepMultiplier(e)
      // If modifier keys changed mid-drag, re-anchor from the current pointer
      // position and value — otherwise the accumulated dx would be applied
      // with a new step size and jump the value (e.g. pressing Cmd while
      // already far from the starting point would snap back toward it).
      if (multiplier !== dragRef.current.stepMultiplier) {
        dragRef.current.anchorX = e.clientX
        dragRef.current.anchorValue = valueRef.current
        dragRef.current.stepMultiplier = multiplier
        return
      }
      const { anchorX, anchorValue } = dragRef.current
      const dx = e.clientX - anchorX
      const s = step * multiplier
      // 4 px per step at default sensitivity
      const newValue = applyDisplayDelta(anchorValue, (dx / 4) * s, s)
      // Back at the value it shows from one that was asked about, there is nothing to ask any more.
      if (newValue !== (dragRef.current.beyond ?? valueRef.current)) {
        dragRef.current.gesture.preview(newValue)
      }
    },
    [step, applyDisplayDelta],
  )

  const handleLabelPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    setIsDragging(false)
    drag.gesture.releasePointer(e.pointerId)
    releaseRef.current?.()
    // A press that never moved the value is not an edit. One let go on a question writes nothing
    // before the answer: what was shown short of it is taken back.
    if (drag.changed && drag.beyond === null) drag.gesture.commit()
    else drag.gesture.cancel()
    setDragDisplay(null)
    // Asked about now that it can be answered.
    if (drag.beyond !== null) commitSingleStep(drag.beyond)
  }, [commitSingleStep])

  const cancelEdit = useCallback(() => {
    const drag = dragRef.current
    dragRef.current = null
    editingRef.current = false
    inputDirtyRef.current = false
    typingPreviewedRef.current = false
    if (drag) {
      drag.gesture.cancel('cancel')
    } else {
      cancelRef.current?.()
    }
    setIsDragging(false)
    setIsEditing(false)
    setDragDisplay(null)
  }, [])

  useEffect(
    () => () => {
      if (dragRef.current) {
        dragRef.current.gesture.cancel('unmount')
      } else if (editingRef.current) {
        cancelRef.current?.()
      }
    },
    [],
  )

  useEffect(() => {
    const cancelOnBlur = () => {
      if (dragRef.current || editingRef.current) cancelEdit()
    }
    window.addEventListener('blur', cancelOnBlur)
    return () => window.removeEventListener('blur', cancelOnBlur)
  }, [cancelEdit])

  useEffect(() => {
    if (!isDragging) return
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancelEdit()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [isDragging, cancelEdit])

  const handleValueClick = useCallback(() => {
    editingRef.current = true
    inputDirtyRef.current = false
    typingPreviewedRef.current = false
    setIsEditing(true)
    setInputValue(formatDisplay(toDisplay(value)))
  }, [value, toDisplay, formatDisplay])

  const parseRawInputValue = useCallback(
    (text: string) => {
      const spec = lingoUnitSpec(unit)
      const parsed = spec
        ? parseMeasurement(text, spec, {
            bareUnit: parseUnit ?? spec.unitId,
            locale,
            system: isImperial ? 'us' : 'metric',
          })
        : null
      const bare = parseSliderBareValue(text, locale)
      // A bare number is in the display unit, so it rounds there. A measurement typed with its
      // own unit is kept exactly: rounding it in the display unit would move it (`1 m` read as
      // `3.28 ft` stores 0.999744 m).
      if (bare !== null) return toStored(Number.parseFloat(bare.toFixed(precision)))
      return parsed
    },
    [unit, parseUnit, locale, isImperial, toStored, precision],
  )

  const parseInputValue = useCallback(
    (text: string) => {
      const raw = parseRawInputValue(text)
      return raw === null ? null : clamp(raw)
    },
    [parseRawInputValue, clamp],
  )

  const submitValue = useCallback(() => {
    if (!editingRef.current) return
    editingRef.current = false
    const dirty = inputDirtyRef.current
    inputDirtyRef.current = false
    const typingPreviewed = typingPreviewedRef.current
    typingPreviewedRef.current = false
    if (!dirty) {
      setIsEditing(false)
      return
    }
    const rawValue = parseRawInputValue(inputValue)
    if (rawValue === null) {
      cancelRef.current?.()
      setInputValue(formatDisplay(toDisplay(value)))
    } else {
      const nextValue = clampWithReport(rawValue)
      commitSingleStep(nextValue, {
        previewed: typingPreviewed,
      })
    }
    setIsEditing(false)
  }, [
    inputValue,
    parseRawInputValue,
    clampWithReport,
    commitSingleStep,
    toDisplay,
    value,
    formatDisplay,
  ])

  const spec = lingoUnitSpec(unit)
  const hint =
    isEditing && spec
      ? measurementHint(inputValue, spec, {
          bareUnit: parseUnit ?? spec.unitId,
          system: isImperial ? 'us' : 'metric',
          locale,
          displayUnit: parseUnit ?? spec.unitId,
          precision,
          clamp,
        })
      : null

  const previewTypedDraft = useCallback(
    (next: number) => {
      if (!(onCommitRef.current || !restoreOnCommit)) return
      typingPreviewedRef.current = true
      previewByHand(() => onChangeRef.current(next))
    },
    [restoreOnCommit],
  )

  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        submitValue()
      } else if (e.key === 'Escape') {
        cancelEdit()
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        // Nudge the draft only: Enter or blur commits it once and Escape discards it.
        e.preventDefault()
        inputDirtyRef.current = true
        const direction = e.key === 'ArrowUp' ? 1 : -1
        const adjustedStep = getAdjustedStep(step, e)
        const draft = parseInputValue(inputValue) ?? value
        const newV = applyDisplayDelta(draft, direction * adjustedStep, adjustedStep)
        if (previewWhileTyping) previewTypedDraft(newV)
        setInputValue(formatDisplay(toDisplay(newV)))
      }
    },
    [
      submitValue,
      cancelEdit,
      inputValue,
      parseInputValue,
      value,
      step,
      applyDisplayDelta,
      previewWhileTyping,
      previewTypedDraft,
      toDisplay,
      formatDisplay,
    ],
  )

  const displayValue = toDisplay(shown)

  const row = (
    <div
      className={cn(
        'group flex h-7 w-full select-none items-center rounded-lg px-2 transition-colors',
        isDragging ? 'bg-black/4 dark:bg-white/5' : 'hover:bg-black/4 dark:hover:bg-white/5',
        className,
      )}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      {/* Label — drag handle */}
      <div
        className={cn(
          'flex shrink-0 cursor-ew-resize items-center gap-1.5 text-xs transition-colors',
          isDragging ? 'text-foreground' : 'text-muted-foreground hover:text-foreground/80',
        )}
        onPointerDown={handleLabelPointerDown}
        onPointerMove={handleLabelPointerMove}
        onPointerUp={handleLabelPointerUp}
        onPointerCancel={cancelEdit}
        onLostPointerCapture={() => {
          if (dragRef.current) cancelEdit()
        }}
        ref={labelRef}
      >
        {/* Grip dots — 2×3 grid */}
        <div
          className={cn(
            'grid grid-cols-2 gap-[2.5px] transition-opacity',
            isDragging ? 'opacity-70' : 'opacity-25 group-hover:opacity-50',
          )}
        >
          {[...Array(6)].map((_, i) => (
            <div className="h-[2px] w-[2px] rounded-full bg-current" key={i} />
          ))}
        </div>
        <span className="font-medium">{label}</span>
      </div>

      <div className="flex-1" />

      {/* Value — click to edit */}
      <div className="flex items-center text-xs">
        {isEditing ? (
          <>
            {hint && (
              <span className="mr-1 shrink-0 whitespace-nowrap text-[10px] text-muted-foreground/50 tabular-nums">
                {hint}
              </span>
            )}
            <input
              aria-label={accessibleName}
              autoFocus
              className="w-14 bg-transparent p-0 text-right font-mono text-foreground outline-none selection:bg-primary/30"
              onBlur={submitValue}
              onChange={(e) => {
                inputDirtyRef.current = true
                setInputValue(e.target.value)
                if (previewWhileTyping) {
                  const next = parseInputValue(e.target.value)
                  if (next !== null) previewTypedDraft(next)
                }
              }}
              onKeyDown={handleInputKeyDown}
              type="text"
              value={inputValue}
            />
            {displayUnit && (
              <span
                className={cn(
                  'ml-[1px] transition-opacity duration-150',
                  hint ? 'opacity-0' : 'text-muted-foreground/40',
                )}
              >
                {displayUnit}
              </span>
            )}
          </>
        ) : mixed && !isDragging ? (
          <button
            type="button"
            aria-label={
              accessibleName
                ? i18n._({
                    id: 'editor.controls.sliderControl.editLabel',
                    message: 'Edit {label}',
                    values: { label: accessibleName },
                  })
                : undefined
            }
            className="flex cursor-text items-center text-muted-foreground transition-colors hover:text-foreground"
            onClick={handleValueClick}
          >
            <span className="font-mono tracking-tight">
              {i18n._({ id: 'editor.controls.sliderControl.mixed', message: 'Mixed' })}
            </span>
          </button>
        ) : (
          <button
            type="button"
            aria-label={
              accessibleName
                ? i18n._({
                    id: 'editor.controls.sliderControl.editLabel',
                    message: 'Edit {label}',
                    values: { label: accessibleName },
                  })
                : undefined
            }
            className="flex cursor-text items-center text-foreground/60 transition-colors hover:text-foreground"
            onClick={handleValueClick}
          >
            <span
              className={valueText ? undefined : 'font-mono tabular-nums tracking-tight'}
              suppressHydrationWarning
            >
              {valueText ?? formatDisplay(readout ? readout(displayValue) : displayValue)}
            </span>
            {displayUnit && !valueText && <span className="ml-[1px] text-muted-foreground">{displayUnit}</span>}
          </button>
        )}
      </div>
    </div>
  )

  if (!(chip || clampMessage)) return row
  return (
    <div className="flex flex-col gap-1" data-slider-row>
      {row}
      {chip ? <div className="flex items-center px-2">{chip}</div> : null}
      {clampMessage ? (
        <p className="px-2 text-[11px] text-amber-600 dark:text-amber-400" role="status">
          {clampMessage}
        </p>
      ) : null}
    </div>
  )
}
