/**
 * What Escape does to the side panel. It closes the panel only once there is nothing else for it
 * to do: a tool in hand or a selection goes first, wherever the keyboard is, and the panel stays
 * open for the next thing. The editor's own Escape puts the tool down and clears the selection,
 * but it leaves keys pressed in a field alone, so from a field of the panel this says what to do
 * in its place.
 */
export type SidePanelEscape =
  /** Not the panel's: someone is typing elsewhere. */
  | 'ignore'
  /** Nothing in hand, nothing selected: the panel closes. */
  | 'close'
  /** The editor's own Escape sees to the tool or the selection; the panel stays. */
  | 'keep'
  /** A text field of the panel has its Escape first, then gives the keyboard back. */
  | 'release'
  /** A slider or a checkbox of the panel has nothing to drop: cancel now, as the editor would. */
  | 'cancel'

export function sidePanelEscape({
  busy,
  field,
  inPanel,
}: {
  /** A tool is in hand, or something is selected. */
  busy: boolean
  /** What kind of field the keyboard is in, if it is in one. */
  field: 'text' | 'control' | null
  inPanel: boolean
}): SidePanelEscape {
  if (field && !inPanel) return 'ignore'
  if (!busy) return 'close'
  if (!field) return 'keep'
  return field === 'text' ? 'release' : 'cancel'
}

const NOT_TYPED_IN = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'radio',
  'range',
  'reset',
  'submit',
])

/** Whether a field takes typed text, which Escape drops, or is a control with nothing to drop. */
export function fieldKind(target: HTMLElement): 'text' | 'control' {
  if (target instanceof HTMLInputElement) return NOT_TYPED_IN.has(target.type) ? 'control' : 'text'
  return target instanceof HTMLSelectElement ? 'control' : 'text'
}
