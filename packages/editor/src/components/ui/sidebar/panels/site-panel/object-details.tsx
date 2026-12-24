'use client'

import {
  type AnyNode,
  type Distribution,
  type SceneEntry,
  sceneRoles,
  usePascalI18n,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import { ArrowUpRight, Pencil, X } from 'lucide-react'
import { useState } from 'react'
import { RunEditor } from '../../../../editor/run-editor'
import { classLabel } from './object-filter'

type Draft = Pick<SceneEntry, 'material' | 'specification' | 'system' | 'comment' | 'name'>
type DraftKey = keyof Draft
export type EditDraft = { original: SceneEntry; values: Partial<Record<DraftKey, string>> }
const inputClass = 'w-full rounded-lg border border-border bg-background px-2 py-1 text-foreground'
const button = 'rounded-full px-2.5 py-1 hover:bg-foreground/10'

function PropertiesForm({
  entry,
  node,
  drafts,
  cancel,
}: {
  entry: SceneEntry
  node: AnyNode
  drafts: Map<string, EditDraft>
  cancel: () => void
}) {
  const i18n = usePascalI18n()
  const [draft] = useState<EditDraft>(() => drafts.get(entry.id) ?? { original: entry, values: {} })
  const { original } = draft
  const [conflict, setConflict] = useState(false)
  const fields: [DraftKey, string][] = [
    ['name', i18n._({ id: 'editor.objects.name', message: 'Name' })],
  ]
  if (entry.discipline || entry.run)
    fields.push(['system', i18n._({ id: 'editor.objects.system', message: 'System' })])
  // Native runs own their material enum in the geometry controls.
  if (!(sceneRoles.pipeRun.node(node) || sceneRoles.ductRun.node(node)))
    fields.push(['material', i18n._({ id: 'editor.objects.material', message: 'Material' })])
  fields.push(
    ['specification', i18n._({ id: 'editor.objects.specification', message: 'Specification' })],
    ['comment', i18n._({ id: 'editor.objects.comment', message: 'Comment' })],
  )
  return (
    <form
      className="space-y-2"
      onChange={(e) => {
        const values = new FormData(e.currentTarget)
        const pending: EditDraft = { original, values: {} }
        for (const [key] of fields) pending.values[key] = String(values.get(key) ?? '')
        drafts.set(entry.id, pending)
      }}
      onSubmit={(event) => {
        event.preventDefault()
        const values = new FormData(event.currentTarget)
        const distribution: Distribution = { ...node.distribution }
        let changed = false
        let name: string | undefined
        for (const [key] of fields) {
          const next = String(values.get(key) ?? '').trim()
          if (next === (original[key] ?? '')) continue
          if (original[key] !== entry[key]) {
            setConflict(true)
            return
          }
          if (key === 'name') name = next
          else {
            if (next) distribution[key] = next
            else delete distribution[key]
            changed = true
          }
        }
        if (changed || name !== undefined)
          useScene.getState().updateNode(entry.id, {
            ...(changed ? { distribution } : {}),
            ...(name !== undefined ? { name: name || undefined } : {}),
          })
        cancel()
      }}
    >
      {fields.map(([key, label]) => (
        <label key={key} className="block text-muted-foreground">
          {label}
          {key === 'comment' ? (
            <textarea
              rows={3}
              className={inputClass}
              name={key}
              maxLength={1500}
              defaultValue={draft.values[key] ?? original[key] ?? ''}
            />
          ) : (
            <input
              className={inputClass}
              name={key}
              maxLength={key === 'name' ? undefined : 128}
              required={key === 'system' && !!original.system && !node.distribution?.system?.trim()}
              defaultValue={draft.values[key] ?? original[key] ?? ''}
            />
          )}
        </label>
      ))}
      {conflict && (
        <p role="alert">
          {i18n._({
            id: 'editor.objects.conflict',
            message: 'This field changed elsewhere. Cancel and reopen to see the latest value.',
          })}
        </p>
      )}
      <div className="flex items-center justify-end gap-1">
        <button type="button" className={button} onClick={cancel}>
          {i18n._({ id: 'editor.objects.cancel', message: 'Cancel' })}
        </button>
        <button type="submit" className="rounded-full bg-foreground px-3 py-1 text-background">
          {i18n._({ id: 'editor.objects.save', message: 'Save changes' })}
        </button>
      </div>
    </form>
  )
}

type Props = {
  full?: boolean
  drafts: Map<string, EditDraft>
  outside: boolean
  show: () => void
  entry: SceneEntry
  byId: Map<string, SceneEntry>
  hosted: SceneEntry[]
  select: (e: SceneEntry) => void
  close: () => void
  formatLength: (v: number) => string
}

export function ObjectDetails({
  full = false,
  drafts,
  outside,
  show,
  entry,
  byId,
  hosted,
  select,
  close,
  formatLength,
}: Props) {
  const i18n = usePascalI18n()
  const node = useSceneNodeSelector((nodes) => nodes[entry.id])
  const [editing, setEditing] = useState(() => drafts.has(entry.id))
  if (!node) return null
  const host = entry.hostId ? byId.get(entry.hostId) : undefined
  const level = entry.levelId ? byId.get(entry.levelId) : undefined
  const rows = [
    [
      i18n._({ id: 'editor.objects.length', message: 'Length' }),
      entry.lengthM != null
        ? formatLength(entry.lengthM)
        : entry.run
          ? i18n._({ id: 'editor.objects.unknownLength', message: 'Length unknown' })
          : null,
    ],
    [i18n._({ id: 'editor.objects.method', message: 'Method' }), entry.lengthBasis],
    [
      i18n._({ id: 'editor.objects.location', message: 'Location' }),
      [level?.name, entry.room].filter(Boolean).join(' · '),
    ],
    [
      i18n._({ id: 'editor.objects.system', message: 'System' }),
      entry.system ||
        (entry.discipline
          ? i18n._({ id: 'editor.objects.unassigned', message: 'Unassigned' })
          : null),
    ],
    [i18n._({ id: 'editor.objects.systemGroup', message: 'Group' }), entry.systemGroup],
    [i18n._({ id: 'editor.objects.groupBasis', message: 'Grouped by' }), entry.groupBasis],
    [i18n._({ id: 'editor.objects.material', message: 'Material' }), entry.material],
    [i18n._({ id: 'editor.objects.specification', message: 'Specification' }), entry.specification],
    [i18n._({ id: 'editor.objects.basis', message: 'Evidence' }), entry.basis],
    [i18n._({ id: 'editor.objects.id', message: 'Node ID' }), entry.id],
    ['IFC GUID', entry.guid],
    ['Catalog ID', entry.catalogId],
    ['Manufacturer', entry.manufacturer],
    ['Confidence', entry.confidence],
    [
      'Field verified',
      entry.fieldVerified === undefined ? null : entry.fieldVerified ? 'Yes' : 'No',
    ],
  ] as const
  return (
    <section
      aria-label={entry.name}
      data-object-details=""
      className={
        full
          ? 'subtle-scrollbar min-h-0 flex-1 overflow-auto border-border border-t px-3 py-2 text-xs'
          : 'subtle-scrollbar max-h-[35%] shrink-0 overflow-auto border-border border-t px-3 py-2 text-xs'
      }
    >
      <div className="mb-1.5 flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <p className="break-words font-medium">{entry.name}</p>
          <p className="text-muted-foreground">
            {[classLabel(entry), entry.discipline].filter(Boolean).join(' · ')}
          </p>
        </div>
        {!editing && (
          <button
            type="button"
            className={`${button} flex items-center gap-1`}
            onClick={() => setEditing(true)}
          >
            <Pencil size={12} />
            {i18n._({ id: 'editor.objects.edit', message: 'Edit & comment' })}
          </button>
        )}
        <button
          type="button"
          className={button}
          aria-label={i18n._({ id: 'editor.objects.close', message: 'Close details' })}
          onClick={close}
        >
          <X size={14} />
        </button>
      </div>
      {outside && (
        <button
          className="my-1 text-left text-muted-foreground underline"
          type="button"
          onClick={show}
        >
          {i18n._({ id: 'editor.objects.outside', message: 'Outside filters · Show in list' })}
        </button>
      )}
      {editing ? (
        <PropertiesForm
          node={node}
          entry={entry}
          drafts={drafts}
          cancel={() => {
            drafts.delete(entry.id)
            setEditing(false)
          }}
        />
      ) : (
        <>
          {entry.issue && <p className="mb-1 text-amber-700 dark:text-amber-400">{entry.issue}</p>}
          {entry.comment && (
            <p className="mb-1 whitespace-pre-wrap break-words rounded-md bg-foreground/5 p-2">
              {entry.comment}
            </p>
          )}
          {host && (
            <button
              type="button"
              className="mb-1 flex w-full items-center gap-1 text-left hover:underline"
              onClick={() => select(host)}
            >
              <ArrowUpRight size={13} />
              <span className="truncate">
                {i18n._({ id: 'editor.objects.host', message: 'Host' })} · {host.name}
              </span>
            </button>
          )}
          {hosted.length > 0 && (
            <select
              className={`${inputClass} mb-2`}
              aria-label={i18n._({ id: 'editor.objects.mountedHere', message: 'Mounted here' })}
              value=""
              onChange={(e) => {
                const child = byId.get(e.currentTarget.value)
                if (child) select(child)
              }}
            >
              <option value="">
                {i18n._({ id: 'editor.objects.mountedHere', message: 'Mounted here' })} ·{' '}
                {hosted.length}
              </option>
              {hosted.map((child) => (
                <option value={child.id} key={child.id}>
                  {child.name} · {child.id}
                </option>
              ))}
            </select>
          )}
          <dl className="space-y-1">
            {rows.map(([k, v]) =>
              v ? (
                <div key={k} className="grid grid-cols-[32%_1fr] gap-1">
                  <dt className="text-muted-foreground">{k}</dt>
                  <dd className="min-w-0 break-words">{v}</dd>
                </div>
              ) : null,
            )}
          </dl>
          {entry.run && <RunEditor node={node} key={node.id} />}
        </>
      )}
    </section>
  )
}
