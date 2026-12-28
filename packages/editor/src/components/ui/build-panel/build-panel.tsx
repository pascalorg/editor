'use client'

import { type IconRef, type LevelNode, type PascalI18n, useLocale, usePascalI18n, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { localizedLevelName } from '@pascal-app/viewer/ui'
import { ChevronRight, Layers } from 'lucide-react'
import { type ComponentPropsWithoutRef, type ReactNode, useEffect, useState } from 'react'
import { placesOnSiteGround } from '../../../lib/site-ground-tools'
import { cn } from '../../../lib/utils'
import {
  selectWallKind,
  useWallKind,
  WALL_DRAW_VARIANTS,
  WALL_KINDS,
  type WallDrawVariant,
  type WallKind,
} from '../../../lib/wall-draw-variant'
import useEditor from '../../../store/use-editor'
import { SegmentedControl } from '../controls/segmented-control'
import { IconRefGlyph } from '../icon-ref'

/**
 * The Build panel's grouped layout (Rooms / Add to rooms / Outdoor / Advanced),
 * shared by the community and standalone editor Build tabs so both read the
 * same. Hosts own what each tile arms; these only lay the groups out.
 */
export function BuildPanelSection({
  children,
  hint,
  id,
  title,
}: {
  children: ReactNode
  hint?: string
  id: string
  title: string
}) {
  return (
    <section className="flex flex-col" data-build-group={id}>
      <div className="mb-2 flex items-baseline justify-between gap-2 px-0.5">
        <h3 className="font-medium text-[12.5px] text-foreground">{title}</h3>
        {hint ? <span className="truncate text-[11.5px] text-dim-foreground">{hint}</span> : null}
      </div>
      {children}
    </section>
  )
}

const ADVANCED_OPEN_KEY = 'pascal-build-advanced-open'

function readAdvancedOpen(): boolean {
  try {
    return window.localStorage.getItem(ADVANCED_OPEN_KEY) === '1'
  } catch {
    return false
  }
}

function writeAdvancedOpen(open: boolean) {
  try {
    window.localStorage.setItem(ADVANCED_OPEN_KEY, open ? '1' : '0')
  } catch {
    // Storage blocked (private window, preview): the section just starts closed.
  }
}

/**
 * The collapsible Advanced group. Remembers its open state per viewer, and
 * opens itself when one of its tools becomes the armed one (e.g. by shortcut)
 * so the lit tile is never hidden.
 */
export function BuildPanelAdvancedSection({
  children,
  containsActiveTool,
  description,
  hint,
}: {
  children: ReactNode
  containsActiveTool: boolean
  description?: string
  hint?: string
}) {
  const i18n = usePascalI18n()
  const [open, setOpen] = useState(false)
  useEffect(() => setOpen(readAdvancedOpen()), [])
  useEffect(() => {
    if (containsActiveTool) setOpen(true)
  }, [containsActiveTool])

  return (
    <section className="flex flex-col" data-build-group="advanced">
      <button
        aria-expanded={open}
        className="-mx-1.5 flex h-7 items-center gap-2 rounded-[7px] px-1.5 text-left transition-colors hover:bg-raised"
        onClick={() => {
          const next = !open
          setOpen(next)
          writeAdvancedOpen(next)
        }}
        type="button"
      >
        <ChevronRight
          className={cn(
            'size-3 shrink-0 text-muted-foreground transition-transform duration-150',
            open && 'rotate-90',
          )}
        />
        <h3 className="font-medium text-[12.5px] text-foreground">
          {i18n._({ id: 'editor.buildPanel.advanced', message: 'Advanced' })}
        </h3>
        {hint ? (
          <span className="ml-auto truncate text-[11.5px] text-dim-foreground">{hint}</span>
        ) : null}
      </button>
      {open ? (
        <div className="flex flex-col gap-2.5 pt-1.5">
          {description ? (
            <p className="px-0.5 text-[11.5px] text-muted-foreground leading-relaxed">
              {description}
            </p>
          ) : null}
          {children}
        </div>
      ) : null}
    </section>
  )
}

export function BuildToolGrid({ children, columns }: { children: ReactNode; columns: 3 | 4 }) {
  return (
    <div className={cn('grid gap-1', columns === 3 ? 'grid-cols-3' : 'grid-cols-4')}>
      {children}
    </div>
  )
}

type BuildToolTileProps = Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'type'> & {
  active: boolean
  /** Corner mark, e.g. the snap-target badge of wall-hosted tools. */
  badge?: ReactNode
  /** An image, or the icon a plugin's kind declares. */
  iconSrc: string | IconRef
  label: string
  size?: 'lg' | 'sm'
  tone?: 'primary' | 'neutral'
}

/**
 * One tool tile: the isometric icon over its name. Inactive icons stay grey and
 * take their colour on hover. Neutral tiles keep that behavior when armed.
 */
export function BuildToolTile({
  active,
  badge,
  className,
  iconSrc,
  label,
  size = 'sm',
  tone = 'primary',
  ...buttonProps
}: BuildToolTileProps) {
  return (
    <button
      aria-pressed={active}
      className={cn(
        'group relative flex min-w-0 flex-col items-center justify-end rounded-[10px] transition-colors duration-200',
        // Small tiles grow to two label lines ("Spawn point"); a grid row's
        // tiles stretch together, so a row keeps one height.
        size === 'lg' ? 'h-[104px] gap-1.5 px-1.5 pt-2 pb-2.5' : 'min-h-[74px] gap-1 px-1 pt-1.5 pb-2',
        // Graphite tiles carry no box of their own: the armed one is raised.
        active ? 'bg-raised' : 'hover:bg-raised/60',
        className,
      )}
      type="button"
      {...buttonProps}
    >
      {typeof iconSrc === 'string' ? (
        <img
          alt=""
          className={cn(
            'min-h-0 object-contain transition duration-200 group-hover:scale-110',
            size === 'lg' ? 'size-14' : 'size-9',
            (!active || tone === 'neutral') &&
              'opacity-70 grayscale group-hover:opacity-100 group-hover:grayscale-0',
          )}
          draggable={false}
          src={iconSrc}
        />
      ) : (
        <span aria-hidden className="flex size-9 items-center justify-center">
          <IconRefGlyph icon={iconSrc} size={24} />
        </span>
      )}
      <span
        className={cn(
          'line-clamp-2 max-w-full text-center font-medium leading-tight',
          size === 'lg' ? 'text-[12.5px]' : 'text-[11.5px]',
          active ? 'text-foreground' : 'text-muted-foreground group-hover:text-foreground',
        )}
      >
        {label}
      </span>
      {badge ? <span className="absolute top-1 right-1">{badge}</span> : null}
    </button>
  )
}

const CAPTION_LEAD_MARKER = '__PASCAL_CAPTION_LEAD__'

/** The line under the Rooms tiles: what the armed shape does, lead in bold. */
export function BuildPanelCaption({ caption, lead }: { caption: string; lead?: string }) {
  const markerIndex = caption.indexOf(CAPTION_LEAD_MARKER)
  const hasMarkedLead = lead && markerIndex >= 0
  return (
    <p className="mt-2 min-h-[2lh] px-0.5 text-[11.5px] text-muted-foreground leading-relaxed">
      {hasMarkedLead ? (
        <>
          {caption.slice(0, markerIndex)}
          <span className="font-medium text-foreground">{lead}</span>
          {caption.slice(markerIndex + CAPTION_LEAD_MARKER.length)}
        </>
      ) : (
        caption
      )}
    </p>
  )
}

/**
 * The Rooms group: one large tile per wall drawing variant, and the armed
 * variant's caption. While Walls is armed the caption gives way to its kinds
 * (Standard, Invisible, Railing) and a line on the one picked.
 * `activeVariant` is null while the wall tool is not armed.
 */
export function BuildPanelRoomsSection({
  activeVariant,
  onHover,
  onSelect,
  tileProps,
}: {
  activeVariant: WallDrawVariant | null
  onHover?: (variant: WallDrawVariant) => void
  onSelect: (variant: WallDrawVariant) => void
  /** Extra attributes per tile (e.g. a host's guide-target hook). */
  tileProps?: (variant: WallDrawVariant) => Record<string, string | undefined>
}) {
  const i18n = usePascalI18n()
  const active = WALL_DRAW_VARIANTS.find((variant) => variant.id === activeVariant)
  const activeMessages = active ? roomVariantMessages(active.id, i18n) : null
  return (
    <BuildPanelSection
      hint={i18n._({
        id: 'editor.buildPanel.rooms.hint',
        message: 'walls · floor · ceiling',
      })}
      id="rooms"
      title={i18n._({ id: 'editor.buildPanel.rooms.title', message: 'Rooms' })}
    >
      <BuildToolGrid columns={3}>
        {WALL_DRAW_VARIANTS.map((variant) => {
          const messages = roomVariantMessages(variant.id, i18n)
          return (
            <BuildToolTile
              active={variant.id === activeVariant}
              data-build-tool={`room-${variant.id}`}
              iconSrc={variant.iconSrc}
              key={variant.id}
              label={messages.label}
              onClick={() => onSelect(variant.id)}
              onMouseEnter={() => onHover?.(variant.id)}
              size="lg"
              title={messages.title}
              {...tileProps?.(variant.id)}
            />
          )
        })}
      </BuildToolGrid>
      {activeVariant === 'walls' ? (
        <BuildPanelWallKinds />
      ) : (
        <BuildPanelCaption
          caption={
            activeMessages?.caption ??
            i18n._({
              id: 'editor.buildPanel.rooms.idle',
              message:
                'Pick a shape to start. Every room brings its own walls, floor and ceiling.',
            })
          }
          lead={activeMessages?.lead}
        />
      )}
    </BuildPanelSection>
  )
}

function roomVariantMessages(variant: WallDrawVariant, i18n: PascalI18n) {
  if (variant === 'rectangle') {
    return {
      label: i18n._({
        id: 'editor.buildPanel.rooms.rectangle.label',
        message: 'Rectangle',
      }),
      title: i18n._({
        id: 'editor.buildPanel.rooms.rectangle.title',
        message: 'Rectangle room',
      }),
      lead: i18n._({
        id: 'editor.buildPanel.rooms.rectangle.lead',
        message: 'Click two corners',
      }),
      caption: i18n._({
        id: 'editor.buildPanel.rooms.rectangle.caption',
        message: '{lead} on the grid. Walls, floor and ceiling are created together.',
        values: { lead: CAPTION_LEAD_MARKER },
      }),
    }
  }
  if (variant === 'walls') {
    // Armed, Walls shows its kinds in place of a caption (`BuildPanelWallKinds`).
    return {
      label: i18n._({ id: 'editor.buildPanel.rooms.walls.label', message: 'Walls' }),
      title: i18n._({ id: 'editor.buildPanel.rooms.walls.title', message: 'Walls' }),
      lead: undefined,
      caption: undefined,
    }
  }
  return {
    label: i18n._({ id: 'editor.buildPanel.rooms.polygon.label', message: 'Polygon' }),
    title: i18n._({
      id: 'editor.buildPanel.rooms.polygon.title',
      message: 'Polygon room',
    }),
    lead: i18n._({
      id: 'editor.buildPanel.rooms.polygon.lead',
      message: 'Click each corner,',
    }),
    caption: i18n._({
      id: 'editor.buildPanel.rooms.polygon.caption',
      message: '{lead} then the first one again to close. For L-shapes and angled rooms.',
      values: { lead: CAPTION_LEAD_MARKER },
    }),
  }
}

function wallKindHelp(kind: WallKind, i18n: PascalI18n): string {
  if (kind === 'invisible') {
    return i18n._({
      id: 'editor.buildPanel.rooms.wallKinds.invisibleHelp',
      message:
        'Divides a room or closes off a porch without building a wall; rooms close on it. Change any wall later from its controls.',
    })
  }
  if (kind === 'railing') {
    return i18n._({
      id: 'editor.buildPanel.rooms.wallKinds.railingHelp',
      message:
        'A guard for stairs, balconies and mezzanines; rooms close on it. Change any wall later from its controls.',
    })
  }
  return i18n._({
    id: 'editor.buildPanel.rooms.wallKinds.standardHelp',
    message:
      'One wall per two clicks. Its sides become exterior or interior from the rooms it bounds. Change any wall later from its controls.',
  })
}

/** What the armed Walls variant draws: a plain wall, an invisible wall or a railing. */
function BuildPanelWallKinds() {
  const i18n = usePascalI18n()
  const kind = useWallKind()
  return (
    <div
      aria-label={i18n._({ id: 'editor.buildPanel.rooms.wallKinds.label', message: 'Wall kind' })}
      className="mt-2 flex flex-col gap-2"
      data-build-group="wall-kinds"
      role="group"
    >
      <SegmentedControl
        onChange={selectWallKind}
        options={WALL_KINDS.map((entry) => ({ value: entry.id, label: i18n._(entry.label) }))}
        value={kind}
      />
      <p className="px-0.5 text-[11.5px] text-muted-foreground leading-relaxed">
        {wallKindHelp(kind, i18n)}
      </p>
    </div>
  )
}

/**
 * Which floor the Build tools place on: the viewer's selected level, shown at the top of the Build
 * tab so nobody builds on the wrong floor by surprise — or Ground while a garden tool, which always
 * places on the Site ground, is armed. Read-only: the level is picked in the viewer's level stack.
 */
export function BuildPanelPlacementSection() {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const levelId = useViewer((state) => state.selection.levelId)
  const level = useScene((state) => (levelId ? state.nodes[levelId] : undefined))
  // Garden tools place on the Site ground whatever level is selected, so the banner says Ground.
  const onSiteGround = useEditor((state) => state.mode === 'build' && placesOnSiteGround(state.tool))
  const levelName = onSiteGround
    ? i18n._({ id: 'editor.buildPanel.placement.siteGround', message: 'Ground' })
    : level?.type === 'level'
      ? localizedLevelName(level as LevelNode, i18n, locale)
      : null
  if (!levelName) return null
  return (
    <div
      aria-live="polite"
      className="flex items-center gap-2.5 rounded-xl border border-violet-500/50 bg-violet-500/15 px-3 py-2.5"
      data-build-group="placement"
    >
      <Layers aria-hidden className="size-4.5 shrink-0 text-violet-500" />
      <div className="flex min-w-0 flex-col">
        <span className="text-[11px] text-muted-foreground">
          {i18n._({ id: 'editor.buildPanel.placement.placingOn', message: 'Placing on' })}
        </span>
        <span
          className="truncate font-semibold text-[14px] text-foreground animate-in fade-in"
          key={levelName}
        >
          {levelName}
        </span>
      </div>
    </div>
  )
}
