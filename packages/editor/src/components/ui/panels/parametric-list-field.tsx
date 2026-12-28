'use client'

import {
  type AnyNode,
  emitter,
  type ParamField,
  type ParamGroup,
  type ParamListItem,
  type ParamValues,
  usePascalI18n,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { ChevronDown, ChevronUp, Edit, Plus, Trash2 } from 'lucide-react'
import { useEffect } from 'react'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import { inspectorActionDescriptor, inspectorText } from '../../../i18n/node-messages'
import { cn } from '../../../lib/utils'
import { wholeOf } from '../../../lib/whole-node'
import { useHandleGroup } from '../../../store/use-handle-group'
import useInteractionScope, { useEditingHole } from '../../../store/use-interaction-scope'
import { ActionButton, ActionGroup } from '../controls/action-button'


/** The key of a hole's row: how the row knows the hole being edited in the scene is its own. */
export function holeItemKey(nodeId: string, holeIndex: number): string {
  return `${nodeId}/holes/${holeIndex}`
}

/** Whether an item is being edited in the scene: a hole, or a group of handles its row opened. */
function useItemEdited(key: string): boolean {
  const hole = useEditingHole()
  const group = useHandleGroup(({ active }) =>
    active ? `${active.nodeId}/${active.group}` : null,
  )
  return group === key || (!!hole && holeItemKey(hole.nodeId, hole.holeIndex) === key)
}

/** Ends an edit a row of the node started: the row's Done, and the inspector going away. */
export function endItemEdit(nodeId: string) {
  useInteractionScope.getState().endIf(
    (scope) => scope.kind === 'reshaping' && scope.reshape === 'hole' && scope.nodeId === nodeId,
  )
  if (useHandleGroup.getState().active?.nodeId === nodeId) useHandleGroup.setState({ active: null })
}

/**
 * Closes the handle group a row of the node opened: on Escape, before the node is let go, and when
 * the row is gone (another form of the node has nothing of the kind to edit).
 */
export function useOpenHandleGroup(
  nodeId: string | undefined,
  groups: readonly ParamGroup<ParamValues>[] | undefined,
) {
  const open = useHandleGroup(({ active }) =>
    active && active.nodeId === nodeId ? `${active.nodeId}/${active.group}` : null,
  )
  const listed =
    !open ||
    !groups ||
    groups.some(({ fields }) =>
      fields.some((field) => field.kind === 'list' && field.items.some(({ key }) => key === open)),
    )
  useEffect(() => {
    if (!open) return
    const close = () => useHandleGroup.setState({ active: null })
    if (!listed) {
      close()
      return
    }
    const cancel = (event?: { history?: boolean }) => {
      // Between two drags nothing is in hand: undo takes the last one back, the handles stay open.
      if (event?.history) return
      markToolCancelConsumed()
      close()
    }
    emitter.on('tool:cancel', cancel)
    return () => emitter.off('tool:cancel', cancel)
  }, [open, listed])
}

/** A `list` field: one row per thing the node holds, each with its own select and remove. */
export function ParametricListField({
  field,
}: {
  field: Extract<ParamField<AnyNode>, { kind: 'list' }>
}) {
  const i18n = usePascalI18n()
  const { items, onReorder, add } = field
  if (items.length === 0 && field.empty === undefined && !add?.length) return null
  return (
    <div className="flex flex-col gap-1" data-list-field={field.key}>
      {items.length === 0 && field.empty !== undefined && (
        <div className="px-2 py-3 text-center text-muted-foreground text-xs">
          {inspectorText(field.empty, i18n)}
        </div>
      )}
      {items.map((item, index) => (
        <ListRow
          item={item}
          key={item.key}
          onDown={
            onReorder && index < items.length - 1 ? () => onReorder(item.key, index + 1) : undefined
          }
          onUp={onReorder && index > 0 ? () => onReorder(item.key, index - 1) : undefined}
          ordered={!!onReorder && items.length > 1}
        />
      ))}
      {!!add?.length && (
        <ActionGroup className={add.length > 2 ? 'grid grid-cols-2' : undefined}>
          {add.map((entry, index) => (
            <ActionButton
              className={entry.unavailable === undefined ? undefined : 'cursor-not-allowed opacity-40'}
              disabled={entry.unavailable !== undefined}
              icon={<Plus className="h-3.5 w-3.5" />}
              key={index}
              label={inspectorText(entry.label, i18n, inspectorActionDescriptor)}
              onClick={entry.onClick}
              title={entry.unavailable === undefined ? undefined : inspectorText(entry.unavailable, i18n)}
            />
          ))}
        </ActionGroup>
      )}
    </div>
  )
}

const iconButton =
  'flex h-7 w-7 items-center justify-center rounded-full transition-colors disabled:opacity-30'
const quietButton =
  'bg-black/4 text-muted-foreground hover:bg-black/8 hover:text-foreground dark:bg-[#2C2C2E] dark:hover:bg-[#3e3e3e]'

function ListRow({
  item,
  onDown,
  onUp,
  ordered,
}: {
  item: ParamListItem
  onDown?: () => void
  onUp?: () => void
  ordered: boolean
}) {
  const i18n = usePascalI18n()
  const editing = useItemEdited(item.key)
  const label = inspectorText(item.label, i18n)
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2 rounded-lg border p-2 transition-colors',
        editing ? 'border-primary/50 bg-primary/10' : 'border-transparent hover:bg-accent/30',
      )}
      data-list-item={item.key}
    >
      <div className="min-w-0 flex-1">
        <p className={cn('font-medium text-xs', editing ? 'text-primary' : 'text-foreground')}>
          {editing
            ? i18n._({
                id: 'editor.panels.listField.editing',
                message: '{item} (Editing)',
                values: { item: label },
              })
            : label}
        </p>
        {item.detail !== undefined && (
          <p className="text-[10px] text-muted-foreground">{inspectorText(item.detail, i18n)}</p>
        )}
      </div>
      <div className="flex items-center gap-1">
        {ordered && (
          <>
            <button
              aria-label={i18n._({
                id: 'editor.panels.listField.moveUp',
                message: 'Move {item} up',
                values: { item: label },
              })}
              className={cn(iconButton, quietButton)}
              data-list-up
              disabled={!onUp}
              onClick={onUp}
              type="button"
            >
              <ChevronUp className="h-3.5 w-3.5" />
            </button>
            <button
              aria-label={i18n._({
                id: 'editor.panels.listField.moveDown',
                message: 'Move {item} down',
                values: { item: label },
              })}
              className={cn(iconButton, quietButton)}
              data-list-down
              disabled={!onDown}
              onClick={onDown}
              type="button"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </button>
          </>
        )}
        {editing ? (
          <ActionButton
            className="flex-none"
            label={i18n._({ id: 'editor.panels.listField.done', message: 'Done' })}
            onClick={() => {
              const nodeId = item.key.split('/')[0]!
              endItemEdit(nodeId)
              const whole = wholeOf(nodeId)
              if (whole) useViewer.getState().setSelection({ selectedIds: [whole] })
            }}
          />
        ) : (
          item.onSelect && (
            <button
              aria-label={i18n._({
                id: 'editor.panels.listField.select',
                message: 'Select {item}',
                values: { item: label },
              })}
              className={cn(iconButton, quietButton)}
              data-list-select
              onClick={item.onSelect}
              type="button"
            >
              <Edit className="h-3.5 w-3.5" />
            </button>
          )
        )}
        {item.onRemove && (
          <button
            aria-label={i18n._({
              id: 'editor.panels.listField.remove',
              message: 'Remove {item}',
              values: { item: label },
            })}
            className={cn(
              iconButton,
              'bg-red-500/10 text-red-600 hover:bg-red-500/20 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300',
            )}
            data-list-remove
            onClick={item.onRemove}
            type="button"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}
