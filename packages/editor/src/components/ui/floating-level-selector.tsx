'use client'

import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { type AnyNode, type AnyNodeId, type BuildingNode, DEFAULT_LEVEL_HEIGHT, getStoredLevelHeight, groundSeat, LevelNode, useLiveNodeOverrides, useScene, nodeAt, nodesOfKind } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  GripVertical,
  MoreVertical,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import { pasteSelectionAndPickUp } from '../editor/group-actions'
import {
  buildLevelDuplicateCreateOps,
  type LevelDuplicatePreset,
} from '@pascal-app/core/building'
import {
  formatNumber,
  roofLevelOrderBreach,
  servesAsRoofLevel,
  useLocale,
  usePascalI18n,
} from '@pascal-app/core'
import {
  authoredLevelName,
  FLOATING_ACTIVE,
  FLOATING_SURFACE,
  localizedLevelName,
} from '@pascal-app/viewer/ui'
import { messageWithSlot } from '../../i18n/message-slot'
import { addStoreyBelow, addStoreyOnTop, setGroundFloor } from '../../lib/add-storey'
import { commitOrSay } from '../../lib/commit-or-say'
import { deleteLevelWithFallbackSelection, navigateToLevel } from '../../lib/level-selection'
import { roofRefusalWords } from '../../lib/roof-refusal'
import { unitMemberLevels, leaveUnitFocus } from '../../lib/units'
import { useLinearDisplay } from '../../lib/use-linear-display'
import { cn } from '../../lib/utils'
import useFloorplanMode from '../../store/use-floorplan-mode'
import { useIsMobile } from '@pascal-app/viewer/ui'
import { ActionButton } from './controls/action-button'
import { SliderControl } from './controls/slider-control'
import { LevelDuplicateDialog } from './level-duplicate-dialog'
import { LevelWallCopyPrompt, offerExteriorWallCopy } from './level-wall-copy-prompt'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './primitives/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@pascal-app/viewer/ui'

// ── Inline rename input for a level row ─────────────────────────────────────

function LevelInlineRename({
  level,
  isEditing,
  onStopEditing,
}: {
  level: LevelNode
  isEditing: boolean
  onStopEditing: () => void
}) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const updateNode = useScene((s) => s.updateNode)
  const defaultName = localizedLevelName({ level: level.level }, i18n, locale)
  const authoredName = authoredLevelName(level)
  const [value, setValue] = useState(authoredName ?? '')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (isEditing) {
      setValue(authoredName ?? '')
      setTimeout(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      }, 0)
    }
  }, [isEditing, authoredName])

  const handleSave = useCallback(() => {
    const trimmed = value.trim()
    if ((trimmed || undefined) !== authoredName) {
      updateNode(level.id, { name: trimmed || undefined })
    }
    onStopEditing()
  }, [value, level.id, authoredName, updateNode, onStopEditing])

  if (!isEditing) return null

  return (
    <input
      className="m-0 h-full w-full min-w-0 rounded-lg bg-transparent px-2.5 py-1.5 font-medium text-foreground text-xs outline-none ring-1 ring-primary/50"
      onBlur={handleSave}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          handleSave()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          onStopEditing()
        }
      }}
      placeholder={defaultName}
      ref={inputRef}
      type="text"
      value={value}
    />
  )
}

// ── Level row with three-dot menu ───────────────────────────────────────────

