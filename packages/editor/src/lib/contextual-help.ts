import type { MessageDescriptor } from '@pascal-app/core'

export type ContextualShortcutHint = {
  // A combo of keys pressed together (rendered joined by "+"). An entry may
  // itself be an array of alternatives (rendered joined by "/"), e.g.
  // [['Cmd/Ctrl', 'Shift'], 'Left click'] → "⌘ / ⇧ + click".
  keys: Array<string | string[]>
  label: MessageDescriptor | string
  // Optional secondary line under the label for a terser qualifier
  // (e.g. "disable 15° snap"). The HUD wraps both lines rather than truncating.
  subtitle?: MessageDescriptor | string
  active?: boolean
  // Keeps a primary gesture visible when secondary shortcuts are collapsed,
  // without highlighting its keycap as pressed.
  pinned?: boolean
}

// `activeHandleDrag.label` value a rotate gizmo sets while dragging, so the
// contextual HUD can surface the rotation snapping mode for the duration.
// Distinct from resize handles,
// which route their own measurement label here.
export const ROTATE_HANDLE_DRAG_LABEL = 'rotate-handle'

// `activeHandleDrag.label` a plain resize / radial-resize arrow sets while
// dragging (when it carries no dimension `measureLabel`). It exists only so the
// interaction scope is non-idle during a resize, which keeps the idle
// select-mode hints off-screen — a resize is its own action, not a selection.
export const RESIZE_HANDLE_DRAG_LABEL = 'resize-handle'

// `activeHandleDrag.label`s for the multi-selection group drags: the body
// drag sessions (2D floorplan + 3D ground plane) and the rotate gizmo. Kept
// here (not in the session/gizmo modules) so `snapping-mode.ts` can resolve
// the group move to the 'item' snap context without importing component code.
export const GROUP_MOVE_DRAG_LABEL = 'group-move-handle'
export const GROUP_ROTATE_DRAG_LABEL = 'group-rotate-handle'

// `activeHandleDrag.label`s for the MEP handles, in 3D and on the plan: one
// point of a run, where Alt detaches the joint, and a fitting, a run or one
// run segment slid along an axis. Their snap context is the kind's own.
export const PATH_POINT_DRAG_LABEL = 'path-point'
export const AXIS_MOVE_DRAG_LABEL = 'axis-move'

export function resolveRotateHandleHelpHints(altPressed: boolean): ContextualShortcutHint[] {
  return [
    {
      keys: [ALT_KEY],
      label: altPressed
        ? /* i18n */ {
            id: 'editor.lib.contextualHelp.rotatingFreely',
            message: 'Rotating freely (no angle step)',
          }
        : /* i18n */ {
            id: 'editor.lib.contextualHelp.holdToRotateFreely',
            message: 'Hold to rotate freely',
          },
      active: altPressed,
    },
  ]
}

export type SelectModeHelpContext = {
  selectedCount: number
  hasMovableSelection: boolean
  /** The selected object takes no plain drag: a second click picks it up instead. */
  picksUpOnClick?: boolean
  hasRotatableSelection: boolean
  hasOpeningRadiusSelection?: boolean
  commandPressed: boolean
  shiftPressed: boolean
  // When a single MEP node is selected its in-world handle rig (click a dot to
  // reveal move arrows) is the real editing path, so the panel leads with the
  // handle-specific hints instead of just the generic Cmd-drag tips.
  mepSelection?: 'run' | 'fitting' | null
}

const COMMAND_KEY = 'Cmd/Ctrl'
const LEFT_CLICK = 'Left click'
const RIGHT_CLICK = 'Right click'
const SHIFT_KEY = 'Shift'
const CLICK = 'Click'
const ALT_KEY = 'Alt'
const ROTATE_KEYS = 'R / T'
const ESC_KEY = 'Esc'

