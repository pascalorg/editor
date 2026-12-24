'use client'

import {
  getLinearUnitLabel,
  metersToLinearUnit,
  type SceneEntry,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  AlertTriangle,
  Armchair,
  ArrowLeft,
  ArrowRight,
  Box,
  BrickWall,
  Cable,
  EyeOff,
  Flame,
  House,
  MessageSquare,
  Paperclip,
  PlugZap,
  Search,
  SlidersHorizontal,
  Waves,
  Wind,
  X,
} from 'lucide-react'
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '../../../../../lib/utils'
import { frameInspection, inspectPart } from '../../../../editor/bim-layers'
import {
  clearObjectIsolation,
  inspectSearchResult,
  leaveSearchResult,
  focusSystem,
  useBimFocus,
  useBuildingSystems,
  useObjectIsolation,
} from '../../../../editor/bim-systems'
import { levelSwitchFor } from './collection-tree-node'
import { ObjectDetails } from './object-details'
import { useObjectDrafts } from './object-drafts'
import {
  type Category,
  categories,
  classLabel,
  matchingObjects,
  noFilters,
  type ObjectFilter,
  objectIndex,
  resultPage,
} from './object-filter'
import { canFocus } from './system-navigation'

function reveal(element: HTMLButtonElement | null) {
  element?.scrollIntoView({ block: 'nearest' })
}

const pageSize = 32
const button = 'rounded-md p-1.5 hover:bg-foreground/10 disabled:opacity-40'
const categoryIcons = {
  all: Box,
  mep: Cable,
  furniture: Armchair,
  walls: BrickWall,
  roof: House,
  mounted: Paperclip,
  review: AlertTriangle,
}
const trades = {
  Electrical: [PlugZap, 'text-amber-600 dark:text-amber-400'],
  HVAC: [Wind, 'text-teal-600 dark:text-teal-400'],
  Plumbing: [Waves, 'text-blue-600 dark:text-blue-400'],
  Pipework: [Waves, 'text-blue-600 dark:text-blue-400'],
  'Fire protection': [Flame, 'text-red-600 dark:text-red-400'],
  Other: [Cable, 'text-violet-600 dark:text-violet-400'],
} as const

function EntryIcon({ entry }: { entry: SceneEntry }) {
  if (entry.discipline) {
    const [Icon, color] = trades[entry.discipline]
    return <Icon size={16} aria-label={entry.discipline} className={cn('shrink-0', color)} />
  }
  const Icon =
    entry.kind === 'wall'
      ? BrickWall
      : entry.kind === 'furniture'
        ? Armchair
        : entry.hostId
          ? Paperclip
          : Box
  return <Icon size={16} className="shrink-0 text-muted-foreground" />
}