function LevelRow({
  level,
  isSelected,
  isDragging,
  dragHandleProps,
  dragHandleRef,
  onSelect,
  onDuplicate,
  onPaste,
  onRequestDelete,
  onSetGround,
  isGround,
  unitDotColor,
}: {
  level: LevelNode
  isSelected: boolean
  isDragging?: boolean
  dragHandleProps?: ButtonHTMLAttributes<HTMLButtonElement>
  dragHandleRef?: (element: HTMLButtonElement | null) => void
  /** Focused-unit color when the unit has zones on this level. */
  unitDotColor?: string
  onSelect: () => void
  onDuplicate: (preset?: LevelDuplicatePreset) => void
  onPaste?: () => void
  onRequestDelete: () => void
  /** Makes this level the ground floor: the line moves under it. */
  onSetGround: () => void
  /** This level is the ground floor, seated at grade: nothing left to set. */
  isGround: boolean
}) {
  const [duplicateDialogOpen, setDuplicateDialogOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [isEditing, setIsEditing] = useState(false)
  const updateNode = useScene((s) => s.updateNode)
  const i18n = usePascalI18n()
  const locale = useLocale()
  const { isImperial, storeyHeight, storeyHeightLabel } = useStoreyHeight(level)
  const levelName = localizedLevelName(level, i18n, locale)
  // Same rule as the site panel and command palette: the ordinal-0 ground
  // floor is the vertical model's zero anchor and must never be deletable.
  const canDeleteLevel = level.level !== 0

  // Clean preset values per display system; imperial stores exact meters
  // for whole-foot storey heights.
  const heightPresets = isImperial
    ? [
        { label: '8 ft', height: 2.4384 },
        { label: '9 ft', height: 2.7432 },
        { label: '10 ft', height: 3.048 },
      ]
    : [
        { label: '2.5 m', height: 2.5 },
        { label: '3.0 m', height: 3.0 },
        { label: '3.5 m', height: 3.5 },
      ]

  return (
    <div className="group/level">
      {isEditing ? (
        <LevelInlineRename
          isEditing={isEditing}
          level={level}
          onStopEditing={() => setIsEditing(false)}
        />
      ) : (
        <div
          className={cn(
            'flex h-7 items-center rounded-[8px] transition-colors',
            isDragging && cn(FLOATING_ACTIVE, 'shadow-lg'),
            isSelected
              ? FLOATING_ACTIVE
              : 'text-muted-foreground hover:bg-black/5 hover:text-foreground dark:hover:bg-white/8',
          )}
        >
          {dragHandleProps && (
            <button
              {...dragHandleProps}
              aria-label={i18n._({
                id: 'editor.floatingLevelSelector.reorderLevelname',
                message: 'Reorder {levelName}',
                values: { levelName },
              })}
              className={cn(
                'ml-0.5 flex h-6 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground/35 opacity-0 transition-colors hover:bg-black/4 dark:hover:bg-white/5 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 group-hover/level:opacity-100',
                isDragging && 'cursor-grabbing opacity-100',
              )}
              onClick={(e) => {
                e.stopPropagation()
                dragHandleProps?.onClick?.(e)
              }}
              ref={dragHandleRef}
              title={i18n._({
                id: 'editor.floatingLevelSelector.dragToReorder',
                message: 'Drag to reorder',
              })}
              type="button"
            >
              <GripVertical className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            aria-current={isSelected ? 'true' : undefined}
            className={cn(
              'flex h-full min-w-0 flex-1 items-center justify-start pr-2 pl-1 font-medium text-xs',
              !dragHandleProps && 'pl-2',
            )}
            onClick={onSelect}
            onDoubleClick={(e) => {
              e.stopPropagation()
              setIsEditing(true)
            }}
            title={levelName}
            type="button"
          >
            <span className="truncate">{levelName}</span>
            {unitDotColor && (
              <span
                className="ml-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: unitDotColor }}
                title={i18n._({ id: 'editor.floatingLevelSelector.focusedUnitHasZonesHere', message: 'Focused unit has zones here' })}
              />
            )}
          </button>

          {/* Storey height badge — opens the height popover */}
          <Popover>
            <PopoverTrigger asChild>
              <button
                className="mr-1 shrink-0 whitespace-nowrap rounded-[5px] px-1 py-0.5 font-mono text-[10.5px] text-dim-foreground tabular-nums transition-colors hover:bg-black/5 hover:text-foreground dark:hover:bg-white/8"
                onClick={(e) => e.stopPropagation()}
                title={i18n._({ id: 'editor.floatingLevelSelector.levelHeight', message: 'Level height' })}
                type="button"
              >
                {storeyHeightLabel}
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="w-56 p-2"
              onClick={(e) => e.stopPropagation()}
              side="right"
              sideOffset={8}
            >
              <SliderControl
                label={i18n._({ id: 'editor.floatingLevelSelector.levelHeight', message: 'Level height' })}
                max={20}
                min={1}
                onCancel={() => useLiveNodeOverrides.getState().clear(level.id)}
                onChange={(v) => useLiveNodeOverrides.getState().set(level.id, { height: v })}
                onCommit={(v) => {
                  useLiveNodeOverrides.getState().clear(level.id)
                  updateNode(level.id, { height: v })
                }}
                precision={3}
                restoreOnCommit={false}
                step={0.1}
                unit="m"
                value={storeyHeight}
              />
              <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                {heightPresets.map((preset) => (
                  <ActionButton
                    className="h-7 px-2"
                    key={preset.label}
                    label={preset.label}
                    onClick={() => updateNode(level.id, { height: preset.height })}
                  />
                ))}
              </div>
            </PopoverContent>
          </Popover>

          {/* Vertical three-dot menu — inside the pill */}
          <Popover onOpenChange={setMenuOpen} open={menuOpen}>
            <PopoverTrigger asChild>
              <button
                aria-label={i18n._({
                  id: 'editor.layers.levelOptions',
                  message: '{levelName} options',
                  values: { levelName },
                })}
                className="flex h-5 w-4 shrink-0 items-center justify-center text-muted-foreground/40 opacity-0 transition-all hover:text-foreground group-hover/level:opacity-100 focus-visible:opacity-100"
                onClick={(e) => e.stopPropagation()}
                type="button"
              >
                <MoreVertical className="h-3 w-3" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-max min-w-44 max-w-72 p-1" side="right" sideOffset={8}>
              <button
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-muted-foreground text-xs transition-colors hover:bg-black/6 dark:hover:bg-white/10 hover:text-foreground"
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  onDuplicate()
                }}
                type="button"
              >
                <Copy className="h-3 w-3" />
                {i18n._({ id: 'editor.floatingLevelSelector.duplicateLevel', message: 'Duplicate level' })}
              </button>
              <button
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-muted-foreground text-xs transition-colors hover:bg-black/6 dark:hover:bg-white/10 hover:text-foreground"
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  setDuplicateDialogOpen(true)
                }}
                type="button"
              >
                <Copy className="h-3 w-3" />
                {i18n._({ id: 'editor.floatingLevelSelector.duplicateWithOptions', message: 'Duplicate with options...' })}
              </button>
              <button
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-muted-foreground text-xs transition-colors enabled:hover:bg-black/6 dark:enabled:hover:bg-white/10 enabled:hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                disabled={isGround}
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  onSetGround()
                }}
                title={
                  isGround
                    ? i18n._({ id: 'editor.floatingLevelSelector.thisFloorStandsAtGrade', message: 'This floor stands at grade' })
                    : i18n._({ id: 'editor.floatingLevelSelector.seatTheBuildingSoThisFloor', message: 'Seat the building so this floor stands at grade; the floors under it are below grade' })
                }
                type="button"
              >
                <ArrowDownToLine className="h-3 w-3" />
                {i18n._({ id: 'editor.floatingLevelSelector.setAsGroundFloor', message: 'Set as ground floor' })}
              </button>
              {onPaste && (
                <button
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-muted-foreground text-xs transition-colors hover:bg-black/6 dark:hover:bg-white/10 hover:text-foreground"
                  onClick={(e) => {
                    e.stopPropagation()
                    setMenuOpen(false)
                    onPaste()
                  }}
                  type="button"
                >
                  <ClipboardPaste className="h-3 w-3" />
                  {i18n._({ id: 'editor.floatingLevelSelector.pasteCopiedSelection', message: 'Paste copied selection' })}
                </button>
              )}
              <button
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-muted-foreground text-xs transition-colors enabled:hover:bg-black/6 dark:enabled:hover:bg-white/10 enabled:hover:text-red-600 dark:enabled:hover:text-red-400 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!canDeleteLevel}
                onClick={(e) => {
                  e.stopPropagation()
                  setMenuOpen(false)
                  onRequestDelete()
                }}
                title={canDeleteLevel ? i18n._({ id: 'editor.floatingLevelSelector.deleteLevel', message: 'Delete level' }) : i18n._({ id: 'editor.floatingLevelSelector.theGroundLevelCannotBeDeleted', message: 'The ground level cannot be deleted' })}
                type="button"
              >
                <Trash2 className="h-3 w-3" />
                {i18n._({ id: 'editor.floatingLevelSelector.deleteLevel', message: 'Delete level' })}
              </button>
            </PopoverContent>
          </Popover>
        </div>
      )}
      <LevelDuplicateDialog
        level={level}
        onConfirm={(preset) => {
          onDuplicate(preset)
          setDuplicateDialogOpen(false)
        }}
        onOpenChange={setDuplicateDialogOpen}
        open={duplicateDialogOpen}
      />
    </div>
  )
}

