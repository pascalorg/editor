import {
  formatAngleRadians,
  formatLinearMeasurement,
  type MessageDescriptor,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { create } from 'zustand'
import { parseMeasurement } from '../lib/measurement-parser'

/**
 * Typed coordinate entry shared by the placement tools: a drafted wall's
 * length/angle and a cabinet's distance/offset along its wall. One session at
 * a time; the active tool owns what the two fields mean and reads them on
 * every change, the HUD (`PlacementCoordinateInput`) only displays them.
 */
export type PlacementTypingField = 0 | 1
export type PlacementTypingValues = [string, string]
/** Metres, or radians for an angle; null where there is nothing to read. */
export type PlacementTypingReadings = [number | null, number | null]
type Units = Pick<ReturnType<typeof useViewer.getState>, 'unit' | 'metricNotation'>
export type PlacementTypingProjection = [number, number, number]

export const PLACEMENT_TYPING_DISTANCE_OFFSET: readonly MessageDescriptor[] = [
  /* i18n */ { id: 'editor.placementTyping.distance', message: 'Distance' },
  /* i18n */ { id: 'editor.placementTyping.offset', message: 'Offset' },
]

const ANGLE_LABEL: MessageDescriptor = /* i18n */ {
  id: 'editor.placementTyping.angle',
  message: 'Angle',
}

const LENGTH_LABEL: MessageDescriptor = /* i18n */ {
  id: 'editor.placementTyping.length',
  message: 'Length',
}

export const PLACEMENT_TYPING_LENGTH_ANGLE: readonly MessageDescriptor[] = [
  LENGTH_LABEL,
  ANGLE_LABEL,
]

export type PlacementTypingSession = {
  /** What each field means, in field order; the HUD shows one box per label. */
  labels: readonly MessageDescriptor[]
  fieldDefaults?: PlacementTypingReadings
  activeField?: PlacementTypingField
}

export type PlacementTypingState = {
  isActive: boolean
  labels: readonly MessageDescriptor[]
  fields: PlacementTypingValues
  /** The units each field was begun in: its text goes on meaning that when the units on show change. */
  typedIn: [Units | null, Units | null]
  /** What an empty field stands for, shown in it in the units on show. */
  fieldDefaults: PlacementTypingReadings
  activeField: PlacementTypingField
  projectedPosition: PlacementTypingProjection | null
  submitRevision: number
  begin: (session: PlacementTypingSession) => void
  append: (value: string) => void
  backspace: () => void
  setField: (field: PlacementTypingField, value: string) => void
  setActiveField: (field: PlacementTypingField) => void
  toggleField: () => void
  setProjectedPosition: (position: PlacementTypingProjection | null) => void
  /** What the fields left to the pointer read now. */
  setFieldDefaults: (values: PlacementTypingReadings) => void
  requestCommit: () => void
  clear: () => void
}

const NOTHING_TYPED = {
  fields: ['', ''],
  typedIn: [null, null],
} satisfies Partial<PlacementTypingState>

/** The active field, or another, reads `value` now; the first key settles the units it is read in. */
function withText(
  state: PlacementTypingState,
  value: string,
  field: PlacementTypingField = state.activeField,
) {
  const fields: PlacementTypingValues = [...state.fields]
  const typedIn: PlacementTypingState['typedIn'] = [...state.typedIn]
  if (!(fields[field] && typedIn[field])) {
    const { unit, metricNotation } = useViewer.getState()
    typedIn[field] = { unit, metricNotation }
  }
  fields[field] = value
  return { fields, typedIn }
}

export const usePlacementTyping = create<PlacementTypingState>((set) => ({
  isActive: false,
  labels: [],
  ...NOTHING_TYPED,
  fieldDefaults: [null, null],
  activeField: 0,
  projectedPosition: null,
  submitRevision: 0,
  begin: ({ labels, fieldDefaults = [null, null], activeField = 0 }) =>
    set({
      isActive: true,
      labels,
      ...NOTHING_TYPED,
      fieldDefaults,
      activeField: labels.length > 1 ? activeField : 0,
      projectedPosition: null,
    }),
  append: (value) =>
    set((state) => ({
      isActive: true,
      ...withText(state, state.fields[state.activeField] + value),
    })),
  backspace: () => set((state) => withText(state, state.fields[state.activeField].slice(0, -1))),
  setField: (field, value) =>
    set((state) => ({ isActive: true, ...withText(state, value, field) })),
  setActiveField: (activeField) => set({ activeField }),
  toggleField: () =>
    set((state) => ({ activeField: state.activeField === 0 && state.labels.length > 1 ? 1 : 0 })),
  setProjectedPosition: (projectedPosition) => set({ projectedPosition }),
  setFieldDefaults: (fieldDefaults) =>
    set((state) =>
      state.fieldDefaults.every((value, field) => value === fieldDefaults[field])
        ? state
        : { fieldDefaults },
    ),
  requestCommit: () =>
    set((state: PlacementTypingState) => ({ submitRevision: state.submitRevision + 1 })),
  clear: () =>
    set({
      isActive: false,
      labels: [],
      ...NOTHING_TYPED,
      fieldDefaults: [null, null],
      activeField: 0,
      projectedPosition: null,
    }),
}))

/** Keys that extend a field: digits, unit letters, separators, signs, fractions. */
export function isPlacementTypingKey(key: string): boolean {
  return key.length === 1 && /^[0-9a-zA-Z.'"+\-/ ]$/.test(key)
}

/**
 * Keys that may open a session. Letters only ever continue a field, so a
 * tool's single-letter shortcuts keep working until a number is typed.
 */
export function isPlacementTypingStartKey(key: string): boolean {
  return key.length === 1 && /^[0-9.]$/.test(key)
}

export type PlacementTypingKeyOutcome = 'edit' | 'commit' | 'clear' | 'held'

export type PlacementTypingKeyOptions = {
  /**
   * Opens a session for a start key (or Tab, with `tabBegins`) when none is
   * active. Returns false when the tool cannot take typed entry right now.
   */
  begin?: (activeField: PlacementTypingField) => boolean
  /** Tab with no session opens one on the second field. */
  tabBegins?: boolean
}

/**
 * The one keyboard convention for typed entry. Tab or comma switches field; a lone field takes the comma as a decimal one.
 * Enter asks the tool to commit, Escape clears the session (the tool's next
 * Escape cancels its draft), Backspace edits and Delete empties the active
 * field. An open session has the whole keyboard: every key it takes stops
 * here, and one that means nothing to it is `held` from the shortcuts and the
 * camera, Alt held or not. Listen on the window while it captures. Chords with
 * Cmd or Ctrl are never consumed. Returns null for a key that is not part of typed entry.
 */
export function routePlacementTypingKey(
  event: Pick<
    KeyboardEvent,
    'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'preventDefault' | 'stopImmediatePropagation'
  >,
  options: PlacementTypingKeyOptions = {},
): PlacementTypingKeyOutcome | null {
  if (event.metaKey || event.ctrlKey) return null
  if (event.altKey && !usePlacementTyping.getState().isActive) return null
  const outcome = takeKey(event.key, options)
  if (outcome) event.stopImmediatePropagation()
  // Held, it still does what the browser does with it.
  if (outcome && outcome !== 'held') event.preventDefault()
  return outcome
}

function takeKey(
  key: string,
  { begin, tabBegins }: PlacementTypingKeyOptions,
): PlacementTypingKeyOutcome | null {
  const typing = usePlacementTyping.getState()
  if (!typing.isActive) {
    if (isPlacementTypingStartKey(key) && begin?.(0)) usePlacementTyping.getState().append(key)
    else if (!(key === 'Tab' && tabBegins && begin?.(1))) return null
    return 'edit'
  }
  if (key === 'Enter') return 'commit'
  if (key === 'Escape') {
    typing.clear()
    return 'clear'
  }
  if (key === ',' && typing.labels.length === 1) typing.append(key)
  else if (key === 'Tab' || key === ',') typing.toggleField()
  else if (key === 'Backspace') typing.backspace()
  else if (key === 'Delete') typing.setField(typing.activeField, '')
  else if (isPlacementTypingKey(key)) typing.append(key)
  else return 'held'
  return 'edit'
}

/** Parse options for a typed length: a bare number is read in the display unit. */
export function placementTypingLengthOptions(
  unit: 'metric' | 'imperial',
  metricNotation: 'meters' | 'millimeters',
) {
  return {
    bareUnit: unit === 'imperial' ? 'in' : metricNotation === 'millimeters' ? 'mm' : 'm',
    system: unit === 'imperial' ? ('imperial' as const) : ('metric' as const),
  }
}

/**
 * The values typed, read in the units they were typed in: null for an empty field, undefined for
 * what cannot be placed, text that is no measurement or a length that is not above zero.
 */
export function typedPlacementValues() {
  const { isActive, labels, fields, typedIn } = usePlacementTyping.getState()
  return ([0, 1] as const).map((field) => {
    const [text, units] = [fields[field], typedIn[field]]
    if (!(isActive && text.trim() && units)) return null
    const value =
      labels[field] === ANGLE_LABEL
        ? parseMeasurement(text, { kind: 'angle', unitId: 'rad' }, { bareUnit: 'deg' })
        : parseMeasurement(
            text.includes('.') ? text : text.replace(',', '.'),
            { kind: 'length', unitId: 'm' },
            placementTypingLengthOptions(units.unit, units.metricNotation),
          )
    return value == null || (labels[field] === LENGTH_LABEL && value <= 0) ? undefined : value
  }) as [number | null | undefined, number | null | undefined]
}

/** What a field of the entry says: its text and the unit a bare number is read in, or what it stands for. */
export function placementTypingReading(
  { labels, fields, typedIn, fieldDefaults }: PlacementTypingState,
  field: PlacementTypingField,
  { unit, metricNotation }: Units,
): { typed: string; suffix: string; shown: string } {
  const angle = labels[field] === ANGLE_LABEL
  const [typed, units, value] = [fields[field], typedIn[field], fieldDefaults[field]]
  const { bareUnit } = placementTypingLengthOptions(
    units?.unit ?? unit,
    units?.metricNotation ?? metricNotation,
  )
  return {
    typed,
    suffix: !/^[-+0-9.,\s/]*$/.test(typed) ? '' : angle ? '°' : bareUnit === 'in' ? '"' : bareUnit,
    shown:
      value == null
        ? ''
        : angle
          ? formatAngleRadians(value)
          : formatLinearMeasurement(value, unit, metricNotation),
  }
}
