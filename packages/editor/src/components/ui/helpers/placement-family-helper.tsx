import { keyLabel,
  type AnyNode,
  type AnyNodeDefinition,
  placementChoiceIndex,
  type ToolHint,
  usePascalI18n,
} from '@pascal-app/core'
import { useSyncExternalStore } from 'react'
import { toolHintDescriptor } from '../../../i18n/node-messages'
import type { ContinuationContext } from '../../../lib/continuation'
import type { HudTitle } from '../../../lib/hud-title'
import {
  DRAWING_OUTLINE_EXTENSION_KEY,
  drawingOutlineTab,
  drawingOutlineSource,
  drawsByPoints,
  subscribeToDrawingOutline,
} from '../../../lib/drawing-outline'
import { turnsByEnds } from '../../../lib/drawing-translation'
import { ownMoveHandle } from '../../../lib/gizmo-handles'
import { isFreeRotatable, ownsRotationKey } from '../../../lib/node-rotation'
import { type SnapContext, snapContextOf } from '../../../lib/snapping-mode'
import { useMovingNode } from '../../../store/use-interaction-scope'
import usePlacementPreview from '../../../store/use-placement-preview'
import { RegisteredToolHelper } from './registered-tool-helper'

/** The same shortcut chips serve every definition using a placement family. */
export function PlacementFamilyHelper({
  definition,
  moving,
  snapContext,
  continuationContext,
  title = null,
  notice = null,
  shiftPressed = false,
}: {
  definition: AnyNodeDefinition
  moving: boolean
  snapContext?: SnapContext | null
  continuationContext?: ContinuationContext | null
  title?: HudTitle | null
  notice?: string | null
  shiftPressed?: boolean
}) {
  const i18n = usePascalI18n()
  const family = definition.placement!
  const drawing = !moving && (family.family === 'draw-area' || family.family === 'draw-along-path')
  const outlined = drawing && !!definition.extensions?.[DRAWING_OUTLINE_EXTENSION_KEY]
  const tab = outlined ? drawingOutlineTab(definition.kind) : 'ray'
  const readSource = () => (outlined ? drawingOutlineSource(definition.kind) : 'polygon')
  const source = useSyncExternalStore(subscribeToDrawingOutline, readSource, readSource)
  const held = useMovingNode()
  // Held by its ends, it turns about its middle and takes what is joined there along.
  const byEnds = moving && !!held && turnsByEnds(held)
  const current = (): AnyNode =>
    (usePlacementPreview.getState().node ??
      definition.schema.parse({ ...definition.defaults(), type: definition.kind })) as AnyNode
  const visible = (value: () => boolean) => ({ subscribe: usePlacementPreview.subscribe, value })
  const resolvedSnapContext =
    snapContext !== undefined
      ? snapContext
      : snapContextOf({
          scope: moving ? { kind: 'moving', nodeType: definition.kind } : { kind: 'idle' },
          mode: moving ? 'select' : 'build',
          tool: moving ? null : definition.kind,
          profileOf: () => definition.snapProfile,
          draftDirectionalOf: () => definition.snapDraftDirectional ?? true,
        })
  const resolvedContinuationContext =
    continuationContext !== undefined ? continuationContext : moving ? null : 'point'
  const hints: ToolHint[] = [
    {
      key: 'Alt',
      label:
        byEnds && ownMoveHandle(held)
          ? i18n._({
              id: 'editor.helpers.placementFamily.detach',
              message: 'Detach and place freely',
            })
          : i18n._({ id: 'editor.toolHint.freePlace.1s1uusw', message: 'Free place' }),
    },
    ...(drawing && family.family === 'draw-along-path' && family.options.vertical
      ? [{ key: keyLabel('vertical'), label: i18n._({ id: 'editor.toolHint.goVertical.1ws7osz', message: 'Go vertical' }) }]
      : []),
    // The kind's own hint for what R turns, and the like.
    ...(outlined ? (definition.toolHints ?? []) : []),
    ...(drawing
      ? [
          ...(source === 'polygon'
            ? [
                {
                  key: 'Enter',
                  label: i18n._({ id: 'editor.helpers.helperManager.finish', message: 'Finish' }),
                },
              ]
            : []),
          ...(source === 'polygon' || source === 'curve' || source === 'rectangle'
            ? [
                {
                  key: 'Backspace',
                  label: i18n._({
                    id: 'editor.helpers.helperManager.removeLastPoint',
                    message: 'Remove last point',
                  }),
                },
              ]
            : []),
          ...(drawsByPoints(source)
            ? [
                {
                  key: 'Tab',
                  label: tab === 'angle'
                    ? i18n._({
                        id: 'editor.helpers.placementFamily.typeAngle',
                        message: 'Type an angle',
                      })
                    : i18n._({
                        id: 'editor.helpers.placementFamily.nextRay',
                        message: 'Next 15° ray',
                      }),
                },
              ]
            : []),
          {
            key: 'Esc',
            // On a curve Esc takes back a point, and leaves once there is none.
            label:
              source === 'curve'
                ? i18n._({
                    id: 'editor.helpers.helperManager.removeLastPoint',
                    message: 'Remove last point',
                  })
                : i18n._({
                    id: 'editor.helpers.placementFamily.cancelDraft',
                    message: 'Clear draft / exit',
                  }),
          },
        ]
      : [
          {
            key: keyLabel('turn'),
            label: i18n._({ id: 'editor.toolHint.flipSide.172xku9', message: 'Flip side' }),
            visible: visible(
              () => ownsRotationKey(current()) && definition.keyboardActions?.r?.verb === 'flip',
            ),
          },
          {
            key: keyLabel('turn', 'turnBack'),
            label: i18n._({
              id: 'editor.helpers.placementFamily.openClose',
              message: 'Open / close',
            }),
            visible: visible(
              () =>
                moving &&
                ownsRotationKey(current()) &&
                definition.keyboardActions?.r?.verb === 'open',
            ),
          },
          {
            key: keyLabel('turn', 'turnBack'),
            label: i18n._({ id: 'editor.helpers.itemHelper.rotate', message: 'Rotate' }),
            visible: visible(() => byEnds || isFreeRotatable(current())),
          },
          {
            key: 'Esc',
            label: i18n._({ id: 'editor.helpers.itemHelper.cancel', message: 'Cancel' }),
          },
        ]),
    ...(definition.toolChoices ?? []).map((choice) => ({
      key: choice.key,
      label:
        choice.key === 'O'
          ? i18n._({ id: 'editor.toolHint.type.1m2zofh', message: 'Type' })
          : i18n._({ id: 'editor.toolHint.style.nf3vcm', message: 'Style' }),
      visible: {
        subscribe: usePlacementPreview.subscribe,
        value: () =>
          Object.entries(choice.when ?? {}).every(
            ([field, value]) =>
              ((usePlacementPreview.getState().node ?? definition.defaults()) as Record<
                string,
                unknown
              >)[field] === value,
          ),
      },
      chip: {
        subscribe: usePlacementPreview.subscribe,
        value: () =>
          String(placementChoiceIndex(choice, usePlacementPreview.getState().node ?? definition.defaults())),
        labels: Object.fromEntries(
          (choice.labels ?? []).map((label, index) => [
            String(index),
            i18n._(toolHintDescriptor(label)),
          ]),
        ),
        cycle: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: choice.key.toLowerCase() })),
      },
    })),
  ]
  return (
    <RegisteredToolHelper
      continuationContext={resolvedContinuationContext}
      hints={hints}
      notice={notice}
      shiftPressed={shiftPressed}
      snapContext={resolvedSnapContext}
      title={title}
    />
  )
}