function SortableLevelRow({
  level,
  isSelected,
  onSelect,
  onDuplicate,
  onPaste,
  onRequestDelete,
  onSetGround,
  isGround,
  unitDotColor,
}: {
  level: LevelNode
  isSelected: boolean
  unitDotColor?: string
  onSelect: () => void
  onDuplicate: (preset?: LevelDuplicatePreset) => void
  onPaste?: () => void
  onRequestDelete: () => void
  onSetGround: () => void
  isGround: boolean
}) {
  const {
    attributes,
    isDragging,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ id: level.id })

  const style: CSSProperties = {
    opacity: isDragging ? 0.86 : undefined,
    position: 'relative',
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 30 : undefined,
  }

  return (
    <div ref={setNodeRef} style={style}>
      <LevelRow
        dragHandleProps={{ ...attributes, ...listeners }}
        dragHandleRef={setActivatorNodeRef}
        isDragging={isDragging}
        isSelected={isSelected}
        level={level}
        onDuplicate={onDuplicate}
        onPaste={onPaste}
        isGround={isGround}
        onRequestDelete={onRequestDelete}
        onSelect={onSelect}
        onSetGround={onSetGround}
        unitDotColor={unitDotColor}
      />
    </div>
  )
}

// ── The ground line: between the level at grade and the ones under it ───────

