'use client'

import {PlacementFamilyHelper} from './placement-family-helper'
import { useDrawingFamilyReady } from '../../tools/families/drawing-family-tool'

import { keyLabel, type AnyNode, type AnyNodeId, floorPlacedCollides, nodeRegistry, type TerrainVerb, useHasPointAskSaveHandler, usePascalI18n, useScene, hasNativeTrait, nodeAt } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useIsMobile } from '@pascal-app/viewer/ui'
import {
  AXIS_MOVE_DRAG_LABEL,
  type ContextualShortcutHint,
  GROUP_MOVE_DRAG_LABEL,
  GROUP_ROTATE_DRAG_LABEL,
  PATH_POINT_DRAG_LABEL,
  ROTATE_HANDLE_DRAG_LABEL,
  resolveRotateHandleHelpHints,
  resolveSelectModeHelpHints,
} from '../../../lib/contextual-help'
import { getContextualHelpNodeExtension } from '../../../lib/contextual-help-extension'
import { keyCyclableContinuationContext } from '../../../lib/continuation'
import { canDirectMoveNode, canDirectRotateNode } from '../../../lib/direct-manipulation'
import {
  COMMENT_HUD_TITLE,
  DIVIDE_ROOM_HUD_TITLE,
  MEZZANINE_HUD_TITLE,
  OPENING_HUD_TITLE,
  TERRACE_HUD_TITLE,
  MOVE_ROOM_HUD_TITLE,
  MOVE_SELECTION_HUD_TITLE,
  nodeHudTitle,
  nodeKindHudTitle,
  ERASE_HUD_TITLE,
  PAINT_HUD_TITLE,
  PICK_MATERIAL_HUD_TITLE,
  paintRegionHudTitle,
  RESIZE_HUD_TITLE,
  ROTATE_HUD_TITLE,
  SELECT_HUD_TITLE,
  SMART_MEASURE_HUD_TITLE,
  terrainHudTitle,
  toolHudTitle,
} from '../../../lib/hud-title'
import type { InteractionScope } from '../../../lib/interaction/scope'
import {
  type MezzanineShape,
  useMezzanineDraft,
} from '../../../lib/mezzanine-draft'
import {
  TERRACE_SHAPE_HINT,
  type TerraceShape,
  useTerraceDraft,
} from '../../../lib/terrace-draft'
import {
  type OpeningShape,
  useOpeningDraft,
} from '../../../lib/floor-opening-draft'
import { isFreshPlacementMetadata } from '../../../lib/placement-metadata'
import { MEZZANINE_EDGE_DRAG_LABEL, ROOM_ELEVATION_DRAG_LABEL } from '../../../lib/room-handle-drag'
import { ROOM_MOVE_DRAG_LABEL } from '../../../lib/room-transform-session'
import { usePaintRegionHovering } from '../../../lib/paint-region-hover'
import {
  type PaintMode,
  paintRegionHoverHint,
  usePaintRegionMode,
} from '../../../lib/paint-region-mode'
import { snapContextOf } from '../../../lib/snapping-mode'
import useEditor, { getActiveContinuationContext } from '../../../store/use-editor'
import useInteractionScope, {
  useActiveHandleDrag,
  useMovingNode,
  useReshapingNode,
} from '../../../store/use-interaction-scope'
import { usePointAsk } from '../../../store/use-point-ask'
import { BuildingHelper } from './building-helper'
import { ContextualHelperPanel } from './contextual-helper-panel'
import { transientDraftId, usePlacementNotice } from '../../../hooks/use-placement-notice'
import { ItemHelper } from './item-helper'
import { RegisteredToolHelper } from './registered-tool-helper'

