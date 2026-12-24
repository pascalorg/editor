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
  Armchair,
  ArrowLeft,
  Box,
  Boxes,
  BrickWall,
  Cable,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  FileStack,
  Flame,
  House,
  Layers,
  MessageSquare,
  PlugZap,
  RotateCcw,
  Search,
  TreeDeciduous,
  TriangleAlert,
  Waves,
  Wind,
} from 'lucide-react'
import { type ReactNode, useDeferredValue, useMemo, useState } from 'react'
import { frameBuilding, frameInspection, inspectPart } from '../../../../editor/bim-layers'
import {
  focusSystem,
  type SystemGroup,
  useBimFocus,
  useBuildingSystems,
} from '../../../../editor/bim-systems'
import { ObjectDetails } from './object-details'
import { useObjectDrafts } from './object-drafts'
import { classLabel } from './object-filter'
import {
  canFocus,
  groupPath,
  searchGroups,
  searchMembers,
  summarizeGroup,
  type SystemPage,
  systemPage,
  visitGroup,
} from './system-navigation'
import { TreeNodeWrapper } from './tree-node'

const icons = {
  mep: [Cable, 'text-indigo-600 dark:text-indigo-300'],
  roof: [House, 'text-orange-700 dark:text-orange-300'],
  architecture: [BrickWall, 'text-slate-600 dark:text-slate-300'],
  structure: [Boxes, 'text-amber-800 dark:text-amber-200'],
  furniture: [Armchair, 'text-violet-700 dark:text-violet-300'],
  site: [TreeDeciduous, 'text-green-700 dark:text-green-300'],
  references: [FileStack, 'text-zinc-600 dark:text-zinc-300'],
  Electrical: [PlugZap, 'text-amber-700 dark:text-amber-300'],
  HVAC: [Wind, 'text-teal-700 dark:text-teal-300'],
  Plumbing: [Waves, 'text-sky-700 dark:text-sky-300'],
  Pipework: [Waves, 'text-blue-700 dark:text-blue-300'],
  'Fire protection': [Flame, 'text-red-700 dark:text-red-300'],
  other: [Layers, 'text-muted-foreground'],
} as const
const smallButton =
  'inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-muted-foreground hover:bg-raised hover:text-foreground disabled:opacity-40'
const pageSize = 16

function revealReturned(element: HTMLButtonElement | null) {
  element?.scrollIntoView({ block: 'nearest' })
}

function GroupIcon({ group }: { group: SystemGroup }) {
  const key = group.discipline ?? group.category
  const [Icon, color] = Object.hasOwn(icons, key) ? icons[key as keyof typeof icons] : icons.other
  return <Icon className={color} size={14} />
}

type Summary = ReturnType<typeof summarizeGroup>
function Quantities({ summary, length }: { summary: Summary; length: (m: number) => string }) {
  const i18n = usePascalI18n()
  const missing = i18n._({ id: 'editor.systems.unmeasured', message: 'unmeasured' })
  const labels = {
    cable: i18n._({ id: 'editor.systems.cable', message: 'Cable' }),
    pipe: i18n._({ id: 'editor.systems.pipe', message: 'Pipe' }),
    duct: i18n._({ id: 'editor.systems.duct', message: 'Duct' }),
    carrier: i18n._({ id: 'editor.systems.carrier', message: 'Carrier' }),
  }
  return (
    <span className="flex flex-wrap gap-x-2 text-[11px] text-muted-foreground tabular-nums">
      {[...summary.runs].map(([key, total]) => (
        <span key={key}>
          {labels[key]} {total.known > 0 && length(total.metres)}
          {total.missing > 0 && (
            <span className="text-amber-700 dark:text-amber-300">
              {total.known ? ' + ' : ''}
              {total.missing} {missing}
            </span>
          )}
        </span>
      ))}
    </span>
  )
}