type GroundLineState = {
  levelId: string
  seated: boolean
  offset: number
}

/**
 * "Ground · +0.20": where the stack meets grade, read as the ground floor's datum over the ground
 * (the top of the foundation, 8 in over it once seated). The levels under it are below grade. When
 * the datum stands outside the seat (a stack that lifted it, or sank it) the line turns amber and
 * a click seats the building.
 */
function GroundLine({ ground, onSeat }: { ground: GroundLineState; onSeat: () => void }) {
  const i18n = usePascalI18n()
  const { toDisplay, displayUnit, precision } = useLinearDisplay('m', 2)
  const over = toDisplay(ground.offset)
  const label = i18n._({
    id: 'editor.floatingLevelSelector.groundOffset',
    message: 'Ground · {offset}',
    values: { offset: `${over > 0 ? '+' : ''}${over.toFixed(precision)}` },
  })
  const distance = `${Math.abs(over).toFixed(precision)} ${displayUnit}`
  return (
    <div
      className="relative flex items-center gap-1.5 px-2 py-0.5"
      data-guide-target="level-ground-line"
    >
      {ground.seated ? (
        <span
          className="shrink-0 font-mono text-[10.5px] text-dim-foreground tabular-nums"
          title={i18n._({ id: 'editor.floatingLevelSelector.groundLineTheLevelsUnderIt', message: 'Ground line: the levels under it are below grade' })}
        >
          {label}
        </span>
      ) : (
        <button
          className="shrink-0 rounded-full px-1.5 font-mono text-[10.5px] text-amber-400 tabular-nums transition-colors hover:bg-amber-400/10"
          onClick={onSeat}
          title={
            ground.offset > 0
              ? i18n._({
                  id: 'editor.floatingLevelSelector.groundFloorOverGrade',
                  message:
                    'The ground floor stands {distance} over grade. Seat the ground floor 8 in over grade',
                  values: { distance },
                })
              : i18n._({
                  id: 'editor.floatingLevelSelector.groundFloorUnderGrade',
                  message:
                    'The ground floor stands {distance} under grade. Seat the ground floor 8 in over grade',
                  values: { distance },
                })
          }
          type="button"
        >
          {label}
        </button>
      )}
      <span
        className={cn(
          'h-px flex-1',
          ground.seated ? 'bg-foreground/25' : 'bg-amber-400/60',
        )}
      />
    </div>
  )
}

// ── Unit focus chip: name + × to end focus, only while a unit is focused ────