type Options = { label: string; value: string }[]
function Facet({
  label,
  value,
  options,
  change,
}: {
  label: string
  value: string
  options: Options
  change: (v: string) => void
}) {
  return (
    <select
      className="min-w-0 rounded-md border border-border bg-background p-1.5"
      value={value}
      onChange={(e) => change(e.currentTarget.value)}
      aria-label={label}
    >
      <option value="">{label}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}
const asOptions = (items: string[]) => items.map((value) => ({ value, label: value }))

export default function ObjectBrowser({ inspection = false }: { inspection?: boolean } = {}) {
  const isolated = useObjectIsolation((s) => s.ids)
  const searchHit = useObjectIsolation((s) => s.searchHit)
  const searchBox = useRef<HTMLInputElement>(null)
  useEffect(() => {
    searchBox.current?.focus()
    return clearObjectIsolation
  }, [])
  const i18n = usePascalI18n()
  // The selector subscribes once to the immutable document snapshot. Selection,
  // paging and text entry all leave the graph index intact.
  const { entries, byKey } = useBuildingSystems()
  const roof = useMemo(() => {
    const group = byKey.get('roof')
    return group ? new Set(group.ids) : undefined
  }, [byKey])
  const drafts = useObjectDrafts()
  const { byId, counts, classes, levels, systems, systemGroups, disciplines, hosted } = useMemo(
    () => objectIndex(entries, roof),
    [entries, roof],
  )
  const unit = useViewer((s) => s.unit)
  const selection = useViewer((s) => s.selection)
  const { selectedIds, zoneId } = selection
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  // Levels and buildings have a selection path but no entry in selectedIds.
  const [picked, setPicked] = useState<{ path: typeof selection; id: string }>()
  const [closed, setClosed] = useState<typeof selection>()
  const selected = selectedIds[0] ?? zoneId ?? (picked?.path === selection ? picked.id : undefined)
  const active =
    selectedIds.length < 2 && selected && selection !== closed ? byId.get(selected) : undefined
  const [filter, setFilter] = useState(noFilters)
  const [more, setMore] = useState(false)
  const [page, setPage] = useState<{ number: number; path?: typeof selection }>({ number: 0 })
  const delayed = useDeferredValue(filter)
  const pending = delayed !== filter
  const scroll = useRef<HTMLDivElement>(null)
  const { list, visible, runs } = useMemo(
    () => matchingObjects(entries, delayed, roof),
    [entries, delayed, roof],
  )
  const last = Math.max(0, Math.ceil(list.length / pageSize) - 1)
  const activeIndex = active ? list.indexOf(active) : -1
  const current = resultPage(
    pageSize,
    page.number,
    page.path === selection ? -1 : activeIndex,
    list.length,
  )
  // Capture an outside selection's page before details close or selection clears.
  if (page.path !== selection && !pending) setPage({ number: current, path: selection })
  const matches = useMemo(
    () => (inspection ? list.filter(canFocus).map((e) => e.id) : []),
    [inspection, list],
  )
  useEffect(() => {
    if (searchHit) {
      if (selectedIds.length !== 1 || selectedIds[0] !== searchHit || !byId.has(searchHit))
        leaveSearchResult()
      return
    }
    if (!isolated || pending || !inspection || useObjectIsolation.getState().ids !== isolated)
      return
    if (matches.length === isolated.length && matches.every((id, i) => isolated[i] === id)) return
    useObjectIsolation.setState({ ids: matches })
    if (matches.length) frameInspection(matches)
  }, [isolated, matches, pending, inspection, searchHit, selectedIds, byId])
  const offset = current * pageSize
  const changePage = (p: number) => {
    setPage({ number: p, path: selection })
    scroll.current?.scrollTo(0, 0)
  }
  const change = (patch: Partial<ObjectFilter>) => {
    leaveSearchResult()
    setFilter((f) => ({ ...f, ...patch }))
    setPage({ number: 0 })
    scroll.current?.scrollTo(0, 0)
  }
  const select = (e: SceneEntry) => {
    const n = useScene.document.get(e.id)
    if (!n) return
    setClosed(undefined)
    if (isolated && !isolated.includes(n.id)) clearObjectIsolation()
    const single =
      inspection &&
      !pending &&
      (!isolated || searchHit) &&
      matches.length === 1 &&
      matches[0] === n.id &&
      filter.query.trim()
    if (single && useBimFocus.getState().key) focusSystem(null)
    inspectPart(n, { frame: inspection })
    if (single) inspectSearchResult(n.id)
    setPicked({ path: useViewer.getState().selection, id: e.id })
  }
  const selectVisible = () => {
    const members = list.filter((e) => e.visible).map((e) => e.id)
    if (members.length < 1 || members.length > 100) return
    setClosed(undefined)
    if (useBimFocus.getState().key) focusSystem(null)
    setPicked(undefined)
    useViewer
      .getState()
      .setSelection({ ...levelSwitchFor(members, useScene.getState().nodes), selectedIds: members })
  }
  const formatLength = (v: number) =>
    `${metersToLinearUnit(v, unit).toFixed(2)} ${getLinearUnitLabel(unit)}`
  const labels: Record<Category, string> = {
    all: i18n._({ id: 'editor.objects.all', message: 'All' }),
    mep: 'MEP',
    furniture: i18n._({ id: 'editor.objects.furniture', message: 'Furniture' }),
    roof: i18n._({ id: 'editor.objects.roof', message: 'Roof' }),
    walls: i18n._({ id: 'editor.objects.walls', message: 'Walls' }),
    mounted: i18n._({ id: 'editor.objects.mounted', message: 'Mounted' }),
    review: i18n._({ id: 'editor.objects.review', message: 'Review' }),
  }
  const status = [
    { value: 'visible', label: i18n._({ id: 'editor.objects.visible', message: 'Visible' }) },
    { value: 'hidden', label: i18n._({ id: 'editor.objects.hidden', message: 'Hidden' }) },
    {
      value: 'comment',
      label: i18n._({ id: 'editor.objects.hasComment', message: 'Has comment' }),
    },
    { value: 'issue', label: i18n._({ id: 'editor.objects.issue', message: 'Flagged' }) },
    {
      value: 'unknown',
      label: i18n._({ id: 'editor.objects.unknownLength', message: 'Length unknown' }),
    },
    {
      value: 'unassigned',
      label: i18n._({ id: 'editor.objects.unassigned', message: 'Unassigned' }),
    },
  ]
  const filters = [
    filter.kind,
    filter.discipline,
    filter.level,
    filter.system,
    filter.systemGroup,
    filter.status,
  ].filter(Boolean).length
  const search = i18n._({
    id: 'editor.objects.search',
    message: 'Search objects, systems or materials',
  })
  const reset = i18n._({ id: 'editor.objects.reset', message: 'Reset' })
  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs" data-scene-objects="">
      <div
        className={cn(
          'subtle-scrollbar shrink-0 space-y-2 overflow-y-auto border-border/60 border-b px-3 py-2',
          active ? 'max-h-[33%]' : 'max-h-[50%]',
        )}
      >
        <div className="flex items-center gap-1">
          <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1.5 focus-within:ring-1 focus-within:ring-foreground/50">
            <Search size={14} className="shrink-0 text-muted-foreground" />
            <input
              type="search"
              ref={searchBox}
              aria-label={search}
              className="min-w-0 flex-1 bg-transparent outline-none"
              placeholder={search}
              value={filter.query}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || !filter.query) return
                event.preventDefault()
                event.stopPropagation()
                change({ query: '' })
              }}
              onChange={(e) => change({ query: e.target.value })}
            />
          </label>
          <button
            type="button"
            aria-expanded={more}
            onClick={() => setMore(!more)}
            className={cn(button, 'inline-flex items-center gap-1 aria-expanded:bg-foreground/10')}
            aria-label={i18n._({ id: 'editor.objects.filters', message: 'Object filters' })}
          >
            <SlidersHorizontal size={15} />
            {filters > 0 && filters}
          </button>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,6.9rem),1fr))] gap-1">
          {categories.map((key) => {
            const Icon = categoryIcons[key]
            return (
              <button
                type="button"
                key={key}
                aria-pressed={filter.category === key}
                aria-label={labels[key]}
                className="flex min-w-0 items-center gap-1 rounded-md px-2 py-1.5 text-muted-foreground text-xs hover:bg-raised/60 hover:text-foreground aria-pressed:bg-raised aria-pressed:text-foreground"
                onClick={() =>
                  change({ category: key, discipline: '', kind: '', system: '', systemGroup: '' })
                }
              >
                <Icon size={13} className="shrink-0" />
                <span className="truncate">{labels[key]}</span>
                {!(filter.query || filters) && (
                  <span className="ml-auto tabular-nums opacity-75">{counts[key]}</span>
                )}
              </button>
            )
          })}
        </div>
        {(filter.category === 'mep' || more) && (
          <div className="flex flex-wrap gap-1">
            {disciplines.map((d) => {
              const [Icon, color] = trades[d as keyof typeof trades]
              return (
                <button
                  type="button"
                  key={d}
                  aria-pressed={filter.discipline === d}
                  className="flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-foreground/5 aria-pressed:border-foreground"
                  onClick={() => change({ discipline: filter.discipline === d ? '' : d })}
                >
                  <Icon size={13} className={color} />
                  {d}
                </button>
              )
            })}
          </div>
        )}
        {more && (
          <div className="grid grid-cols-2 gap-1">
            <Facet
              label={i18n._({ id: 'editor.objects.classes', message: 'All classes' })}
              value={filter.kind}
              options={asOptions(classes)}
              change={(kind) => change({ kind })}
            />
            <Facet
              label={i18n._({ id: 'editor.objects.systems', message: 'All systems' })}
              value={filter.system}
              options={asOptions(systems)}
              change={(system) => change({ system })}
            />
            {systemGroups.length > 0 && (
              <Facet
                label={i18n._({ id: 'editor.objects.systemGroups', message: 'All groups' })}
                value={filter.systemGroup}
                options={asOptions(systemGroups)}
                change={(systemGroup) => change({ systemGroup })}
              />
            )}
            <Facet
              label={i18n._({ id: 'editor.objects.levels', message: 'All levels' })}
              value={filter.level}
              options={levels.map((value) => ({ value, label: byId.get(value)?.name ?? value }))}
              change={(level) => change({ level })}
            />
            <Facet
              label={i18n._({ id: 'editor.objects.status', message: 'All statuses' })}
              value={filter.status}
              options={status}
              change={(status) => change({ status })}
            />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
          <span className="font-medium" aria-live="polite">
            {list.length} {i18n._({ id: 'editor.objects.matches', message: 'matches' })}
          </span>
          <span className="text-muted-foreground">
            · {visible} {i18n._({ id: 'editor.objects.isVisible', message: 'scene-visible' })}
          </span>
          {inspection && (isolated || (matches.length > 0 && list.length < entries.length)) && (
            <button
              type="button"
              aria-pressed={!!isolated}
              disabled={pending && !isolated}
              className="rounded-md bg-foreground/5 px-2 py-1 hover:bg-foreground/10 aria-pressed:bg-raised aria-pressed:text-foreground"
              onClick={() => {
                if (isolated) return clearObjectIsolation()
                focusSystem(null)
                useObjectIsolation.setState({ ids: matches })
                frameInspection(matches)
              }}
            >
              {isolated ? i18n._({ id: 'editor.inspection.restoreView', message: 'Restore view' }) : i18n._({ id: 'editor.inspection.isolate', message: 'Isolate' })}
            </button>
          )}
          {visible > 0 && (
            <button
              type="button"
              className="rounded-md bg-foreground/5 px-2 py-1 hover:bg-foreground/10"
              disabled={visible > 100 || pending}
              title={
                visible > 100
                  ? i18n._({
                      id: 'editor.objects.selectionLimit',
                      message: 'Filter to 100 visible objects or fewer to select them together.',
                    })
                  : undefined
              }
              onClick={selectVisible}
            >
              {i18n._({ id: 'editor.objects.selectVisible', message: 'Select visible' })} ·{' '}
              {visible > 100
                ? i18n._({ id: 'editor.objects.maxSelection', message: '100 max' })
                : visible}
            </button>
          )}
          {(filter.query || filters > 0 || filter.category !== 'all') && (
            <button
              type="button"
              className="ml-auto flex items-center gap-1 rounded-md px-2 hover:underline"
              onClick={() => change(noFilters)}
            >
              <X size={12} />
              {reset}
            </button>
          )}
        </div>
        {runs.size > 0 && (
          <details>
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
              {i18n._({ id: 'editor.objects.totals', message: 'Run lengths in results' })}
            </summary>
            {[...runs].map(([run, t]) => (
              <div
                key={run}
                className="flex flex-wrap justify-between gap-1 text-[11px] tabular-nums"
              >
                <span className="capitalize">
                  {run} · {t.known + t.unknown}
                </span>
                {t.known > 0 && <span>{formatLength(t.length)}</span>}
                {t.unknown > 0 && (
                  <span className="text-amber-700 dark:text-amber-400">
                    {t.unknown} {i18n._({ id: 'editor.objects.unknown', message: 'unknown' })}
                  </span>
                )}
              </div>
            ))}
          </details>
        )}
      </div>
      <div
        ref={scroll}
        aria-busy={pending}
        className="subtle-scrollbar min-h-12 flex-1 overflow-y-auto"
      >
        {!list.length && (
          <p className="p-2 text-muted-foreground">
            {i18n._({ id: 'editor.objects.noMatches', message: 'No matching objects' })}
          </p>
        )}
        {list.slice(offset, offset + pageSize).map((e) => {
          const description = [classLabel(e), e.systemGroup ?? e.system, e.room]
            .filter(Boolean)
            .join(' · ')
          return (
            <button
              key={e.id}
              type="button"
              ref={active === e ? reveal : undefined}
              data-object-id={e.id}
              disabled={pending}
              aria-pressed={selectedSet.has(e.id) || e.id === active?.id}
              title={`${e.name} · ${description} · ${e.id}`}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-muted-foreground hover:bg-raised/60 hover:text-foreground aria-pressed:bg-raised aria-pressed:text-foreground"
              onClick={() => select(e)}
            >
              <EntryIcon entry={e} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{e.name}</span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {description}
                </span>
              </span>
              {e.issue && (
                <AlertTriangle size={13} className="text-amber-600" aria-label={e.issue} />
              )}
              {!e.visible && (
                <EyeOff
                  size={13}
                  aria-label={i18n._({ id: 'editor.objects.hidden', message: 'Hidden' })}
                />
              )}
              {e.comment && (
                <MessageSquare
                  size={13}
                  aria-label={i18n._({ id: 'editor.objects.hasComment', message: 'Has comment' })}
                />
              )}
              {e.run && (
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {e.lengthM != null ? formatLength(e.lengthM) : '—'}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {last > 0 && (
        <div className="flex items-center justify-between gap-2 border-border/50 border-t px-3 text-muted-foreground tabular-nums">
          <button
            type="button"
            className={button}
            disabled={!current}
            aria-label={i18n._({ id: 'editor.objects.prev', message: 'Previous objects' })}
            onClick={() => changePage(current - 1)}
          >
            <ArrowLeft size={14} />
          </button>
          <label className="flex items-center gap-1">
            {i18n._({ id: 'editor.objects.page', message: 'Page' })}
            <input
              type="number"
              key={current}
              min={1}
              max={last + 1}
              defaultValue={current + 1}
              className="w-14 rounded border border-border bg-background px-1 text-center text-foreground"
              onBlur={(event) => {
                const n = event.currentTarget.valueAsNumber
                if (Number.isInteger(n) && n > 0 && n <= last + 1) changePage(n - 1)
                else event.currentTarget.value = String(current + 1)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
            />{' '}
            / {last + 1}
          </label>
          <button
            type="button"
            className={button}
            disabled={current === last}
            aria-label={i18n._({ id: 'editor.objects.next', message: 'Next objects' })}
            onClick={() => changePage(current + 1)}
          >
            <ArrowRight size={14} />
          </button>
        </div>
      )}
      {active && (
        <ObjectDetails
          key={active.id}
          entry={active}
          byId={byId}
          hosted={hosted.get(active.id) ?? []}
          select={select}
          drafts={drafts}
          outside={activeIndex < 0}
          show={() => change(noFilters)}
          close={() => {
            leaveSearchResult()
            setClosed(selection)
          }}
          formatLength={formatLength}
        />
      )}
    </div>
  )
}
