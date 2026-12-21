'use client'

import {
  type AnyNode,
  type AnyNodeId,
  formatNumber,
  parseLocalizedNumber,
  resolveMarkDetail,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  type OpeningIssue,
  type OpeningReview,
  openingSill,
  prepareOpeningEdits,
} from '@pascal-app/core/building'
import { useViewer } from '@pascal-app/viewer'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { parseDimensionInput } from '../../../lib/floorplan/dimension-drive'
import { hasLiveGestures } from '../../../lib/gesture-lifecycle'
import { nodePatchesPreview } from '../../../lib/node-patch-preview'
import { applyOpeningEdits } from '../../../lib/opening-review/edits'
import { hasHandle, hasSill, isOpening } from '../../../lib/opening-review/roles'
import { SegmentedControl } from '../controls/segmented-control'

type ReviewProps = {
  ids: readonly string[]
  field: 'width' | 'height' | 'sill'
  eligibleIds: ReadonlySet<string>
  current: () => boolean
  onClose: () => void
  onFocusRow: (id: string) => void
}

function parseAdjustment(
  text: string,
  unit: 'metric' | 'imperial',
  locale: string,
  field: ReviewProps['field'],
) {
  const raw = text.trim().replace('−', '-').replace(/[′’]/g, "'").replace(/[″”]/g, '"')
  const operator = /^(-=|[×x*+-])/i.exec(raw)?.[0]
  const operand = (operator ? raw.slice(operator.length) : raw).trim()
  if (!operand || /^[+-]/.test(operand)) return null
  const bare = parseLocalizedNumber(operand, locale)
  if (operator && /^[×x*]$/i.test(operator)) {
    return bare !== null && bare > 0 ? (value: number) => value * bare : null
  }
  const length =
    bare !== null
      ? bare * (unit === 'metric' ? 0.001 : 0.0254)
      : /^0+\s*(mm|cm|m|in|ft|"|')$/i.test(operand)
        ? 0
        : parseDimensionInput(operand, unit, locale)
  if (length === null) return null
  if (operator === '+') return (value: number) => value + length
  // A sill can sit below the wall support. Its displayed sign must round-trip.
  if (operator === '-' && field === 'sill') return () => -length
  if (operator === '-' || operator === '-=') return (value: number) => value - length
  return () => length
}

function useOpeningPreview(review: OpeningReview | null) {
  const owner = useId()
  useEffect(() => {
    if (!review) return
    const affected = new Set<AnyNodeId>()
    for (const { id } of review.updates) {
      affected.add(id)
      const parentId = review.nodes[id]?.parentId
      if (parentId) affected.add(parentId as AnyNodeId)
    }
    const rebuild = () => {
      const scene = useScene.getState()
      for (const id of affected) if (scene.nodes[id]) scene.markDirty(id)
    }
    const { transient } = useScene.document
    transient.publish(owner, nodePatchesPreview(review.updates, review.nodes))
    rebuild()
    return () => {
      transient.clear(owner)
      rebuild()
    }
  }, [owner, review])
}

const primary =
  'rounded-full bg-foreground px-3 py-1.5 font-medium text-background disabled:opacity-40'

export function OpeningReviewForm({
  ids,
  field,
  eligibleIds,
  current,
  onClose,
  onFocusRow,
}: ReviewProps) {
  const i18n = usePascalI18n()
  // Freeze input units for the lifetime of the draft. Changing preferences must never reinterpret it.
  const [locale] = useState(() => i18n.getLocale())
  const nodes: Record<string, AnyNode> = useScene((s) => s.nodes)
  const readOnly = useScene((s) => s.readOnly)
  const levelId = useViewer((s) => s.selection.levelId)
  const [unit] = useState(() => useViewer.getState().unit)
  const marks = useMemo(
    () => (levelId ? resolveMarkDetail(nodes, levelId).marks : null),
    [nodes, levelId],
  )
  const repeatedMarks = useMemo(() => {
    const seen = new Set<string>()
    const repeated = new Set<string>()
    for (const id of ids) {
      const mark = marks?.get(id)?.toLowerCase()
      if (!mark) continue
      if (seen.has(mark)) repeated.add(mark)
      seen.add(mark)
    }
    return repeated
  }, [marks, ids])
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState('')
  const [targets, setTargets] = useState(ids)
  const [proposal, setProposal] = useState<OpeningReview | null>(null)
  const [view, setView] = useState<'before' | 'after'>('after')
  const [error, setIssueCode] = useState<OpeningIssue | null>(null)
  const submitting = useRef(false)
  useEffect(() => input.current?.focus(), [])

  const issues: Record<OpeningIssue, string> = {
    unsupported: i18n._({
      id: 'editor.openings.unsupported',
      message: 'Only standard openings in straight walls can be edited.',
    }),
    locked: i18n._({ id: 'editor.openings.locked', message: 'Locked' }),
    invalid: i18n._({ id: 'editor.openings.invalid', message: 'Enter a valid dimension.' }),
    bounds: i18n._({ id: 'editor.openings.bounds', message: 'Outside the wall limits' }),
    overlap: i18n._({ id: 'editor.openings.overlap', message: 'Overlaps another opening' }),
    stale: i18n._({
      id: 'editor.openings.stale',
      message:
        'The scene or selection changed. Restore the selection or cancel. Review again before applying.',
    }),
    readOnly: i18n._({ id: 'editor.openings.readOnly', message: 'Read only' }),
    unchanged: i18n._({ id: 'editor.openings.unchanged', message: 'Unchanged' }),
  }
  const label = {
    height: i18n._({ id: 'editor.openings.height', message: 'Height' }),
    width: i18n._({ id: 'editor.openings.width', message: 'Width' }),
    sill: i18n._({ id: 'editor.openings.sill', message: 'Sill' }),
  }[field]
  const suffix = unit === 'metric' ? 'mm' : '″'
  const format = (length: number) =>
    Number.isFinite(length)
      ? formatNumber(unit === 'metric' ? length * 1000 : length / 0.0254, { max: 4, locale }) +
        suffix
      : '—'
  const value = (node: AnyNode | null | undefined) => {
    if (!isOpening(node)) return Number.NaN
    return field === 'sill' ? openingSill(node, nodes) : node[field]
  }
  const values = targets.map((id) => value(nodes[id]))
  const mixed = new Set(values).size > 1
  const inScope = ids.every((id) => eligibleIds.has(id))
  useEffect(() => {
    if (proposal && (!inScope || readOnly)) {
      setProposal(null)
      setIssueCode('stale')
    }
  }, [inScope, readOnly, proposal])
  const stale = !inScope || (proposal && proposal.nodes !== nodes)
  const problem = readOnly ? 'readOnly' : stale ? 'stale' : error
  const review = problem ? null : proposal
  const rows = new Map(review?.rows.map((row) => [row.id, row]))
  const included = new Set(targets)
  const blocked = review?.rows.filter((row) => row.issue && row.issue !== 'unchanged').length ?? 0
  useOpeningPreview(review?.canApply && view === 'after' ? review : null)

  function reset() {
    setProposal(null)
    setIssueCode(null)
  }

  function prepare() {
    if (readOnly || !inScope || !targets.length) return
    if (!current() || hasLiveGestures()) {
      setIssueCode('stale')
      return
    }
    const adjust = parseAdjustment(draft, unit, locale, field)
    if (!adjust) {
      setIssueCode('invalid')
      input.current?.focus()
      return
    }
    setIssueCode(null)
    setView('after')
    setProposal(
      prepareOpeningEdits(
        nodes,
        targets.map((id) => ({ id, [field]: adjust(value(nodes[id])) })),
      ),
    )
  }

  function apply() {
    if (!review?.canApply || submitting.current) return
    if (!current() || hasLiveGestures()) {
      setIssueCode('stale')
      return
    }
    submitting.current = true
    const failure = applyOpeningEdits(review, eligibleIds)
    if (failure) {
      submitting.current = false
      setIssueCode(failure)
    } else {
      onClose()
    }
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col text-foreground text-xs"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="space-y-2 border-border/60 border-b p-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-w-40 flex-1 items-center gap-2 font-medium">
            {label} ({suffix})
            <input
              aria-invalid={error === 'invalid'}
              className="min-w-0 flex-1 rounded-lg border border-border bg-raised px-2 py-1.5 tabular-nums focus-visible:outline-ring"
              onChange={(event) => {
                reset()
                setDraft(event.currentTarget.value)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  prepare()
                }
              }}
              placeholder={
                mixed
                  ? i18n._({ id: 'editor.panels.mixed', message: 'Mixed' })
                  : format(values[0] ?? Number.NaN)
              }
              ref={input}
              type="text"
              value={draft}
            />
          </label>
          <button
            className={primary}
            disabled={!!review || readOnly || !inScope || !targets.length || !draft.trim()}
            onClick={prepare}
            type="button"
          >
            {i18n._({ id: 'editor.openings.review', message: 'Review' })}
          </button>
          <span className="text-muted-foreground tabular-nums">
            {field === 'sill'
              ? unit === 'metric'
                ? '800 · +50 · -=50'
                : '30″ · +2″ · -=2″'
              : unit === 'metric'
                ? '1600 · +50 · ×2'
                : '60″ · +2″ · ×2'}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
          <span role="status">
            {review ? (
              <>
                {i18n._({
                  id: 'editor.openings.ready',
                  message: '{count} ready',
                  values: { count: review.updates.length },
                })}
                {blocked > 0 && (
                  <span className="text-destructive">
                    {' '}
                    ·{' '}
                    {i18n._({
                      id: 'editor.openings.blocked',
                      message: '{count, plural, one {# needs review} other {# need review}}',
                      values: { count: blocked },
                    })}
                  </span>
                )}
              </>
            ) : (
              i18n._({
                id: 'editor.openings.targets',
                message: '{count} selected',
                values: { count: targets.length },
              })
            )}
            {field === 'height' && targets.some((id) => hasSill(nodes[id])) && (
              <> · {i18n._({ id: 'editor.openings.keepSill', message: 'Keep sill' })}</>
            )}
          </span>
          {review?.canApply && (
            <SegmentedControl
              className="w-fit"
              onChange={setView}
              options={[
                {
                  value: 'before',
                  label: i18n._({ id: 'editor.openings.before', message: 'Before' }),
                },
                {
                  value: 'after',
                  label: i18n._({ id: 'editor.openings.after', message: 'After' }),
                },
              ]}
              value={view}
            />
          )}
        </div>
        {problem && (
          <p className="text-destructive" role="alert">
            {issues[problem]}
          </p>
        )}
      </div>
      <div className="min-h-0 flex-1 divide-y divide-border/50 overflow-auto">
        {ids.map((id) => {
          const node = nodes[id]
          const tag = marks?.get(id) || id
          const mark = repeatedMarks.has(tag.toLowerCase()) ? tag + ' · ' + id.slice(-6) : tag
          const row = rows.get(id)
          const host = node?.parentId && nodes[node.parentId]
          const after = row?.after
          return (
            <div className="flex items-center gap-2 px-3 py-1.5 hover:bg-raised" key={id}>
              {ids.length > 1 && (
                <input
                  aria-label={i18n._({
                    id: 'editor.openings.include',
                    message: 'Include {mark}',
                    values: { mark },
                  })}
                  checked={included.has(id)}
                  className="size-3.5 shrink-0 accent-foreground"
                  onChange={(event) => {
                    reset()
                    const checked = event.currentTarget.checked
                    setTargets(ids.filter((key) => (key === id ? checked : included.has(key))))
                  }}
                  type="checkbox"
                />
              )}
              <button
                className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-left disabled:opacity-50"
                disabled={!included.has(id) || !node || !inScope}
                onClick={() => current() && onFocusRow(id)}
                title={id}
                type="button"
              >
                <span className="min-w-0 truncate font-medium">
                  {mark}
                  <span className="ml-2 inline-block max-w-28 truncate align-bottom font-normal text-muted-foreground">
                    {host && (host.name || host.id)}
                  </span>
                </span>
                <span className="ml-auto tabular-nums">
                  <span className="text-muted-foreground">{format(value(node))}</span>
                  {after && row?.issue !== 'unchanged' && <> → {format(value(after))}</>}
                </span>
                {row && hasSill(after) && field !== 'width' && !row.issue && (
                  <span className="text-muted-foreground tabular-nums">
                    {i18n._({ id: 'editor.openings.head', message: 'Head' })}{' '}
                    {row.before && (
                      <>{format(openingSill(row.before, nodes) + row.before.height)} → </>
                    )}
                    {format(openingSill(after, nodes) + after.height)}
                  </span>
                )}
                {hasHandle(after) && hasHandle(row?.before) && field === 'height' && !row.issue && (
                  <span className="text-muted-foreground tabular-nums">
                    {i18n._({ id: 'editor.openings.handle', message: 'Handle height' })}{' '}
                    {format(row.before.handleHeight)} → {format(after.handleHeight)}
                  </span>
                )}
                {row?.issue && (
                  <span
                    className={
                      row.issue === 'unchanged' ? 'text-muted-foreground' : 'text-destructive'
                    }
                  >
                    {issues[row.issue]}
                  </span>
                )}
              </button>
            </div>
          )
        })}
      </div>
      <div className="flex justify-end gap-2 border-border/60 border-t p-3">
        <button
          className="rounded-full px-3 py-1.5 hover:bg-raised"
          onClick={onClose}
          type="button"
        >
          {i18n._({ id: 'editor.helpers.itemHelper.cancel', message: 'Cancel' })}
        </button>
        <button className={primary} disabled={!review?.canApply} onClick={apply} type="button">
          {i18n._({ id: 'editor.openings.apply', message: 'Apply' })}
        </button>
      </div>
    </div>
  )
}