function UnitFocusChip() {
  const i18n = usePascalI18n()
  const focusedUnitId = useViewer((s) => s.focusedUnitId)
  const focusedUnit = useScene((s) => {
    const unit = nodeAt(s.nodes, focusedUnitId, 'unit')
    return unit ? unit : null
  })

  if (!focusedUnit) return null

  return (
    <div
      className={cn(
        'mt-4 flex h-7 max-w-48 items-center gap-1.5 rounded-full pr-1 pl-2.5 font-medium text-xs',
        FLOATING_SURFACE,
      )}
      data-testid="unit-focus-chip"
    >
      <span
        className="h-2 w-2 shrink-0 rounded-full"
        style={{ backgroundColor: focusedUnit.color }}
      />
      <span className="truncate">{focusedUnit.name || i18n._({ id: 'editor.floatingLevelSelector.unit', message: 'Unit' })}</span>
      <button
        aria-label={i18n._({ id: 'editor.floatingLevelSelector.exitUnitFocus', message: 'Exit unit focus' })}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-black/6 dark:hover:bg-white/10 hover:text-foreground"
        onClick={() => leaveUnitFocus()}
        title={i18n._({ id: 'editor.floatingLevelSelector.exitUnitFocus', message: 'Exit unit focus' })}
        type="button"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}

const levelAction =
  'flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full px-1 text-muted-foreground hover:bg-foreground/8 hover:text-foreground disabled:opacity-30'

function useStoreyHeight(level: LevelNode) {
  const locale = useLocale()
  const { isImperial, toDisplay, displayUnit, precision } = useLinearDisplay('m', 2)
  // Decimal units keep the compact readout; integer millimeters must retain trailing zeroes.
  const storeyHeight = getStoredLevelHeight(level)
  const height = formatNumber(toDisplay(storeyHeight), {
    locale,
    min: Math.max(0, precision - 1),
    max: precision,
  })
  return { isImperial, storeyHeight, storeyHeightLabel: `${height} ${displayUnit}` }
}

function CollapsedHeight({ level }: { level: LevelNode }) {
  const { storeyHeightLabel } = useStoreyHeight(level)
  return (
    <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
      {storeyHeightLabel}
    </span>
  )
}

// ── Main component ──────────────────────────────────────────────────────────

export function FloatingLevelSelector() {
  const i18n = usePascalI18n()
  const locale = useLocale()
  // Desktop's view bar is a row above the stage; mobile's floats over it.
  const isMobile = useIsMobile()
  const selectedBuildingId = useViewer((s) => s.selection.buildingId)
  const levelId = useViewer((s) => s.selection.levelId)
  const setSelection = useViewer((s) => s.setSelection)
  const applyNodeChanges = useScene((s) => s.applyNodeChanges)
  const updateNodes = useScene((s) => s.updateNodes)

  // A phone has no room for the stack: the current storey stands for it until it is opened.
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const [filter, setFilter] = useState('')
  const [deletingLevel, setDeletingLevel] = useState<LevelNode | null>(null)
  const [draggingLevelId, setDraggingLevelId] = useState<string | null>(null)
  const focusedUnitId = useViewer((s) => s.focusedUnitId)
  const focusedUnitColor = useScene((s) => {
    const unit = nodeAt(s.nodes, focusedUnitId, 'unit')
    return unit ? unit.color : null
  })
  const focusedUnitLevelIds = useScene(
    useShallow((s) => {
      const unit = nodeAt(s.nodes, focusedUnitId, 'unit')
      return unit ? unitMemberLevels(unit, s.nodes).map((level) => level.id) : []
    }),
  )
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 4 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  )

  const resolvedBuildingId = useScene((state) => {
    if (selectedBuildingId) return selectedBuildingId
    const first = nodesOfKind(state.nodes, 'building')[0] as
      | BuildingNode
      | undefined
    return first?.id ?? null
  })

  const levels = useScene(
    useShallow((state) => {
      if (!resolvedBuildingId) return [] as LevelNode[]
      const building = state.nodes[resolvedBuildingId]
      if (building?.type !== 'building') return [] as LevelNode[]
      return building.children
        .map((id) => state.nodes[id])
        .filter((node): node is LevelNode => node?.type === 'level')
        .sort((a, b) => a.level - b.level)
    }),
  )

  const ground = useScene(
    useShallow((state): GroundLineState | null => {
      const seat = resolvedBuildingId ? groundSeat(state.nodes, resolvedBuildingId) : null
      return seat
        ? {
            levelId: seat.levelId,
            seated: seat.seated,
            offset: seat.offset,
          }
        : null
    }),
  )

  const handleSetGround = useCallback((levelId: string) => {
    setGroundFloor(levelId as LevelNode['id'])
  }, [])

  const topIsRoofLevel = useScene((state) => {
    const top = levels.at(-1)
    return top ? servesAsRoofLevel(state.nodes, top) : false
  })

  const handleAddAbove = useCallback(() => {
    if (!resolvedBuildingId) return
    const newLevel = addStoreyOnTop(resolvedBuildingId)
    if (!newLevel) return
    setSelection({ buildingId: resolvedBuildingId, levelId: newLevel.id })
    offerExteriorWallCopy(newLevel.id)
  }, [resolvedBuildingId, setSelection])

  const handleAddBelow = useCallback(() => {
    if (!resolvedBuildingId) return
    const newLevel = addStoreyBelow(resolvedBuildingId)
    setSelection({ buildingId: resolvedBuildingId, levelId: newLevel.id })
    offerExteriorWallCopy(newLevel.id)
  }, [resolvedBuildingId, setSelection])

  const handleInsertBetween = useCallback(
    (lower: LevelNode) => {
      if (!resolvedBuildingId) return

      const newLevelNumber = lower.level + 1
      const newLevel = LevelNode.parse({
        level: newLevelNumber,
        height: DEFAULT_LEVEL_HEIGHT,
        children: [],
        parentId: resolvedBuildingId,
      })
      // One undo step: undoing the floor also moves the levels above back down.
      applyNodeChanges({
        create: [{ node: newLevel, parentId: resolvedBuildingId }],
        update: levels
          .filter((l) => l.level >= newLevelNumber)
          .map((l) => ({ id: l.id as AnyNodeId, data: { level: l.level + 1 } as Partial<AnyNode> })),
      })
      setSelection({ buildingId: resolvedBuildingId, levelId: newLevel.id })
      offerExteriorWallCopy(newLevel.id, lower.id)
    },
    [resolvedBuildingId, levels, applyNodeChanges, setSelection],
  )

  const handleConfirmDelete = useCallback(() => {
    if (!deletingLevel) return
    deleteLevelWithFallbackSelection(deletingLevel.id)
    setDeletingLevel(null)
  }, [deletingLevel])

  const handleDuplicateLevel = useCallback(
    (level: LevelNode, preset: LevelDuplicatePreset = 'everything') => {
      const duplicate = buildLevelDuplicateCreateOps({
        nodes: useScene.getState().nodes,
        level,
        levels,
        preset,
      })
      if ('kind' in duplicate) {
        useFloorplanMode.getState().showNotice(roofRefusalWords(duplicate))
        return
      }
      const { createOps, newLevelId, updateOps } = duplicate

      if (!commitOrSay(() => applyNodeChanges({ create: createOps, update: updateOps }))) return

      setSelection({
        buildingId: resolvedBuildingId ?? undefined,
        levelId: newLevelId as LevelNode['id'],
      })
    },
    [applyNodeChanges, levels, resolvedBuildingId, setSelection],
  )

  const handlePasteToLevel = useCallback((level: LevelNode) => {
    void pasteSelectionAndPickUp(level.id)
  }, [])

  const tall = levels.length >= 10
  const collapsed = (tall || isMobile) && !(expanded ?? !isMobile)
  const query = tall ? filter.trim().toLocaleLowerCase(locale) : ''
  const currentIndex = levels.findIndex((level) => level.id === levelId)
  const current = levels[currentIndex]
  const activeRow = useRef<HTMLDivElement>(null)
  // A floor picked on the canvas or added by a command must not stay hidden by an old filter.
  useEffect(() => setFilter(''), [levelId])
  useEffect(() => {
    if (current?.id && !collapsed && !query) activeRow.current?.scrollIntoView({ block: 'nearest' })
  }, [current?.id, collapsed, query])

  const handleDragStart = useCallback((event: DragStartEvent) => {
    setDraggingLevelId(String(event.active.id))
  }, [])

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setDraggingLevelId(null)

      const { active, over } = event
      if (query || !over || active.id === over.id) return

      const visualLevels = [...levels].reverse()
      const oldIndex = visualLevels.findIndex((level) => level.id === active.id)
      const newIndex = visualLevels.findIndex((level) => level.id === over.id)
      if (oldIndex === -1 || newIndex === -1) return

      const reorderedVisualLevels = arrayMove(visualLevels, oldIndex, newIndex)
      const levelNumbersDescending = levels.map((level) => level.level).sort((a, b) => b - a)
      // The roof level stays above every storey: a drop putting it under one it stood over is refused.
      const floors = new Map(
        reorderedVisualLevels.map((level, index) => [level.id, levelNumbersDescending[index]!]),
      )
      if (roofLevelOrderBreach(useScene.getState().nodes, floors)) return

      const updates = reorderedVisualLevels
        .map((level, index) => ({
          id: level.id as AnyNodeId,
          nextLevel: levelNumbersDescending[index],
          data: { level: levelNumbersDescending[index] } as Partial<AnyNode>,
        }))
        .filter(({ id, nextLevel }) => {
          const currentLevel = levels.find((level) => level.id === id)
          return currentLevel?.level !== nextLevel
        })
        .map(({ id, data }) => ({ id, data }))

      if (updates.length > 0) {
        updateNodes(updates)
      }
    },
    [levels, query, updateNodes],
  )

  const handleDragCancel = useCallback(() => {
    setDraggingLevelId(null)
  }, [])

  if (levels.length === 0) return null

  const reversedLevels = [...levels].reverse()
  // An exact floor number keeps “00” from matching heights like “200m”.
  const floorNumber = /^-?\d+$/.test(query) ? Number(query) : null
  const visibleLevels = query
    ? reversedLevels.filter((level) =>
        floorNumber !== null
          ? level.level === floorNumber
          : localizedLevelName(level, i18n, locale).toLocaleLowerCase(locale).includes(query),
      )
    : collapsed
      ? [current ?? levels.find(({ level }) => level === 0) ?? levels[0]!]
      : reversedLevels
  // Only the complete stack registers draggable and droppable rows.
  const Row = query ? LevelRow : SortableLevelRow
  const selectLevel = (level: LevelNode) => {
    navigateToLevel(level.id, { buildingId: resolvedBuildingId })
    setFilter('')
    if (isMobile) setExpanded(false)
  }

  const addButtonClass =
    'absolute left-1/2 z-10 flex h-4 w-4 -translate-x-1/2 items-center justify-center rounded-full bg-background text-dim-foreground shadow-card ring-1 ring-border transition-colors hover:text-foreground dark:bg-selected'
  const addAbove = topIsRoofLevel
    ? i18n._({
        id: 'editor.floatingLevelSelector.addAFloorUnderTheRoof',
        message: 'Add a floor under the roof',
      })
    : i18n._({ id: 'editor.floatingLevelSelector.addLevelAbove', message: 'Add level above' })
  const addBelow = i18n._({
    id: 'editor.floatingLevelSelector.addLevelBelow',
    message: 'Add level below',
  })
  const filterLabel = i18n._({
    id: 'editor.floatingLevelSelector.filter',
    message: 'Filter floors…',
  })

  return (
    <>
      {/* Leave the bottom dock (24px inset + 34px high) and both edge buttons clear. */}
      <div
        className={cn(
          'pointer-events-auto absolute left-3 z-20 flex max-w-[calc(100%-1.5rem)] flex-col items-start text-foreground',
          isMobile ? 'top-14 max-h-[calc(100%-9rem)]' : 'top-3 max-h-[calc(100%-6.5rem)]',
          tall && 'w-72',
        )}
        data-surface="level-selector"
      >
        <div
          className={cn(
            'relative flex min-h-0 w-full min-w-40 flex-col p-1',
            tall && collapsed ? 'rounded-full' : 'rounded-[12px]',
            FLOATING_SURFACE,
          )}
        >
          {!tall && !collapsed && !draggingLevelId && (
            <>
              <button
                className={cn(addButtonClass, 'top-0 -translate-y-1/2')}
                data-guide-target="level-add"
                onClick={handleAddAbove}
                title={addAbove}
                type="button"
              >
                <Plus className="h-2.5 w-2.5" />
              </button>
              <button
                className={cn(addButtonClass, 'bottom-0 translate-y-1/2')}
                onClick={handleAddBelow}
                title={addBelow}
                type="button"
              >
                <Plus className="h-2.5 w-2.5" />
              </button>
            </>
          )}
          {tall && (
            <div className="flex h-7 shrink-0 items-center gap-1 pl-2">
              {collapsed && current ? (
                <>
                  <span
                    className="min-w-0 flex-1 truncate font-medium text-xs"
                    title={localizedLevelName(current, i18n, locale)}
                  >
                    {localizedLevelName(current, i18n, locale)}
                  </span>
                  <CollapsedHeight level={current} />
                  <button
                    className={levelAction}
                    disabled={currentIndex === 0}
                    onClick={() => selectLevel(levels[currentIndex - 1]!)}
                    title={i18n._({
                      id: 'editor.floatingLevelSelector.floorBelow',
                      message: 'Floor below',
                    })}
                    type="button"
                  >
                    <ArrowDown className="size-3.5" />
                  </button>
                  <button
                    className={levelAction}
                    disabled={currentIndex === levels.length - 1}
                    onClick={() => selectLevel(levels[currentIndex + 1]!)}
                    title={i18n._({
                      id: 'editor.floatingLevelSelector.floorAbove',
                      message: 'Floor above',
                    })}
                    type="button"
                  >
                    <ArrowUp className="size-3.5" />
                  </button>
                </>
              ) : (
                <>
                  <span className="font-medium text-xs">
                    {i18n._({ id: 'editor.floatingLevelSelector.levels', message: 'Levels' })}
                  </span>
                  <span className="mr-auto rounded-full bg-foreground/8 px-1.5 font-mono text-[10.5px] text-muted-foreground tabular-nums">
                    {levels.length}
                  </span>
                  {!collapsed && !query && (
                    <>
                      <button
                        className={levelAction}
                        data-guide-target="level-add"
                        disabled={!!draggingLevelId}
                        onClick={handleAddAbove}
                        title={addAbove}
                        type="button"
                      >
                        <Plus className="size-3" />
                        <ArrowUp className="size-3" />
                      </button>
                      <button
                        className={levelAction}
                        disabled={!!draggingLevelId}
                        onClick={handleAddBelow}
                        title={addBelow}
                        type="button"
                      >
                        <Plus className="size-3" />
                        <ArrowDown className="size-3" />
                      </button>
                      <span className="h-3.5 w-px bg-border" />
                    </>
                  )}
                </>
              )}
              <button
                aria-expanded={!collapsed}
                className={levelAction}
                disabled={!!draggingLevelId}
                onClick={() => {
                  setFilter('')
                  setExpanded(collapsed)
                }}
                title={
                  collapsed
                    ? i18n._({
                        id: 'editor.floatingLevelSelector.expand',
                        message: 'Expand levels',
                      })
                    : i18n._({
                        id: 'editor.floatingLevelSelector.collapse',
                        message: 'Collapse levels',
                      })
                }
                type="button"
              >
                {collapsed ? <ChevronDown className="size-4" /> : <ChevronUp className="size-4" />}
              </button>
            </div>
          )}
          {tall && !collapsed && (
            <label className="mx-1 my-1.5 flex h-7 shrink-0 items-center gap-1.5 rounded-lg bg-foreground/5 px-2 text-muted-foreground focus-within:ring-1 focus-within:ring-primary/50">
              <Search className="size-3.5 shrink-0" />
              <input
                aria-label={filterLabel}
                className="min-w-0 flex-1 bg-transparent text-foreground text-xs outline-none placeholder:text-muted-foreground"
                disabled={!!draggingLevelId}
                onInput={(event) => setFilter(event.currentTarget.value)}
                onKeyDown={(event) => {
                  event.stopPropagation()
                  if (event.key === 'Escape') setFilter('')
                  if (
                    event.key === 'Enter' &&
                    !event.nativeEvent.isComposing &&
                    query &&
                    visibleLevels[0]
                  ) {
                    event.preventDefault()
                    selectLevel(visibleLevels[0])
                  }
                }}
                placeholder={filterLabel}
                type="search"
                value={filter}
              />
            </label>
          )}
          {!(tall && collapsed) && (
            <DndContext
              collisionDetection={closestCenter}
              onDragCancel={handleDragCancel}
              onDragEnd={handleDragEnd}
              onDragStart={handleDragStart}
              sensors={sensors}
            >
              <SortableContext items={reversedLevels} strategy={verticalListSortingStrategy}>
                <div className="flex min-h-0 scroll-py-1 flex-col gap-0.5 overflow-y-auto overscroll-contain">
                  {visibleLevels.length === 0 && (
                    <span className="px-2 py-3 text-center text-muted-foreground text-xs">
                      {i18n._({
                        id: 'editor.floatingLevelSelector.noMatches',
                        message: 'No matching floors',
                      })}
                    </span>
                  )}
                  {visibleLevels.map((level, i) => {
                    const isSelected = level.id === levelId
                    const below = visibleLevels[i + 1]
                    return (
                      <Fragment key={level.id}>
                        <div
                          className="group/floor relative shrink-0"
                          data-guide-target={
                            collapsed || level.level === 0 ? 'level-ground' : undefined
                          }
                          ref={isSelected ? activeRow : undefined}
                        >
                          <Row
                            isSelected={isSelected}
                            level={level}
                            unitDotColor={
                              focusedUnitColor && focusedUnitLevelIds.includes(level.id)
                                ? focusedUnitColor
                                : undefined
                            }
                            onDuplicate={(preset) => handleDuplicateLevel(level, preset)}
                            onPaste={() => handlePasteToLevel(level)}
                            isGround={ground?.levelId === level.id && ground.seated}
                            onRequestDelete={() => setDeletingLevel(level)}
                            onSetGround={() => handleSetGround(level.id)}
                            onSelect={() => (collapsed ? setExpanded(true) : selectLevel(level))}
                          />
                          {!query && below && !draggingLevelId && (
                            <button
                              className={cn(
                                addButtonClass,
                                'pointer-events-none bottom-0 left-2.5 translate-y-1/2 opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/floor:pointer-events-auto group-hover/floor:opacity-100',
                              )}
                              onClick={() => handleInsertBetween(below)}
                              title={i18n._({
                                id: 'editor.floatingLevelSelector.insertLevelHere',
                                message: 'Insert level here',
                              })}
                              type="button"
                            >
                              <Plus className="h-2.5 w-2.5" />
                            </button>
                          )}
                        </div>
                        {ground?.levelId === level.id && !draggingLevelId && !collapsed && (
                          <GroundLine ground={ground} onSeat={() => handleSetGround(level.id)} />
                        )}
                      </Fragment>
                    )
                  })}
                </div>
              </SortableContext>
            </DndContext>
          )}
        </div>
        <UnitFocusChip />
        <LevelWallCopyPrompt />
      </div>

      {/* Delete confirmation dialog */}
      <Dialog onOpenChange={(open) => !open && setDeletingLevel(null)} open={!!deletingLevel}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{i18n._({ id: 'editor.floatingLevelSelector.deleteLevel', message: 'Delete level' })}</DialogTitle>
            <DialogDescription>
              {messageWithSlot(
                i18n,
                /* i18n */ {
                  id: 'editor.floatingLevelSelector.deleteLevelConfirm',
                  message:
                    'Are you sure you want to delete {levelName}? All walls, floors, and objects on this level will be permanently removed.',
                },
                'levelName',
                <strong>{deletingLevel ? localizedLevelName(deletingLevel, i18n, locale) : ''}</strong>,
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button
              className="rounded-full border border-border px-4 py-2 text-sm transition-colors hover:bg-accent"
              onClick={() => setDeletingLevel(null)}
              type="button"
            >
              {i18n._({ id: 'editor.floatingLevelSelector.cancel', message: 'Cancel' })}
            </button>
            <button
              className="rounded-full bg-red-600 px-4 py-2 text-sm text-white transition-colors hover:bg-red-700"
              onClick={handleConfirmDelete}
              type="button"
            >
              {i18n._({ id: 'editor.floatingLevelSelector.delete', message: 'Delete' })}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