// Reshaping a selected node's geometry (endpoint / curve / polygon corner). The
// snapping chip is the main control; these just name the gesture + Esc.
export function reshapingHints({
  reshape,
  holeIndex,
  outline,
}: Pick<
  Extract<InteractionScope, { kind: 'reshaping' }>,
  'reshape' | 'holeIndex' | 'outline'
>): ContextualShortcutHint[] {
  // A new hole is drawn point by point; there is no corner to move yet.
  if (reshape === 'hole' && holeIndex === -1)
    return openingHints(outline ?? 'polygon').filter(({ keys }) => !keys.includes('Drag'))
  const action =
    reshape === 'curve'
      ? 'Curve'
      : reshape === 'endpoint'
        ? 'Move endpoint'
        : reshape === 'hole' || reshape === 'boundary'
          ? 'Move corner'
          : 'Move point'
  return [
    { keys: ['Drag'], label: action },
    { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
  ]
}

// Sculpt mode's HUD. The verb is named rather than described because it is the one
// piece of state a user loses track of between strokes. This stays even though the
// brush ring now carries the verb in colour (`brushRingColor`): the ring says
// *which* verb only to someone who already knows the mapping, and the HUD is what
// teaches it.
function terrainSculptHints(verb: TerrainVerb, sampling: boolean): ContextualShortcutHint[] {
  if (sampling) {
    return [
      { keys: ['Click'], label: /* i18n */ { id: 'editor.helpers.helperManager.pickTargetHeight', message: 'Pick target height' } },
      { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancelPicking', message: 'Cancel picking' } },
    ]
  }
  const action =
    verb === 'raise'
      ? 'Raise ground'
      : verb === 'lower'
        ? 'Lower ground'
        : verb === 'flatten'
          ? 'Level ground'
          : 'Smooth ground'
  return [
    { keys: ['Drag'], label: action },
    // Nested, so the two render as alternatives ("[ / ]") rather than a chord —
    // a flat `['[', ']']` joins with "+" and would read as "press both".
    { keys: [['[', ']']], label: /* i18n */ { id: 'editor.helpers.helperManager.brushSize', message: 'Brush size' } },
    { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancelStroke', message: 'Cancel stroke' } },
  ]
}

type ActiveModifierKeys = {
  alt: boolean
  command: boolean
  shift: boolean
}

const EMPTY_CONTEXTUAL_HINTS: ContextualShortcutHint[] = []

// The paint tool's region sub-modes: what one gesture draws, then Esc. A
// refused gesture (the per-face cap) shows as the first row.
/** What a click does in each whole-surface sub-mode; only painting teaches the held eyedropper. */
export function paintHints(mode: PaintMode): ContextualShortcutHint[] {
  if (mode === 'pick')
    return [
      { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.paintWithThisMaterial', message: 'Paint with this material' } },
      { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
    ]
  if (mode === 'erase')
    return [{ keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.removeAPaintedPartOrReset', message: 'Remove a painted part, or reset a surface' } }]
  if (mode === 'surface') return [{ keys: [['Alt', 'Option']], label: /* i18n */ { id: 'editor.helpers.helperManager.holdToPickAMaterial', message: 'Hold to pick a material' } }]
  return []
}

export function paintRegionHints(
  mode: 'rectangle' | 'polygon',
  notice: string | null,
  hovering = true,
): ContextualShortcutHint[] {
  const gesture: Record<typeof mode, ContextualShortcutHint> = {
    rectangle: { keys: ['Drag'], label: /* i18n */ { id: 'editor.helpers.helperManager.pressAnywhereDragToTheOpposite', message: 'Press anywhere, drag to the opposite corner' } },
    polygon: { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.addPointClickTheFirstTo', message: 'Add point · click the first to close' } },
  }
  // Off anything the sub-mode draws on, the HUD says where to go instead.
  if (!hovering)
    return [
      ...(notice ? [{ keys: ['!'], label: notice, active: true }] : []),
      { keys: ['Hover'], label: paintRegionHoverHint(mode), active: true },
      { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
    ]
  return [
    ...(notice ? [{ keys: ['!'], label: notice, active: true }] : []),
    gesture[mode],
    ...(mode === 'polygon' ? [{ keys: ['Backspace'], label: /* i18n */ { id: 'editor.helpers.helperManager.removeLastPoint', message: 'Remove last point' } }] : []),
    { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
  ]
}
const DRAW_MEZZANINE = /* i18n */ { id: 'editor.helpers.helperManager.drawTheMezzanine', message: 'Draw the mezzanine' }
const DRAW_OPENING = /* i18n */ { id: 'editor.helpers.helperManager.drawTheOpening', message: 'Draw the opening' }
// "Add mezzanine": the outline gesture for the shape picked in the room panel,
// then Esc; the snapping chip sits below.
export function mezzanineHints(shape: MezzanineShape): ContextualShortcutHint[] {
  return shape === 'rectangle'
    ? [
        { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.setOneCornerThenTheOpposite', message: 'Set one corner, then the opposite' } },
        { keys: ['Drag'], label: DRAW_MEZZANINE },
        { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
      ]
    : [
        { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.addPointClickTheFirstTo', message: 'Add point · click the first to close' } },
        { keys: ['Backspace'], label: /* i18n */ { id: 'editor.helpers.helperManager.removeLastPoint', message: 'Remove last point' } },
        { keys: ['Enter'], label: /* i18n */ { id: 'editor.helpers.helperManager.finish', message: 'Finish' } },
        { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
      ]
}
/** "Cut opening": the outline gesture for the chosen shape, then Esc. */
export function openingHints(shape: OpeningShape): ContextualShortcutHint[] {
  return mezzanineHints(shape).map((hint) =>
    typeof hint.label !== 'string' && hint.label.id === DRAW_MEZZANINE.id ? { ...hint, label: DRAW_OPENING } : hint,
  )
}
const TERRACE_CHIP_HINTS = [TERRACE_SHAPE_HINT]
// The terrace tool: the outline gesture for the chosen shape, then Esc.
export function terraceHints(shape: TerraceShape): ContextualShortcutHint[] {
  return shape === 'rectangle'
    ? [
        { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.setOneCornerThenTheOpposite', message: 'Set one corner, then the opposite' } },
        { keys: ['Drag'], label: /* i18n */ { id: 'editor.helpers.helperManager.drawTheTerrace', message: 'Draw the terrace' } },
        { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.done', message: 'Done' } },
      ]
    : [
        { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.addPointClickTheFirstTo', message: 'Add point · click the first to close' } },
        { keys: ['Backspace'], label: /* i18n */ { id: 'editor.helpers.helperManager.removeLastPoint', message: 'Remove last point' } },
        { keys: ['Enter'], label: /* i18n */ { id: 'editor.helpers.helperManager.finish', message: 'Finish' } },
        { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.done', message: 'Done' } },
      ]
}
export const ROOM_DIVIDE_HINTS: ContextualShortcutHint[] = [
  { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.addPoint', message: 'Add point' } },
  { keys: ['Backspace'], label: /* i18n */ { id: 'editor.helpers.helperManager.removeLastPoint', message: 'Remove last point' } },
  { keys: ['Enter'], label: /* i18n */ { id: 'editor.helpers.helperManager.finishAtTheEdge', message: 'Finish at the edge' } },
  { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
]
const NO_CONTEXTUAL_HELP_SUBSCRIPTION = () => () => {}

function useActiveModifierKeys(): ActiveModifierKeys {
  const [modifiers, setModifiers] = useState<ActiveModifierKeys>({
    alt: false,
    command: false,
    shift: false,
  })

  useEffect(() => {
    const updateModifiers = (event: KeyboardEvent) => {
      const isKeyDown = event.type === 'keydown'
      setModifiers({
        alt: event.altKey || (isKeyDown && event.key === 'Alt'),
        command:
          event.metaKey ||
          event.ctrlKey ||
          (isKeyDown && (event.key === 'Meta' || event.key === 'Control')),
        shift: event.shiftKey || (isKeyDown && event.key === 'Shift'),
      })
    }
    const clearModifiers = () => {
      setModifiers({ alt: false, command: false, shift: false })
    }

    window.addEventListener('keydown', updateModifiers)
    window.addEventListener('keyup', updateModifiers)
    window.addEventListener('blur', clearModifiers)
    return () => {
      window.removeEventListener('keydown', updateModifiers)
      window.removeEventListener('keyup', updateModifiers)
      window.removeEventListener('blur', clearModifiers)
    }
  }, [])

  return modifiers
}

export type MezzanineGesture = 'raise' | 'resize' | 'move'

/**
 * A handle drag on a mezzanine — its floor handle, an edge arrow, or its pick-up
 * (Move / Duplicate) — or null. Its HUD names the mezzanine, not "Resize" or
 * "Move room".
 */
export function mezzanineGesture(
  drag: { nodeId: string; label: string } | null,
  nodes: Readonly<Record<string, AnyNode>>,
): MezzanineGesture | null {
  if (!drag) return null
  const zone = nodeAt(nodes, drag.nodeId, 'zone')
  if (!zone || zone.floor?.support !== 'open') return null
  if (drag.label === ROOM_ELEVATION_DRAG_LABEL) return 'raise'
  if (drag.label === MEZZANINE_EDGE_DRAG_LABEL) return 'resize'
  if (drag.label === ROOM_MOVE_DRAG_LABEL) return 'move'
  return null
}

export const MEZZANINE_GESTURE_HINTS: Record<MezzanineGesture, ContextualShortcutHint[]> = {
  raise: [
    { keys: ['Drag'], label: /* i18n */ { id: 'editor.helpers.helperManager.raiseOrLower', message: 'Raise or lower' } },
    { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
  ],
  resize: [
    { keys: ['Drag'], label: /* i18n */ { id: 'editor.helpers.helperManager.resize', message: 'Resize' } },
    { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
  ],
  move: [
    { keys: ['Left click'], label: /* i18n */ { id: 'editor.helpers.helperManager.placeInsideTheRoom', message: 'Place inside the room' } },
    { keys: [['R', 'T']], label: /* i18n */ { id: 'editor.helpers.helperManager.rotate45', message: 'Rotate ±45°' } },
    { keys: ['Alt'], label: /* i18n */ { id: 'editor.helpers.helperManager.freeMove', message: 'Free move' } },
    { keys: ['Esc'], label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' } },
  ],
}

export type MepHandleGesture = 'edit-path' | 'move'

/**
 * A drag on an MEP handle — a run point, where Alt detaches the joint, or a
 * fitting, run or run segment slid along an axis — or null. Its HUD names the
 * kind and the gesture, not "Resize".
 */
export function mepHandleGesture(
  drag: { nodeId: string; label: string } | null,
): MepHandleGesture | null {
  if (drag?.label === PATH_POINT_DRAG_LABEL) return 'edit-path'
  if (drag?.label === AXIS_MOVE_DRAG_LABEL) return 'move'
  return null
}

export function mepHandleGestureHints(
  gesture: MepHandleGesture,
  altPressed: boolean,
): ContextualShortcutHint[] {
  const cancel: ContextualShortcutHint = {
    keys: ['Esc'],
    label: /* i18n */ { id: 'editor.helpers.helperManager.cancel', message: 'Cancel' },
  }
  if (gesture === 'move') return [cancel]
  return [
    {
      keys: ['Alt'],
      label: /* i18n */ { id: 'editor.helpers.helperManager.detachTheJoint', message: 'Detach the joint' },
      active: altPressed,
    },
    cancel,
  ]
}

/**
 * Whether the armed tool's own hints (`toolHints`) win over the node in hand: a registry tool that
 * holds its draft in a placing scope (the roof's footprint, a fitting, a block) says what its clicks
 * do, where the generic rows misnamed it ("Move roof · Left click: Place" while a click draws a
 * footprint).
 */
export function toolHintsOwnPlacing(
  scope: InteractionScope,
  tool: string | null,
  toolHintCount: number,
): boolean {
  return (
    scope.kind === 'placing' &&
    scope.driver === 'registry-tool' &&
    scope.nodeType === tool &&
    toolHintCount > 0
  )
}

/**
 * Contextual shortcut hints for the Comment (`point-ask`) tool: pointing & smart region capture
 * before clicking, and composing / Architect actions once a bubble is open.
 */
export function commentToolHints({
  altPressed,
  shiftPressed,
  composing,
  enrichedRegions = false,
  freeClick = false,
  noteComposer = false,
}: {
  altPressed: boolean
  shiftPressed: boolean
  composing: boolean
  enrichedRegions?: boolean
  freeClick?: boolean
  noteComposer?: boolean
}): ContextualShortcutHint[] {
  if (composing) {
    if (noteComposer) {
      return [
        {
          keys: ['Enter'],
          label: /* i18n */ { id: 'editor.helpers.helperManager.askArchitect', message: 'Ask Architect' },
          subtitle: /* i18n */ {
            id: 'editor.helpers.helperManager.startAnAiThreadHere',
            message: 'Start an AI thread here',
          },
          pinned: true,
        },
        {
          keys: ['Cmd/Ctrl', 'Enter'],
          label: /* i18n */ { id: 'editor.helpers.helperManager.saveComment', message: 'Save comment' },
          subtitle: /* i18n */ {
            id: 'editor.helpers.helperManager.pinWithoutAskingArchitect',
            message: 'Pin without asking Architect',
          },
          pinned: true,
        },
        {
          keys: ['Shift', 'Click'],
          label: /* i18n */ {
            id: 'editor.helpers.helperManager.addOrRemoveElement',
            message: 'Add or remove element',
          },
          active: shiftPressed,
          pinned: true,
        },
        {
          keys: ['Esc'],
          label: /* i18n */ { id: 'editor.helpers.helperManager.dismiss', message: 'Dismiss' },
        },
      ]
    }
    return [
      {
        keys: ['Enter'],
        label: /* i18n */ { id: 'editor.helpers.helperManager.send', message: 'Send' },
        pinned: true,
      },
      {
        keys: ['Shift', 'Click'],
        label: /* i18n */ {
          id: 'editor.helpers.helperManager.addOrRemoveElement',
          message: 'Add or remove element',
        },
        active: shiftPressed,
        pinned: true,
      },
      {
        keys: ['Esc'],
        label: /* i18n */ { id: 'editor.helpers.helperManager.dismiss', message: 'Dismiss' },
      },
    ]
  }
  return [
    {
      keys: ['Click'],
      label: /* i18n */ { id: 'editor.helpers.helperManager.pinAComment', message: 'Pin a comment' },
      subtitle: freeClick
        ? /* i18n */ {
            id: 'editor.helpers.helperManager.anyObjectWallOrSpace',
            message: 'Any object, wall, or space',
          }
        : /* i18n */ {
            id: 'editor.helpers.helperManager.objectWallOrRoom',
            message: 'Object, wall, or room',
          },
      pinned: true,
    },
    {
      keys: ['Drag'],
      label: /* i18n */ { id: 'editor.helpers.helperManager.smartCapture', message: 'Smart capture' },
      subtitle: enrichedRegions
        ? /* i18n */ {
            id: 'editor.helpers.helperManager.frameAnAreaWithColourMap',
            message: 'Frame an area with colour map',
          }
        : /* i18n */ {
            id: 'editor.helpers.helperManager.frameAnAreaOfTheView',
            message: 'Frame an area of the view',
          },
      pinned: true,
    },
    {
      keys: ['Alt'],
      label: /* i18n */ {
        id: 'editor.helpers.helperManager.targetDeeperSurface',
        message: 'Target deeper surface',
      },
      subtitle: /* i18n */ {
        id: 'editor.helpers.helperManager.wallOrFloorBehindARoom',
        message: 'Wall or floor behind a room',
      },
      active: altPressed,
      pinned: true,
    },
    {
      keys: ['Esc'],
      label: /* i18n */ { id: 'editor.helpers.helperManager.exitComment', message: 'Exit comment' },
    },
  ]
}

export function HelperManager({
  pointAsk,
}: {
  pointAsk?: { enrichedRegions?: boolean; freeClick?: boolean; noteComposer?: boolean }
} = {}) {
  const i18n = usePascalI18n()
  const pointAskActive = usePointAsk((s) => s.active)
  const pointAskComposing = usePointAsk((s) => Boolean(s.bubble))
  const pointAskCardOpen = usePointAsk((s) => {
    if (!s.cardFor) return false
    const pin = s.pins[s.cardFor]
    // Ephemeral pins open on hover; only a persistent thread card (or a synthetic card without a pin record) hides the Comment HUD.
    return !pin || pin.behavior === 'persistent'
  })
  const mode = useEditor((s) => s.mode)
  const tool = useEditor((s) => s.tool)
  const terrainVerb = useEditor((s) => s.terrainVerb)
  const terrainSampling = useEditor((s) => s.terrainSampling)
  const isFirstPersonMode = useEditor((s) => s.isFirstPersonMode)
  const measurementToolKind = useEditor((s) => s.toolDefaults.measurement?.kind)
  const wallMode = useEditor((s) => s.continuationByContext.wall)
  const workspaceMode = useEditor((s) => s.workspaceMode)
  const scope = useInteractionScope((s) => s.scope)
  const paintRegionMode = usePaintRegionMode((s) => s.mode)
  const paintRegionDrawing = paintRegionMode === 'rectangle' || paintRegionMode === 'polygon'
  const paintRegionNotice = usePaintRegionMode((s) => s.notice)
  const paintRegionHovering = usePaintRegionHovering()
  const mezzanineShape = useMezzanineDraft((s) => (s.host ? s.shape : null))
  const openingShape = useOpeningDraft((s) => (s.host ? s.shape : null))
  const terraceShape = useTerraceDraft((s) => (s.host ? s.shape : null))
  const movingNode = useMovingNode()
  // A placement kind that is not placing (a lawn set to paint) shows its tool's own hints instead.
  const placementReady = useDrawingFamilyReady(
    movingNode ? undefined : nodeRegistry.get(mode === 'build' ? (tool ?? '') : ''),
  )
  // A tool whose kind gives placement notices: its transient draft is the node in hand.
  const toolNotices = !!(tool && nodeRegistry.get(tool)?.placementNotice)
  const toolDraftId = useScene((s) => (toolNotices ? transientDraftId(s.nodes) : null))
  const placementNotice = usePlacementNotice(movingNode?.id ?? toolDraftId, toolNotices)
  const reshapingNode = useReshapingNode()
  const activeHandleDrag = useActiveHandleDrag()
  const mezzanineHandle = useScene((s) => mezzanineGesture(activeHandleDrag, s.nodes))
  const mepHandle = mepHandleGesture(activeHandleDrag)
  const mepHandleKind = useScene((s) =>
    mepHandle && activeHandleDrag ? s.nodes[activeHandleDrag.nodeId as AnyNodeId]?.type : undefined,
  )
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const isMobile = useIsMobile()
  const modifiers = useActiveModifierKeys()
  const selectedNodes = useScene(
    useShallow((s) =>
      selectedIds
        .map((id) => s.nodes[id as AnyNodeId])
        .filter((node): node is AnyNode => node !== undefined),
    ),
  )
  const contextualHelpNode =
    scope.kind === 'mesh-editing'
      ? selectedNodes.find((node) => node.id === scope.nodeId) ?? null
      : null
  const contextualHelpExtension = contextualHelpNode
    ? getContextualHelpNodeExtension(nodeRegistry.forNode(contextualHelpNode))
    : undefined
  const contextualEditHints = useSyncExternalStore(
    contextualHelpExtension?.subscribe ?? NO_CONTEXTUAL_HELP_SUBSCRIPTION,
    () =>
      contextualHelpNode
        ? (contextualHelpExtension?.getHints(contextualHelpNode.id) ?? EMPTY_CONTEXTUAL_HINTS)
        : EMPTY_CONTEXTUAL_HINTS,
    () => EMPTY_CONTEXTUAL_HINTS,
  )
  // The snapping context for whatever's active (wall / item / polygon) — drives
  // which snapping chips the HUD shows, derived once and shared by every branch.
  const snapContext = useMemo(
    () =>
      snapContextOf({
        scope,
        mode,
        tool,
        profileOf: (typeOrTool) => nodeRegistry.get(typeOrTool)?.snapProfile,
        profileOfNode: (nodeId) => {
          const node = useScene.getState().nodes[nodeId as AnyNodeId]
          return node ? nodeRegistry.forNode(node)?.snapProfile : undefined
        },
        draftDirectionalOf: (typeOrTool) => nodeRegistry.get(typeOrTool)?.snapDraftDirectional ?? true,
        paintRegion: mode === 'material-paint' && paintRegionDrawing,
      }),
    [scope, mode, tool, paintRegionDrawing],
  )
  // Contexts whose mode is picked in the Build panel (the wall's Rooms variant)
  // get no HUD chip: the header names the variant instead.
  const continuationContext = useMemo(
    () => keyCyclableContinuationContext(getActiveContinuationContext()),
    [scope, mode, tool],
  )
  const selectModeHints = useMemo(() => {
    const single = selectedNodes.length === 1 ? selectedNodes[0] : null
    const mepSelection =
      single?.type === 'duct-segment' || single?.type === 'pipe-segment'
        ? 'run'
        : single?.type === 'duct-fitting' || single?.type === 'pipe-fitting'
          ? 'fitting'
          : null
    const hasOpeningRadiusSelection = hasNativeTrait(single, 'wallCut')
    return resolveSelectModeHelpHints({
      selectedCount: selectedNodes.length,
      hasMovableSelection: selectedNodes.some((node) => canDirectMoveNode(node)),
      picksUpOnClick:
        !!single && !nodeRegistry.forNode(single)?.capabilities?.movable?.directDrag,
      hasRotatableSelection: selectedNodes.some((node) => canDirectRotateNode(node)),
      hasOpeningRadiusSelection,
      commandPressed: modifiers.command,
      shiftPressed: modifiers.shift,
      mepSelection,
    })
  }, [modifiers.command, modifiers.shift, selectedNodes])

  const hasPointAskSaveHandler = useHasPointAskSaveHandler()

  // Helpers are keyboard-driven hints (Esc, R, etc.) — irrelevant on touch.
  if (isMobile) return null

  // The studio workspace (compose panel / gallery) has no scene selection or
  // tools — editor shortcut hints would only mislead there.
  if (workspaceMode === 'studio') return null

  if (pointAskActive) {
    if (pointAskCardOpen && !pointAskComposing) return null
    return (
      <ContextualHelperPanel
        hints={commentToolHints({
          altPressed: modifiers.alt,
          shiftPressed: modifiers.shift,
          composing: pointAskComposing,
          enrichedRegions: pointAsk?.enrichedRegions === true,
          freeClick: pointAsk?.freeClick === true,
          noteComposer: pointAsk?.noteComposer === true && hasPointAskSaveHandler,
        })}
        title={COMMENT_HUD_TITLE}
      />
    )
  }

  // First-person walkthrough has its own HUD; editor shortcut hints (e.g. the
  // Ctrl multi-select hint — Ctrl is crouch there) don't apply while walking.
  if (isFirstPersonMode) return null

  if (
    activeHandleDrag?.label === ROTATE_HANDLE_DRAG_LABEL ||
    activeHandleDrag?.label === GROUP_ROTATE_DRAG_LABEL
  ) {
    return (
      <ContextualHelperPanel
        hints={resolveRotateHandleHelpHints(modifiers.alt)}
        snapContext={snapContext}
        title={ROTATE_HUD_TITLE}
      />
    )
  }

  // Group-move drag / pick-up: the drag resolves to the 'item' snap context
  // (see `snapContextOf`), so surface the snapping chips — mode + grid step,
  // with their Shift / Ctrl cycle shortcuts — plus the mid-move R/T rotate.
  if (activeHandleDrag?.label === GROUP_MOVE_DRAG_LABEL) {
    return (
      <ContextualHelperPanel
        hints={[{ keys: [keyLabel('turn', 'turnBack')], label: i18n._({ id: 'editor.helpers.helperManager.rotateTheSelection45', message: 'Rotate the selection ±45°' }) }]}
        snapContext={snapContext}
        title={MOVE_SELECTION_HUD_TITLE}
      />
    )
  }

  if (mezzanineHandle) {
    return (
      <ContextualHelperPanel
        hints={MEZZANINE_GESTURE_HINTS[mezzanineHandle]}
        snapContext={snapContext}
        title={MEZZANINE_HUD_TITLE}
      />
    )
  }

  // A picked-up room (Move / Duplicate / Rotate from its pill): the same keys
  // as a group pick-up.
  if (activeHandleDrag?.label === ROOM_MOVE_DRAG_LABEL) {
    return (
      <ContextualHelperPanel
        hints={[
          { keys: ['Left click'], label: i18n._({ id: 'editor.helpers.helperManager.place', message: 'Place' }) },
          { keys: [['R', 'T']], label: i18n._({ id: 'editor.helpers.helperManager.rotate45', message: 'Rotate ±45°' }) },
          { keys: ['Alt'], label: i18n._({ id: 'editor.helpers.helperManager.freeMoveSlideDoorsAndWindows', message: 'Free move · slide doors and windows' }) },
          { keys: ['Esc'], label: i18n._({ id: 'editor.helpers.helperManager.cancel', message: 'Cancel' }) },
        ]}
        snapContext={snapContext}
        title={MOVE_ROOM_HUD_TITLE}
      />
    )
  }
  // A paint region gesture holds a handle-drag scope while it draws; its HUD
  // stays the region one (Backspace / close hints for a polygon mid-draft).
  if (mode === 'material-paint' && paintRegionDrawing) {
    return (
      <ContextualHelperPanel
        hints={paintRegionHints(paintRegionMode, paintRegionNotice, paintRegionHovering)}
        snapContext={snapContext}
        title={paintRegionHudTitle(paintRegionMode)}
      />
    )
  }

  // The terrace tool draws like "Add mezzanine": same outline gestures and chip.
  if (terraceShape) {
    return (
      <ContextualHelperPanel
        chipHints={TERRACE_CHIP_HINTS}
        hints={terraceHints(terraceShape)}
        snapContext={snapContext}
        title={TERRACE_HUD_TITLE}
      />
    )
  }

  if (openingShape) {
    return (
      <ContextualHelperPanel
        hints={openingHints(openingShape)}
        snapContext={snapContext}
        title={OPENING_HUD_TITLE}
      />
    )
  }

  // "Add mezzanine" holds a handle-drag scope on its host room for the whole
  // tool, so it must win over the generic resize HUD below.
  if (mezzanineShape) {
    return (
      <ContextualHelperPanel
        hints={mezzanineHints(mezzanineShape)}
        snapContext={snapContext}
        title={MEZZANINE_HUD_TITLE}
      />
    )
  }

  if (mepHandle) {
    return (
      <ContextualHelperPanel
        hints={mepHandleGestureHints(mepHandle, modifiers.alt)}
        snapContext={snapContext}
        title={
          mepHandleKind
            ? nodeKindHudTitle(mepHandleKind, mepHandle === 'move' ? 'move' : 'edit')
            : null
        }
      />
    )
  }

  // A single-node resize arrow is still an active snapping interaction. Roof
  // width/depth handles opt into grid snapping, so keep the mode and grid-step
  // controls visible for the whole drag instead of falling through to idle
  // selection hints.
  if (activeHandleDrag) {
    const nodes = useScene.getState().nodes
    const movedWhole =
      scope.kind === 'handle-drag' && scope.whole ? nodes[scope.nodeId as AnyNodeId] : undefined
    return (
      <ContextualHelperPanel
        hints={[
          {
            keys: ['Drag'],
            label: movedWhole
              ? i18n._({ id: 'editor.helpers.helperManager.move', message: 'Move' })
              : i18n._({ id: 'editor.helpers.helperManager.resize', message: 'Resize' }),
          },
          // An end or a whole node let go of its snaps, and of what it is joined to.
          ...(scope.kind === 'handle-drag' && (scope.directional || movedWhole)
            ? [
                {
                  keys: ['Alt'],
                  label: i18n._({ id: 'editor.helpers.helperManager.freeMove', message: 'Free move' }),
                  active: modifiers.alt,
                },
              ]
            : []),
          { keys: ['Esc'], label: i18n._({ id: 'editor.helpers.helperManager.cancel', message: 'Cancel' }) },
        ]}
        snapContext={snapContext}
        title={movedWhole ? nodeHudTitle(movedWhole, nodes, 'move') : RESIZE_HUD_TITLE}
      />
    )
  }

  // Reshaping a node's geometry (endpoint / curve / polygon corner). Checked
  // before the select branch so the idle "drag selected / add objects" hints
  // never leak over an in-progress reshape — and it gets its own snapping chip.
  if (scope.kind === 'reshaping') {
    // A kind's own reshape brings its hints (`def.affordanceHints[reshape]`).
    const hints = reshapingNode
      ? nodeRegistry.forNode(reshapingNode)?.affordanceHints?.[scope.reshape]
      : undefined
    const title = reshapingNode
      ? nodeHudTitle(reshapingNode, useScene.getState().nodes, scope.reshape === 'split' ? 'split' : 'edit')
      : null
    if (hints) {
      return (
        <RegisteredToolHelper
          hints={hints}
          shiftPressed={modifiers.shift}
          snapContext={snapContext}
          title={title}
        />
      )
    }
    return (
      <ContextualHelperPanel
        hints={reshapingHints(scope)}
        snapContext={snapContext}
        title={title}
      />
    )
  }

  const placementDefinition = movingNode
    ? nodeRegistry.forNode(movingNode)
    : nodeRegistry.get((mode === 'build' ? tool : null) ?? '')
  if (placementDefinition?.placement && (movingNode || placementReady)) {
    const isFreshPlacement = movingNode ? isFreshPlacementMetadata(movingNode.metadata) : false
    const placementTitle = movingNode
      ? nodeHudTitle(movingNode, useScene.getState().nodes, isFreshPlacement ? undefined : 'move')
      : tool
        ? toolHudTitle(tool, wallMode)
        : null
    const placementContinuationContext = movingNode
      ? isFreshPlacement
        ? 'point'
        : null
      : continuationContext
    return (
      <PlacementFamilyHelper
        continuationContext={placementContinuationContext}
        definition={placementDefinition}
        moving={!!movingNode}
        notice={placementNotice?.line ?? null}
        shiftPressed={modifiers.shift}
        snapContext={snapContext}
        title={placementTitle}
      />
    )
  }

  if (
    movingNode &&
    !toolHintsOwnPlacing(scope, tool, tool ? (nodeRegistry.get(tool)?.toolHints?.length ?? 0) : 0)
  ) {
    // A fresh placement (e.g. a positioned preset like a shelf) advertises its
    // once/repeat continuation, exactly like the GLB item tool — but an existing
    // node being *moved* is not a placement, so it gets no continuation chip.
    const isFreshPlacement = isFreshPlacementMetadata(movingNode.metadata)
    const movingTitle = nodeHudTitle(movingNode, useScene.getState().nodes, isFreshPlacement ? undefined : 'move')
    if (movingNode.type === 'building') return <BuildingHelper showRotate title={movingTitle} />
    const movingContinuationContext = isFreshPlacement ? 'point' : null
    // A kind that fits itself where it is carried says which keys it answers to.
    const moveHints = nodeRegistry.forNode(movingNode)?.affordanceHints?.move
    if (moveHints)
      return (
        <RegisteredToolHelper
          continuationContext={movingContinuationContext}
          hints={moveHints}
          notice={placementNotice?.line ?? null}
          shiftPressed={modifiers.shift}
          snapContext={snapContext}
          title={movingTitle}
        />
      )
    const collisionValidatesDrop = floorPlacedCollides(
      nodeRegistry.forNode(movingNode)?.capabilities.floorPlaced,
      movingNode,
    )
    return (
      <ItemHelper
        continuationContext={movingContinuationContext}
        notice={placementNotice?.line}
        showEsc
        showForce={collisionValidatesDrop}
        snapContext={snapContext}
        title={movingTitle}
      />
    )
  }

  // Paint mode advertises (and cycles, via Shift) the application scope — the
  // only contextual control here. The chip hides itself for targets that only
  // paint one surface, so this renders nothing until a scoped target is active.
  if (mode === 'material-paint') {
    return (
      <ContextualHelperPanel
        hints={paintHints(paintRegionMode)}
        showPaintScope
        title={
          paintRegionMode === 'pick'
            ? PICK_MATERIAL_HUD_TITLE
            : paintRegionMode === 'erase'
              ? ERASE_HUD_TITLE
              : PAINT_HUD_TITLE
        }
      />
    )
  }

  // Sculpt mode. The HUD is what makes a sustained brush mode legible: it names
  // the active verb (the same word the panel's segmented control shows, so the
  // two never disagree), and it advertises the two keys whose behaviour is
  // mode-specific — bracket resize, and an Esc that abandons the stroke rather
  // than exiting the mode.
  if (mode === 'terrain-sculpt') {
    return (
      <ContextualHelperPanel
        hints={terrainSculptHints(terrainVerb, terrainSampling)}
        title={terrainHudTitle(terrainVerb)}
      />
    )
  }

  if (scope.kind === 'mesh-editing') {
    return (
      <ContextualHelperPanel
        hints={contextualEditHints}
        snapContext={snapContext}
        title={contextualHelpNode ? nodeHudTitle(contextualHelpNode, useScene.getState().nodes, 'edit') : null}
      />
    )
  }


  // Divide draws a separator path across the selected room — it reads as a
  // wall draft: the wall's snapping chips (Shift / Ctrl) plus the path keys.
  if (scope.kind === 'room-divide') {
    return (
      <ContextualHelperPanel
        hints={ROOM_DIVIDE_HINTS}
        snapContext={snapContext}
        title={DIVIDE_ROOM_HUD_TITLE}
      />
    )
  }

  // Idle select only — an active scope (handle-drag, box-select, …) must not show
  // the idle selection hints.
  if (mode === 'select' && scope.kind === 'idle') {
    return <ContextualHelperPanel hints={selectModeHints} title={SELECT_HUD_TITLE} />
  }

  if (tool === 'measurement' && measurementToolKind === 'smart') {
    return (
      <ContextualHelperPanel
        hints={[
          { keys: ['Hover'], label: i18n._({ id: 'editor.helpers.helperManager.inspectSurfaceDimensions', message: 'Inspect surface dimensions' }) },
          { keys: ['Click'], label: i18n._({ id: 'editor.helpers.helperManager.pinMeasurementLens', message: 'Pin measurement lens' }) },
          { keys: ['Esc'], label: i18n._({ id: 'editor.helpers.helperManager.exitSmartMeasure', message: 'Exit smart measure' }) },
        ]}
        title={SMART_MEASURE_HUD_TITLE}
      />
    )
  }

  // Registry-first: a kind renders the generic `RegisteredToolHelper` when it
  // declares `def.toolHints`, OR whenever its draft resolves to a snap /
  // continuation context — so a snappable tool with NO hand-written hints (e.g.
  // `zone`) still advertises the snapping chip it already honors (Shift = cycle).
  // `RegisteredToolHelper` self-hides when there's genuinely nothing to show.
  if (tool) {
    const def = nodeRegistry.get(tool)
    const hints = def?.toolHints ?? []
    if (hints.length > 0 || snapContext || continuationContext) {
      return (
        <RegisteredToolHelper
          continuationContext={continuationContext}
          hints={hints}
          notice={placementNotice?.line ?? null}
          shiftPressed={modifiers.shift}
          snapContext={snapContext}
          title={toolHudTitle(tool, wallMode)}
        />
      )
    }
  }

  return null
}