export function resolveSelectModeHelpHints({
  selectedCount,
  hasMovableSelection,
  picksUpOnClick = false,
  hasRotatableSelection,
  hasOpeningRadiusSelection = false,
  commandPressed,
  shiftPressed,
  mepSelection = null,
}: SelectModeHelpContext): ContextualShortcutHint[] {
  const hints: ContextualShortcutHint[] = []

  if (selectedCount === 0) {
    if (!commandPressed && !shiftPressed) return hints

    hints.push({
      keys: [[COMMAND_KEY, SHIFT_KEY], LEFT_CLICK],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.addOrRemoveObjectsFromThe',
        message: 'Add or remove objects from the selection',
      },
      active: true,
    })
    return hints
  }

  // Multi-selection — advertise the group gestures: drag any member to slide
  // the whole selection (2D floor plan body drag + the 3D move gizmo), R / T
  // to step-rotate the group around its bounding-box center.
  if (selectedCount > 1) {
    hints.push({
      keys: [LEFT_CLICK],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.clickOrDragTheSelectionTo',
        message: 'Click or drag the selection to move it as one',
      },
    })
    hints.push({
      keys: [ROTATE_KEYS],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.rotateTheSelection45',
        message: 'Rotate the selection ±45°',
      },
    })
    hints.push({
      keys: [COMMAND_KEY, 'G'],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.groupSelectionSessionOnly',
        message: 'Group selection (session only)',
      },
    })
    hints.push({
      keys: [COMMAND_KEY, SHIFT_KEY, 'G'],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.ungroupSessionSelection',
        message: 'Ungroup session selection',
      },
    })
    hints.push({
      keys: [[COMMAND_KEY, SHIFT_KEY], LEFT_CLICK],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.addOrRemoveObjectsFromThe',
        message: 'Add or remove objects from the selection',
      },
      active: commandPressed || shiftPressed,
    })
    hints.push({
      keys: [ESC_KEY],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.clearTheSelectionOrClickOutside',
        message: 'Clear the selection (or click outside)',
      },
    })
    return hints
  }

  // MEP handle workflow — duct/pipe runs and fittings are edited through the
  // in-world arrow rig that a click on the handle dot reveals, so surface those
  // hints first. A run endpoint's side / up-down arrows swing the run and Alt
  // detaches the joint mid-drag; a fitting's cluster adds rotate arcs, with
  // R / T (and Alt to switch axis) for keyboard rotation.
  if (mepSelection === 'run') {
    hints.push({
      keys: [CLICK],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.clickAHandleDotToShow',
        message: 'Click a handle dot to show move arrows',
      },
    })
    hints.push({
      keys: [ALT_KEY],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.detachTheJointWhileDraggingAn',
        message: 'Detach the joint while dragging an arrow',
      },
    })
  } else if (mepSelection === 'fitting') {
    hints.push({
      keys: [CLICK],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.clickTheHandleDotToShow',
        message: 'Click the handle dot to show move + rotate handles',
      },
    })
    hints.push({
      keys: [ROTATE_KEYS],
      label: /* i18n */ { id: 'editor.lib.contextualHelp.rotate45', message: 'Rotate ±45°' },
    })
    hints.push({
      keys: [ALT_KEY],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.switchTheRotationAxisYX',
        message: 'Switch the rotation axis (Y → X → Z)',
      },
    })
  }

  // The rows are the same whatever modifier is held — guides/snapping are
  // governed by the snapping mode (Shift toggles it), not by the modifier of
  // this gesture, so there are no modifier-specific variants to advertise.
  // Holding Cmd/Ctrl or Shift just lights the selection row.
  if (hasMovableSelection) {
    hints.push({
      keys: [LEFT_CLICK],
      label: picksUpOnClick
        ? /* i18n */ {
            id: 'editor.lib.contextualHelp.clickTheSelectedObjectAgain',
            message: 'Click the selected object again to pick it up',
          }
        : /* i18n */ {
            id: 'editor.lib.contextualHelp.dragSelectedMovableObject',
            message: 'Drag selected movable object',
          },
    })
  }

  if (hasRotatableSelection) {
    hints.push({
      keys: [COMMAND_KEY, RIGHT_CLICK],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.dragLeftOrRightToRotate',
        message: 'Drag left or right to rotate selected object',
      },
    })
  }

  if (hasOpeningRadiusSelection) {
    hints.push({
      keys: [SHIFT_KEY],
      label: /* i18n */ {
        id: 'editor.lib.contextualHelp.adjustOneSideSCornerRadius',
        message: 'Adjust one side’s corner radius',
      },
      active: shiftPressed,
    })
  }

  hints.push({
    keys: [[COMMAND_KEY, SHIFT_KEY], LEFT_CLICK],
    label: /* i18n */ {
      id: 'editor.lib.contextualHelp.addOrRemoveObjectsFromThe',
      message: 'Add or remove objects from the selection',
    },
    active: commandPressed || shiftPressed,
  })

  return hints
}
