'use client'

import {
  type AnyNodeId,
  getLevelDisplayName,
  sceneRegistry,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { frameViewerNode } from '@pascal-app/viewer/ui'
import { ArrowDown, ArrowUp, Search, Table2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { formatScheduleLength } from '../../../lib/floorplan/schedules'
import { openingSill } from '../../../lib/opening-review/edits'
import {
  buildLevelRows,
  filterLevelRows,
  type LevelRow,
  similarIds,
  wallWindowIds,
} from '../../../lib/opening-review/query'
import { hasHandle, hasSill, isHost, isLevel, isSpace } from '../../../lib/opening-review/roles'
import { selectZoneOrRoom } from '../../../lib/room-zone-routing'
import useEditor from '../../../store/use-editor'
import { SegmentedControl } from '../controls/segmented-control'
import { DATA_VIEW, selectObjects, useDataSearchRequest, useOpeningScope } from './actions'
import { OpeningReviewForm } from './review'

type Field = 'width' | 'height' | 'sill'
type SortKey = Field | 'head' | 'mark' | 'type' | 'host'
type Filter = 'all' | 'window' | 'door' | 'selection'
type Draft = {
  ids: string[]
  field: Field
  selection: string[]
  levelId: string | null
  zoneId: string | null
  roomId: string | undefined
}
const pill =
  'rounded-full border border-border px-2.5 py-1 font-medium hover:bg-raised disabled:opacity-50'
const empty = new Set<string>()
const collator = new Intl.Collator(undefined, { numeric: true })

function focusRow(id: string) {
  frameViewerNode(id, {
    nodes: useScene.getState().nodes,
    objectFor: (key) => sceneRegistry.nodes.get(key as AnyNodeId),
  })
}

export default function OpeningData() {
  const i18n = usePascalI18n()
  const { nodes, levelId, active, eligible, current } = useOpeningScope()
  const unit = useViewer((s) => s.unit)
  const rows = useMemo(
    () => buildLevelRows(nodes, levelId, eligible, unit),
    [nodes, levelId, eligible, unit],
  )
  const duplicateMarks = useMemo(() => {
    const seen = new Set<string>(),
      duplicates = new Set<string>()
    for (const row of rows) {
      const mark = row.mark.toLowerCase()
      if (mark && seen.has(mark)) duplicates.add(mark)
      seen.add(mark)
    }
    return duplicates
  }, [rows])
  const readOnly = useScene((s) => s.readOnly)
  const { selectedIds, zoneId } = useViewer((s) => s.selection)
  const roomId = useEditor((s) => s.room?.zoneId)
  const selected = useMemo(
    () => new Set<string>(selectedIds.length ? selectedIds : [roomId ?? zoneId ?? '']),
    [selectedIds, roomId, zoneId],
  )
  const level = levelId ? nodes[levelId] : null
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean }>({
    key: 'mark',
    ascending: true,
  })
  const [draft, setDraft] = useState<Draft | null>(null)
  const panel = useRef<HTMLElement>(null)
  const table = useRef<HTMLTableElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const focusReturn = useRef<string | null>(null)
  const focusRequested = useDataSearchRequest((s) => s.focus)
  useEffect(() => {
    if (!focusRequested) return
    const frame = requestAnimationFrame(() => {
      if (input.current) {
        input.current.focus()
        input.current.select()
      }
      useDataSearchRequest.setState({ focus: false })
    })
    return () => cancelAnimationFrame(frame)
  }, [focusRequested])
  const labels = {
    mark: i18n._({ id: 'editor.openings.mark', message: 'Mark' }),
    type: i18n._({ id: 'editor.openings.type', message: 'Type' }),
    width: i18n._({ id: 'editor.openings.width', message: 'Width' }),
    height: i18n._({ id: 'editor.openings.height', message: 'Height' }),
    sill: i18n._({ id: 'editor.openings.sill', message: 'Sill' }),
    head: i18n._({ id: 'editor.openings.head', message: 'Head' }),
    host: i18n._({ id: 'editor.openings.host', message: 'Host' }),
  }
  const columns = Object.keys(labels) as SortKey[]
  const hint = i18n._({ id: 'editor.openings.search', message: 'Find a mark, room or dimension' })
  const display = useMemo(
    () =>
      rows.map((row) => {
        const { node, host, schedule } = row
        const sill = hasSill(node) && host ? openingSill(node, nodes) : Number.NaN
        return {
          ...row,
          type: schedule?.type ?? node.type,
          hostLabel: host?.name || host?.id || '',
          width: schedule?.width,
          height: schedule?.height,
          sill,
          head: sill + (schedule?.height ?? 0),
        }
      }),
    [nodes, rows],
  )
  const selectionFilter = filter === 'selection' ? selected : null
  const visible = useMemo(() => {
    const matches = search.trim() ? new Set(filterLevelRows(rows, search).map((r) => r.id)) : null
    return display
      .filter((row) => {
        if (matches ? !matches.has(row.id) : !row.schedule && filter !== 'selection') return false
        return (
          filter === 'all' ||
          (selectionFilter ? selectionFilter.has(row.id) : row.node.type === filter)
        )
      })
      .sort((left, right) => {
        const value = (r: typeof left) => (sort.key === 'host' ? r.hostLabel : r[sort.key])
        const a = value(left),
          b = value(right)
        const missingA = a === undefined || a === '' || Number.isNaN(a)
        const missingB = b === undefined || b === '' || Number.isNaN(b)
        if (missingA !== missingB) return missingA ? 1 : -1
        const comparison =
          typeof a === 'number' && typeof b === 'number'
            ? a - b
            : collator.compare(String(a ?? ''), String(b ?? ''))
        return (comparison || left.id.localeCompare(right.id)) * (sort.ascending ? 1 : -1)
      })
  }, [rows, search, filter, selectionFilter, display, sort])

  const picked = rows.filter((row) => selected.has(row.id))
  const source = picked.length === 1 ? picked[0] : null
  const similar = source ? similarIds(rows, source.id) : []
  const siblings = useMemo(
    () => (source ? wallWindowIds(nodes, eligible, source.id) : null),
    [nodes, eligible, source],
  )
  const chosen =
    picked.length === selectedIds.length && picked.every((r) => r.schedule) && picked.length > 0
  const allVisible = visible.every((r) => !isSpace(r.node))
  const visibleIds = new Set(visible.map((row) => row.id))
  const hidden = picked.some((row) => !visibleIds.has(row.id))
  useEffect(() => {
    if (draft) return
    const target = focusReturn.current
    if (target) {
      focusReturn.current = null
      const button = Array.from(panel.current?.querySelectorAll('button') ?? []).find(
        (b) => b.dataset.cell === target,
      )
      ;(button ?? input.current)?.focus()
    }
  }, [draft])
  useEffect(() => {
    if (selected.size && !draft && !table.current?.contains(document.activeElement)) {
      const row = Array.from(table.current?.rows ?? []).find(
        (tr) => tr.dataset.id && selected.has(tr.dataset.id),
      )
      row?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
  }, [selected, draft])

  const isCurrent = () =>
    current() &&
    useViewer.getState().selection.selectedIds === selectedIds &&
    useViewer.getState().selection.zoneId === zoneId &&
    useEditor.getState().room?.zoneId === roomId
  function choose(row: LevelRow, add = false) {
    if (!isCurrent()) return
    if (isSpace(row.node)) selectZoneOrRoom(row.id)
    else if (add) {
      const next = selected.has(row.id)
        ? selectedIds.filter((id) => id !== row.id)
        : [...selectedIds, row.id]
      if (next.length) selectObjects(next as AnyNodeId[])
      else {
        useEditor.getState().clearRoom()
        useViewer.getState().setSelection({ selectedIds: [], zoneId: null })
      }
    } else selectObjects([row.id])
    if (!add) focusRow(row.id)
  }
  function select(ids: AnyNodeId[]) {
    if (isCurrent()) selectObjects(ids)
  }
  function edit(ids: string[], field: Field, key: string) {
    if (readOnly || !isCurrent()) return
    focusReturn.current = key
    setDraft({ ids, field, selection: selectedIds, levelId, zoneId, roomId })
  }
  const draftActive =
    draft &&
    active &&
    levelId === draft.levelId &&
    zoneId === draft.zoneId &&
    roomId === draft.roomId &&
    selectedIds.length === draft.selection.length &&
    draft.selection.every((id) => selected.has(id))
  const length = (value?: number) => (value === undefined ? '—' : formatScheduleLength(value, unit))
  return (
    <section
      ref={panel}
      aria-label={i18n._({ id: 'editor.openings.data', message: 'Data' })}
      className="flex h-full min-w-0 flex-col bg-sidebar text-foreground text-xs"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-border/60 border-b px-3">
        <Table2 size={15} />
        <strong className="truncate font-medium">
          {isLevel(level) ? getLevelDisplayName(level) : '—'}
        </strong>
        <span className="ml-auto whitespace-nowrap text-muted-foreground">
          {/* i18n-ignore: dimension unit symbols */}
          {draft ? null : unit === 'metric' ? 'mm' : 'ft / in'}
        </span>
        <button
          type="button"
          className="rounded-full p-1.5 hover:bg-raised"
          aria-label={i18n._({
            id: 'editor.views.viewBar.closeUnavailableView',
            message: 'Close this view',
          })}
          onClick={() => useEditor.getState().closeView(DATA_VIEW)}
        >
          <X size={14} />
        </button>
      </div>
      {draft ? (
        <OpeningReviewForm
          ids={draft.ids}
          field={draft.field}
          eligibleIds={draftActive ? eligible : empty}
          current={() => !!draftActive && isCurrent()}
          onClose={() => setDraft(null)}
          onFocusRow={focusRow}
        />
      ) : !active ? (
        <p className="m-auto max-w-xs p-5 text-center text-muted-foreground">
          {i18n._({
            id: 'editor.openings.scope',
            message: 'Choose a level and switch to Select to work with Data.',
          })}
        </p>
      ) : (
        <>
          <div className="flex flex-col gap-2 p-3">
            <label className="flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 focus-within:ring-1 focus-within:ring-ring">
              <Search size={14} className="text-muted-foreground" />
              <input
                type="search"
                aria-label={hint}
                ref={input}
                placeholder={hint}
                className="h-8 min-w-0 flex-1 bg-transparent outline-none"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape') {
                    event.stopPropagation()
                    event.preventDefault()
                    setSearch('')
                  }
                  if (event.key === 'Enter' && visible.length === 1 && visible[0])
                    choose(visible[0])
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    table.current
                      ?.querySelector<HTMLButtonElement>('tbody button[data-mark]')
                      ?.focus()
                  }
                }}
              />
            </label>
            <SegmentedControl
              value={filter}
              onChange={setFilter}
              options={[
                { value: 'all', label: i18n._({ id: 'editor.openings.all', message: 'All' }) },
                {
                  value: 'window',
                  label: i18n._({ id: 'editor.openings.windows', message: 'Windows' }),
                },
                { value: 'door', label: i18n._({ id: 'editor.openings.doors', message: 'Doors' }) },
                {
                  value: 'selection',
                  label: i18n._({ id: 'editor.openings.selection', message: 'Selection' }),
                },
              ]}
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-auto text-muted-foreground tabular-nums" role="status">
                {i18n._({
                  id: 'editor.openings.results',
                  message: '{count, plural, one {# result} other {# results}}',
                  values: { count: visible.length },
                })}
              </span>
              {hidden && (
                <button
                  type="button"
                  className={pill}
                  onClick={() => {
                    setSearch('')
                    setFilter('selection')
                  }}
                >
                  {i18n._({ id: 'editor.openings.show', message: 'Show selection' })}
                </button>
              )}
              {similar.length > 1 && (
                <button className={pill} type="button" onClick={() => select(similar)}>
                  {i18n._({
                    id: 'editor.openings.similar',
                    message: 'Select similar ({count})',
                    values: { count: similar.length },
                  })}
                </button>
              )}
              {!!siblings?.length && (
                <button className={pill} type="button" onClick={() => select(siblings)}>
                  {i18n._({
                    id: 'editor.openings.wallWindows',
                    message: 'Select windows on this wall ({count})',
                    values: { count: siblings.length },
                  })}
                </button>
              )}
              {visible.length > 1 && allVisible && (
                <button
                  className={pill}
                  type="button"
                  onClick={() => select(visible.map((r) => r.id))}
                >
                  {i18n._({
                    id: 'editor.openings.selectAll',
                    message: 'Select all ({count})',
                    values: { count: visible.length },
                  })}
                </button>
              )}
            </div>
          </div>
          <div className="min-h-0 flex-1 scroll-pt-10 scroll-pl-36 overflow-auto border-border/60 border-t">
            <table
              ref={table}
              className="w-full border-separate border-spacing-0 whitespace-nowrap text-left text-xs tabular-nums"
            >
              <thead className="sticky top-0 z-10 bg-sidebar text-muted-foreground">
                <tr>
                  {columns.map((key) => (
                    <th
                      key={key}
                      aria-sort={
                        sort.key === key ? (sort.ascending ? 'ascending' : 'descending') : 'none'
                      }
                      className={
                        key === 'mark'
                          ? 'sticky left-0 z-10 border-border/60 border-b bg-sidebar font-medium'
                          : 'border-border/60 border-b font-medium'
                      }
                    >
                      <button
                        className="flex items-center gap-1 px-2.5 py-2 hover:text-foreground"
                        type="button"
                        onClick={() =>
                          setSort({ key, ascending: sort.key !== key || !sort.ascending })
                        }
                      >
                        {labels[key]}
                        {sort.key === key &&
                          (sort.ascending ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                      </button>
                    </th>
                  ))}
                  <th className="border-border/60 border-b px-2.5 font-medium">
                    {i18n._({ id: 'editor.openings.rough', message: 'Rough opening' })}
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => {
                  const { id, node, schedule, mark, hostLabel } = row
                  const duplicate = duplicateMarks.has(mark.toLowerCase())
                  const name = duplicate ? mark + ' · ' + id : mark || node.name || id
                  const kind = hasSill(node)
                    ? i18n._({ id: 'editor.openings.window', message: 'Window' })
                    : hasHandle(node)
                      ? i18n._({ id: 'editor.openings.door', message: 'Door' })
                      : isHost(node)
                        ? i18n._({ id: 'editor.openings.wall', message: 'Wall' })
                        : node.spaceRole === 'room'
                          ? i18n._({ id: 'editor.openings.room', message: 'Room' })
                          : i18n._({ id: 'editor.nodeDisplay.zone', message: 'Zone' })
                  return (
                    <tr
                      key={id}
                      data-id={id}
                      aria-selected={selected.has(id)}
                      className="group hover:bg-raised aria-selected:bg-sky-500/12 aria-selected:text-sky-700 dark:aria-selected:text-sky-300"
                    >
                      <td className="sticky left-0 bg-sidebar group-hover:bg-raised group-aria-selected:bg-sky-100 dark:group-aria-selected:bg-sky-950">
                        <button
                          type="button"
                          aria-label={name}
                          data-mark={id}
                          title={name + ' · ' + id}
                          aria-pressed={selected.has(id)}
                          className="block w-full max-w-36 truncate px-2.5 py-2.5 text-left font-medium hover:underline group-aria-selected:bg-sky-500/12"
                          onClick={(e) => choose(row, e.metaKey || e.ctrlKey || e.shiftKey)}
                          onKeyDown={(e) => {
                            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                            e.preventDefault()
                            const tr = e.currentTarget.closest('tr')
                            const next =
                              e.key === 'ArrowDown'
                                ? tr?.nextElementSibling
                                : tr?.previousElementSibling
                            if (next) next.querySelector<HTMLButtonElement>('button')?.focus()
                            else if (e.key === 'ArrowUp') input.current?.focus()
                          }}
                        >
                          {duplicate ? (
                            <>
                              {mark}
                              <small className="block truncate text-muted-foreground">
                                {hostLabel} · {id.slice(-6)}
                              </small>
                            </>
                          ) : (
                            name
                          )}
                        </button>
                      </td>
                      <td className="px-2.5" title={id}>
                        <button
                          type="button"
                          onClick={(e) => choose(row, e.metaKey || e.ctrlKey || e.shiftKey)}
                        >
                          {kind}
                          {schedule && <> · {schedule.type}</>}
                        </button>
                      </td>
                      {(['width', 'height', 'sill'] as const).map((field) => {
                        const value = row[field]
                        return (
                          <td key={field} className="text-right">
                            {!schedule ||
                            value === undefined ||
                            !Number.isFinite(value) ||
                            readOnly ? (
                              <span className="px-2.5">{length(value)}</span>
                            ) : (
                              <button
                                type="button"
                                data-cell={id + field}
                                className="w-full rounded-md px-2.5 py-2 text-right hover:bg-background hover:underline"
                                aria-label={name + ' · ' + labels[field] + ' ' + length(value)}
                                onClick={() => edit([id], field, id + field)}
                              >
                                {length(value)}
                              </button>
                            )}
                          </td>
                        )
                      })}
                      <td className="px-2.5 text-right text-muted-foreground">
                        {length(row.head)}
                      </td>
                      <td
                        className="max-w-36 truncate px-2.5 text-muted-foreground"
                        title={row.host?.id}
                      >
                        {hostLabel || '—'}
                      </td>
                      <td className="px-2.5 text-muted-foreground">
                        {schedule
                          ? (schedule.roughOpening ??
                            i18n._({ id: 'editor.openings.verify', message: 'Verify' }))
                          : '—'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {!visible.length && (
              <p className="p-6 text-center text-muted-foreground">
                {i18n._({
                  id: 'editor.openings.empty',
                  message: 'No matching objects on this level.',
                })}
              </p>
            )}
          </div>
          {chosen && (
            <div className="flex flex-wrap items-center gap-1.5 border-border/60 border-t p-3">
              <span className="mr-auto">
                {i18n._({
                  id: 'editor.openings.targets',
                  message: '{count} selected',
                  values: { count: picked.length },
                })}
              </span>
              {!readOnly &&
                (['width', 'height', 'sill'] as const).map((field) =>
                  field === 'sill' && picked.some((r) => !hasSill(r.node)) ? null : (
                    <button
                      key={field}
                      data-cell={field}
                      className={pill}
                      type="button"
                      onClick={() => edit(selectedIds, field, field)}
                    >
                      {labels[field]}
                    </button>
                  ),
                )}
            </div>
          )}
        </>
      )}
    </section>
  )
}