export default function SystemExplorer() {
  const i18n = usePascalI18n()
  const { groups, byKey, byId, membership, hints } = useBuildingSystems()
  const focus = useBimFocus((s) => s.key)
  const unit = useViewer((s) => s.unit)
  const selection = useViewer((s) => s.selection)
  const drafts = useObjectDrafts()
  const [navigation, setNavigation] = useState(() => systemPage())
  const [returned, setReturned] = useState<string>()
  const [picked, setPicked] = useState<{
    id: string
    selection: typeof selection
    origin: SystemPage
    returnId: string
  }>()
  const pickedId =
    picked?.selection === selection
      ? picked.id
      : selection.selectedIds.length === 1
        ? selection.selectedIds[0]
        : undefined
  const active = pickedId ? byId.get(pickedId) : undefined
  const focused = focus ? byKey.get(focus) : undefined
  const browsed = !navigation.focused && navigation.key ? byKey.get(navigation.key) : undefined
  const scope = focused ?? browsed
  const focusedKey = focused?.key
  const current = useMemo(
    () =>
      navigation.key === scope?.key && navigation.focused === !!focusedKey
        ? navigation
        : systemPage(scope?.key, !!focusedKey),
    [navigation, scope?.key, focusedKey],
  )
  const group = (active && membership.get(active.id)) || scope
  const path = groupPath(group, byKey)
  const parent = group?.parentKey ? byKey.get(group.parentKey) : undefined
  const query = current.query
  const delayed = useDeferredValue(current)
  const term = (delayed.key === current.key ? delayed.query : query).trim()
  const hosted = useMemo(
    () => (active ? [...byId.values()].filter((e) => e.hostId === active.id) : []),
    [active, byId],
  )
  const children = scope?.children ?? groups
  const groupRows = useMemo(
    () => (term ? searchGroups(byKey, scope, term) : children),
    [term, byKey, scope, children],
  )
  const leaves = useMemo(() => {
    if (!term && children.length) return []
    return searchMembers(scope?.ids ?? [...byId.keys()], byId, term)
  }, [scope, children, term, byId])
  // A group search result and a matching component share one bounded page.
  const size = groupRows.length + leaves.length
  const last = Math.max(0, Math.ceil(size / pageSize) - 1)
  const page = Math.min(current.page, last)
  const changePage = (next: number) => {
    setReturned(undefined)
    setNavigation({ ...current, page: next })
  }
  const offset = page * pageSize
  const length = (m: number) =>
    `${metersToLinearUnit(m, unit).toFixed(2)} ${getLinearUnitLabel(unit)}`
  const summary = useMemo(() => group && summarizeGroup(group, byId), [group, byId])
  const navigate = (next: SystemPage, reveal?: string) => {
    const target = next.key ? byKey.get(next.key) : undefined
    const isolate =
      next.focused &&
      target?.ids.some((id) => {
        const row = byId.get(id)
        return row && canFocus(row)
      })
    setReturned(reveal)
    setPicked(undefined)
    setNavigation({ ...next, focused: !!isolate })
    if (target && isolate) {
      focusSystem(target)
      frameInspection(target.ids)
    } else if (focus || active) {
      focusSystem(null)
      frameBuilding(useViewer.getState().levelMode === 'exploded')
    }
  }
  const open = (target: SystemGroup, isolate: boolean) =>
    navigate(visitGroup(current, target.key, isolate))
  const select = (entry: SceneEntry) => {
    const node = useScene.document.get(entry.id)
    if (!node) return
    if (focused && !focused.ids.includes(entry.id)) focusSystem(null)
    if (canFocus(entry)) inspectPart(node)
    else useViewer.getState().setSelection({ selectedIds: [] })
    const source = picked?.selection === selection ? picked : undefined
    setPicked({
      id: entry.id,
      selection: useViewer.getState().selection,
      origin: source?.origin ?? current,
      returnId: source?.returnId ?? active?.id ?? entry.id,
    })
  }
  const back = i18n._({ id: 'editor.systems.back', message: 'Back' })
  const search = i18n._({ id: 'editor.systems.search', message: 'Find a system or object' })
  const previous = () => {
    if (active) {
      if (picked?.selection === selection) {
        navigate(picked.origin, picked.returnId)
        return
      }
      // A canvas pick may be on another page. Reveal it without changing
      // whether this branch was merely expanded or explicitly isolated.
      const index = leaves.indexOf(active)
      const page = index < 0 ? current.page : Math.floor((groupRows.length + index) / pageSize)
      navigate({ ...current, page }, active.id)
      return
    }
    navigate(current.previous ?? systemPage(parent?.key, !!parent && !!focus), group?.key)
  }

  const depth = 2 + path.length
  const groupRow = (g: SystemGroup, indent: number, lastChild: boolean, content?: ReactNode) => {
    const expanded = !!content
    const toggle = () => {
      if (!expanded) return open(g, false)
      if (g.parentKey) {
        const ancestor = byKey.get(g.parentKey)
        if (ancestor) return open(ancestor, false)
      }
      navigate(systemPage())
    }
    return (
      <TreeNodeWrapper
        key={g.key}
        depth={indent}
        isLast={lastChild && !expanded}
        expanded={expanded}
        isSelected={focus === g.key}
        hasChildren
        keepIconColor={!!g.discipline}
        icon={<GroupIcon group={g} />}
        label={
          <button
            type="button"
            data-system-key={g.key}
            ref={g.key === returned && !expanded ? revealReturned : undefined}
            title={g.name}
            aria-label={g.name}
            aria-pressed={focus === g.key}
            className="flex w-full min-w-0 items-center gap-1.5 text-left"
          >
            <span className="truncate">{g.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {g.ids.length}
            </span>
          </button>
        }
        onToggle={toggle}
        onClick={() => open(g, true)}
      >
        {content}
      </TreeNodeWrapper>
    )
  }
  const matches = leaves.slice(
    Math.max(0, offset - groupRows.length),
    Math.max(0, offset + pageSize - groupRows.length),
  )
  const visibleGroups = groupRows.slice(offset, offset + pageSize)
  let branch: ReactNode = active ? (
    <ObjectDetails
      full
      key={active.id}
      entry={active}
      byId={byId}
      drafts={drafts}
      hosted={hosted}
      select={select}
      close={previous}
      outside={false}
      show={previous}
      formatLength={length}
    />
  ) : (
    <>
      {summary && summary.runs.size > 0 && (
        <div className="py-1 pr-2" style={{ paddingLeft: depth * 12 + 16 }}>
          <Quantities summary={summary} length={length} />
        </div>
      )}
      {term && (
        <p className="px-3 py-1 text-muted-foreground" aria-live="polite">
          {size} {i18n._({ id: 'editor.objects.matches', message: 'matches' })}
        </p>
      )}
      {visibleGroups.map((g, i) =>
        groupRow(g, depth, i === visibleGroups.length - 1 && !matches.length),
      )}
      {matches.map((e, i) => {
        const owner = membership.get(e.id)
        const description = [term && owner?.name, hints.get(e.id), classLabel(e), e.room, e.id]
          .filter(Boolean)
          .join(' · ')
        return (
          <TreeNodeWrapper
            key={e.id}
            depth={depth}
            isLast={i === matches.length - 1}
            expanded={false}
            hasChildren={false}
            isVisible={e.visible}
            icon={owner ? <GroupIcon group={owner} /> : <Box size={14} />}
            label={
              <button
                type="button"
                data-system-object={e.id}
                ref={e.id === returned ? revealReturned : undefined}
                className="flex w-full min-w-0 items-center gap-1.5 text-left"
                title={e.name + ' · ' + description}
              >
                <span className="min-w-0 truncate">{e.name}</span>
                {e.issue && (
                  <TriangleAlert
                    size={12}
                    className="shrink-0 text-amber-600"
                    aria-label={e.issue}
                  />
                )}
                {e.comment && (
                  <MessageSquare size={12} className="shrink-0" aria-label={e.comment} />
                )}
                {!canFocus(e) && <EyeOff size={12} className="shrink-0" />}
                {e.run && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
                    {e.lengthM != null ? length(e.lengthM) : '—'}
                  </span>
                )}
              </button>
            }
            onClick={() => select(e)}
            onToggle={() => select(e)}
          />
        )
      })}
      {last > 0 && (
        <div
          className="flex h-7 items-center gap-1.5 text-muted-foreground"
          style={{ paddingLeft: depth * 12 + 12 }}
        >
          <button
            type="button"
            className={smallButton}
            disabled={!page}
            aria-label={i18n._({ id: 'editor.objects.prev', message: 'Previous objects' })}
            onClick={() => changePage(page - 1)}
          >
            <ChevronLeft size={14} />
          </button>
          <input
            type="number"
            aria-label={i18n._({ id: 'editor.objects.page', message: 'Page' })}
            key={page}
            min={1}
            max={last + 1}
            defaultValue={page + 1}
            className="w-12 rounded border border-border bg-background px-1 text-center text-foreground"
            onBlur={(event) => {
              const n = event.currentTarget.valueAsNumber
              if (Number.isInteger(n) && n > 0 && n <= last + 1) changePage(n - 1)
              else event.currentTarget.value = String(page + 1)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <span className="tabular-nums">
            {offset + 1}–{Math.min(size, offset + pageSize)} / {size}
          </span>
          <button
            type="button"
            className={smallButton}
            disabled={page === last}
            aria-label={i18n._({ id: 'editor.objects.next', message: 'Next objects' })}
            onClick={() => changePage(page + 1)}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </>
  )
  for (let i = path.length - 1; i >= 0; i--) branch = groupRow(path[i]!, 2 + i, true, branch)
  return (
    <div className="text-xs" data-scene-systems="">
      <div className="flex h-8 items-center gap-1 pl-9 pr-2">
        {(active || group) && (
          <button
            type="button"
            className={smallButton}
            aria-label={back}
            title={back}
            onClick={previous}
          >
            <ArrowLeft size={14} />
          </button>
        )}
        {!active && (
          <label className="flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground">
            <Search size={14} className="shrink-0" />
            <input
              type="search"
              className="w-full min-w-0 bg-transparent text-foreground"
              aria-label={search}
              placeholder={search}
              value={query}
              onChange={(event) => {
                setNavigation({ ...current, query: event.target.value, page: 0 })
                setReturned(undefined)
              }}
            />
          </label>
        )}
        {(group || active) && (
          <button type="button" className={smallButton} onClick={() => navigate(systemPage())}>
            <RotateCcw size={12} />
            {i18n._({ id: 'editor.systems.showAll', message: 'Show all' })}
          </button>
        )}
      </div>
      {branch}
    </div>
  )
}
