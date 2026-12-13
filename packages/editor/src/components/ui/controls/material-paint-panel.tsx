'use client'

import {
  getSceneMaterialIdFromRef,
  type MessageDescriptor,
  type SceneMaterialId,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  CircleHelp,
  Eraser,
  Focus,
  Info,
  Layers,
  MousePointerClick,
  PaintBucket,
  Pipette,
  Plus,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { type ActivePaintMaterial, describeActivePaintMaterial } from '../../../lib/material-paint'
import { useMaterialPaintPanelModel } from '../../../lib/material-paint-panel-model'
import { MaterialSwatchFill } from './material-swatch-fill'
import {
  PAINT_ISOLATION_VIEWS,
  type PaintIsolationView,
  usePaintIsolation,
} from '../../../lib/paint-isolation'
import {
  type PaintMode,
  type PaintRegionMode,
  usePaintRegionMode,
} from '../../../lib/paint-region-mode'
import { cn } from '../../../lib/utils'
import useEditor, { armMaterialPaint } from '../../../store/use-editor'
import { Button } from '@pascal-app/viewer/ui'
import {
  nodeDisplayLabel,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@pascal-app/viewer/ui'
import { MaterialPicker } from './material-picker'
import { PaintModePreviewRow } from './paint-mode-preview'
import { SceneMaterialList } from './scene-material-list'
import { SegmentedControl } from './segmented-control'

/**
 * Material picker for paint mode. Embedders render this wherever paint controls
 * belong (the community editor places it in the Build sidebar while paint mode
 * is active). It fills its container's height and lays out as bands: the tool
 * (paint, erase, pick) and, while painting, how much of a surface a click
 * covers; the material in hand; a single scrolling catalog grid; and a fixed
 * scene-material footer (always visible, with a `+` to add a custom material).
 */
export type MaterialPaintPanelProps = {
  /** When provided, the catalog grid leads with a "New material" tile that invokes it. */
  onCreateMaterialRequest?: () => void
}

type PaintTool = 'paint' | 'erase' | 'pick'

const TOOLS: {
  value: PaintTool
  label: MessageDescriptor
  icon: typeof PaintBucket
  hint: MessageDescriptor
}[] = [
  {
    value: 'paint',
    label: /* i18n */ { id: 'editor.paint.tool.paint', message: 'Paint' },
    icon: PaintBucket,
    hint: /* i18n */ { id: 'editor.paint.tool.paintHint', message: 'Apply the chosen material' },
  },
  {
    value: 'erase',
    label: /* i18n */ { id: 'editor.paint.tool.erase', message: 'Erase' },
    icon: Eraser,
    hint: /* i18n */ { id: 'editor.paint.tool.eraseHint', message: 'Remove paint from a surface' },
  },
  {
    value: 'pick',
    label: /* i18n */ { id: 'editor.paint.tool.pick', message: 'Pick' },
    icon: Pipette,
    hint: /* i18n */ { id: 'editor.paint.tool.pickHint', message: 'Take a material from a surface (or hold Alt / Option)' },
  },
]

/** A wall outline with the part a click paints filled in. */
function AreaGlyph({ area }: { area: PaintRegionMode }) {
  return (
    <svg aria-hidden="true" className="h-6 w-9" fill="none" viewBox="0 0 36 24">
      <rect
        fill={area === 'surface' ? 'currentColor' : 'none'}
        fillOpacity={0.3}
        height="22"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.25"
        width="34"
        x="1"
        y="1"
      />
      {area === 'rectangle' ? (
        <rect
          fill="currentColor"
          fillOpacity={0.3}
          height="11"
          stroke="currentColor"
          strokeDasharray="2.5 1.5"
          strokeWidth="1.25"
          width="15"
          x="8"
          y="6"
        />
      ) : null}
      {area === 'polygon' ? (
        <path
          d="M7 18 L11 5 L26 7.5 L29 18 Z"
          fill="currentColor"
          fillOpacity={0.3}
          stroke="currentColor"
          strokeLinejoin="round"
          strokeWidth="1.25"
        />
      ) : null}
    </svg>
  )
}

const AREAS: { value: PaintRegionMode; label: MessageDescriptor; hint: MessageDescriptor }[] = [
  {
    value: 'surface',
    label: /* i18n */ { id: 'editor.paint.area.whole', message: 'Whole' },
    hint: /* i18n */ { id: 'editor.paint.area.wholeHint', message: 'Click a wall, floor or ceiling to paint all of it.' },
  },
  {
    value: 'rectangle',
    label: /* i18n */ { id: 'editor.paint.area.rectangle', message: 'Rectangle' },
    hint: /* i18n */ { id: 'editor.paint.area.rectangleHint', message: 'Press on a wall, floor or ceiling and drag to the opposite corner.' },
  },
  {
    value: 'polygon',
    label: /* i18n */ { id: 'editor.paint.area.shape', message: 'Shape' },
    hint: /* i18n */ { id: 'editor.paint.area.shapeHint', message: 'Click the corners of a shape on a floor or ceiling.' },
  },
]

const TOOL_NOTES: Record<'erase' | 'pick', MessageDescriptor> = {
  erase: /* i18n */ { id: 'editor.paint.note.erase', message: 'Click a painted part of a wall, floor or ceiling to remove it, or a painted surface to reset it to its default.' },
  pick: /* i18n */ { id: 'editor.paint.note.pick', message: 'Click any surface to paint with its material. Hold Alt / Option while painting to pick without switching.' },
}

/** A row of choices in one tray, like the segmented control: the chosen one lifts. */
function ChoiceGroup({ children }: { children: ReactNode }) {
  return <div className="flex gap-0.5 rounded-[12px] bg-raised p-0.5">{children}</div>
}

function ChoiceButton({
  selected,
  onClick,
  label,
  children,
  tooltip,
}: {
  selected: boolean
  onClick: () => void
  label: string
  children: ReactNode
  tooltip: string
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          aria-pressed={selected}
          className={cn(
            'flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-[10px] px-1 pt-2 pb-1.5 font-medium text-[11px] transition-[background-color,color,box-shadow] duration-200',
            selected
              ? 'bg-selected text-foreground shadow-selected'
              : 'text-muted-foreground hover:bg-foreground/5 hover:text-foreground',
          )}
          onClick={onClick}
          type="button"
        >
          {children}
          <span className="max-w-full truncate">{label}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <div className="px-1 font-medium text-[11px] text-dim-foreground">{children}</div>
}

/** One line of guidance under a control: what the next click does. */
function Hint({ children, ...rest }: { children: ReactNode } & Record<`data-${string}`, unknown>) {
  return (
    <p
      className="flex items-start gap-1.5 px-1 text-[11.5px] text-muted-foreground leading-snug"
      {...rest}
    >
      <Info className="mt-px size-3.5 shrink-0 opacity-70" />
      <span>{children}</span>
    </p>
  )
}

/**
 * First the tool — paint, erase or pick — then, only while painting, how much
 * of a surface a click covers. The rows show a choice only while paint mode is
 * on; any pick turns it on, so nothing here needs a colour first.
 */
function PaintModeControl() {
  const i18n = usePascalI18n()
  const painting = useEditor((s) => s.mode === 'material-paint')
  const mode = usePaintRegionMode((s) => s.mode)
  const drawMode = usePaintRegionMode((s) => s.drawMode)
  const awaitingIsolation = usePaintIsolation((s) => s.enabled && s.targetId === null)
  const select = (next: PaintMode) => {
    if (painting) usePaintRegionMode.getState().setMode(next)
    else armMaterialPaint(undefined, next)
  }
  // While isolated painting waits for its object the area rests on Whole and
  // comes back after (`syncPaintAreaWithIsolation`); the area row hides meanwhile.
  const tool: PaintTool | null = !painting
    ? null
    : mode === 'erase' || mode === 'pick'
      ? mode
      : 'paint'
  const area = painting && tool === 'paint' ? (mode as PaintRegionMode) : null
  // Before paint mode is on, the area row still shows where a click would start.
  const showAreas = (tool === null || tool === 'paint') && !awaitingIsolation
  const hint = AREAS.find((option) => option.value === (area ?? drawMode))?.hint

  return (
    <div
      className="shrink-0 space-y-3 pb-3"
      data-paint-mode={painting ? mode : 'off'}
      // A clicked option must not keep focus: the next shortcut (V) would light
      // its focus ring and it would read as still chosen after paint mode ends.
      onPointerUp={(event) => (event.target as HTMLElement).closest('button')?.blur()}
    >
      <div className="space-y-1.5">
        <SectionLabel>
          {i18n._({ id: 'editor.paint.toolLabel', message: 'Tool' })}
        </SectionLabel>
        <ChoiceGroup>
          {TOOLS.map(({ value, label, icon: Icon, hint: tooltip }) => (
            <ChoiceButton
              key={value}
              label={i18n._(label)}
              onClick={() => select(value === 'paint' ? drawMode : value)}
              selected={tool === value}
              tooltip={i18n._(tooltip)}
            >
              <Icon className="size-[18px]" strokeWidth={1.75} />
            </ChoiceButton>
          ))}
        </ChoiceGroup>
      </div>

      {showAreas ? (
        <div className="space-y-1.5">
          <SectionLabel>
            {i18n._({ id: 'editor.paint.areaLabel', message: 'Paint area' })}
          </SectionLabel>
          <ChoiceGroup>
            {AREAS.map(({ value, label, hint: tooltip }) => (
              <ChoiceButton
                key={value}
                label={i18n._(label)}
                onClick={() => select(value)}
                selected={area === value}
                tooltip={i18n._(tooltip)}
              >
                <AreaGlyph area={value} />
              </ChoiceButton>
            ))}
          </ChoiceGroup>
          {hint ? <Hint>{i18n._(hint)}</Hint> : null}
        </div>
      ) : tool === 'erase' || tool === 'pick' ? (
        <Hint data-paint-erase-note={tool === 'erase' || undefined}>{i18n._(TOOL_NOTES[tool])}</Hint>
      ) : null}
    </div>
  )
}

const VIEW_LABELS: Record<PaintIsolationView, MessageDescriptor> = {
  front: /* i18n */ { id: 'editor.paint.view.front', message: 'Front' },
  back: /* i18n */ { id: 'editor.paint.view.back', message: 'Back' },
  left: /* i18n */ { id: 'editor.paint.view.left', message: 'Left' },
  right: /* i18n */ { id: 'editor.paint.view.right', message: 'Right' },
  top: /* i18n */ { id: 'editor.paint.view.top', message: 'Top' },
}

const VIEW_TOOLTIPS: Record<PaintIsolationView, MessageDescriptor> = {
  front: /* i18n */ { id: 'editor.paint.view.frontTooltip', message: 'Look at its front' },
  back: /* i18n */ { id: 'editor.paint.view.backTooltip', message: 'Look at its back' },
  left: /* i18n */ { id: 'editor.paint.view.leftTooltip', message: 'Look at its left' },
  right: /* i18n */ { id: 'editor.paint.view.rightTooltip', message: 'Look at its right' },
  top: /* i18n */ { id: 'editor.paint.view.topTooltip', message: 'Look at its top' },
}

const VIEW_AGAIN_TOOLTIPS: Record<PaintIsolationView, MessageDescriptor> = {
  front: /* i18n */ { id: 'editor.paint.view.frontAgainTooltip', message: 'Look at its front again' },
  back: /* i18n */ { id: 'editor.paint.view.backAgainTooltip', message: 'Look at its back again' },
  left: /* i18n */ { id: 'editor.paint.view.leftAgainTooltip', message: 'Look at its left again' },
  right: /* i18n */ { id: 'editor.paint.view.rightAgainTooltip', message: 'Look at its right again' },
  top: /* i18n */ { id: 'editor.paint.view.topAgainTooltip', message: 'Look at its top again' },
}

/** Where the camera stands, seen from above: the object, and an arrow from the side it looks at. */
const VIEW_ARROWS: Record<Exclude<PaintIsolationView, 'top'>, string> = {
  front: 'M12 21.5V16.5M9.5 18.5L12 16L14.5 18.5',
  back: 'M12 2.5V7.5M9.5 5.5L12 8L14.5 5.5',
  left: 'M2.5 12H7.5M5.5 9.5L8 12L5.5 14.5',
  right: 'M21.5 12H16.5M18.5 9.5L16 12L18.5 14.5',
}

function ViewGlyph({ view }: { view: PaintIsolationView }) {
  return (
    <svg
      aria-hidden="true"
      className="size-[18px]"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.5"
      viewBox="0 0 24 24"
    >
      <rect
        fill={view === 'top' ? 'currentColor' : 'none'}
        fillOpacity={0.25}
        height="8"
        rx="1.5"
        width="8"
        x="8"
        y="8"
      />
      {view === 'top' ? (
        <circle cx="12" cy="12" fill="currentColor" r="1.5" stroke="none" />
      ) : (
        <path d={VIEW_ARROWS[view]} />
      )}
    </svg>
  )
}

/**
 * Regular painting works in the scene as it is. Isolated painting takes one
 * object out of it: the next click picks the object, everything else hides,
 * and the view buttons look square-on at its own sides. Escape lets the
 * object go (the camera returns to where it was).
 */
function IsolationControl() {
  const i18n = usePascalI18n()
  const painting = useEditor((s) => s.mode === 'material-paint')
  const enabled = usePaintIsolation((s) => s.enabled)
  const targetId = usePaintIsolation((s) => s.targetId)
  const view = usePaintIsolation((s) => s.view)
  const targetLabel = useScene((s) => {
    const node = targetId ? s.nodes[targetId] : undefined
    return node ? nodeDisplayLabel(node) : null
  })

  const choose = (next: 'regular' | 'isolated') => {
    usePaintIsolation.getState().setEnabled(next === 'isolated')
    if (next === 'isolated' && !painting)
      armMaterialPaint(undefined, usePaintRegionMode.getState().drawMode)
  }

  return (
    <div
      className="shrink-0 space-y-2 pb-3"
      data-paint-isolation={enabled ? (targetId ? 'isolated' : 'picking') : 'off'}
      onPointerUp={(event) => (event.target as HTMLElement).closest('button')?.blur()}
    >
      <PaintModePreviewRow className="flex items-center gap-1.5">
        {(hover) => (
          <>
            <SegmentedControl
              className="flex-1"
              onChange={choose}
              options={[
                {
                  value: 'regular',
                  label: (
                    <span className="inline-flex items-center gap-1.5" {...hover(['regular'])}>
                      <Layers className="size-3.5" />
                      {i18n._({ id: 'editor.paint.regularPainting', message: 'Regular painting' })}
                    </span>
                  ),
                },
                {
                  value: 'isolated',
                  label: (
                    <span className="inline-flex items-center gap-1.5" {...hover(['isolated'])}>
                      <Focus className="size-3.5" />
                      {i18n._({ id: 'editor.paint.isolatedPainting', message: 'Isolated painting' })}
                    </span>
                  ),
                },
              ]}
              value={enabled ? 'isolated' : 'regular'}
            />
            <button
              aria-label={i18n._({
                id: 'editor.paint.isolationHelp',
                message: 'How the two ways to paint differ',
              })}
              className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-raised hover:text-foreground"
              type="button"
              {...hover(['regular', 'isolated'])}
            >
              <CircleHelp className="size-4" />
            </button>
          </>
        )}
      </PaintModePreviewRow>

      {enabled && !targetId ? (
        <div className="flex items-center gap-2.5 rounded-[12px] border border-border border-dashed px-2.5 py-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-raised">
            <MousePointerClick className="size-4 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <div className="font-medium text-[12px]">
              {i18n._({ id: 'editor.paint.clickAnObject', message: 'Click an object' })}
            </div>
            <div className="text-[11px] text-muted-foreground leading-snug">
              {i18n._({
                id: 'editor.paint.clickAnObjectHint',
                message: "It's shown on its own, square to the camera.",
              })}
            </div>
          </div>
        </div>
      ) : null}

      {enabled && targetId ? (
        <div className="space-y-2 rounded-[14px] bg-raised/60 p-1.5">
          <div className="flex items-center gap-2 pl-1">
            <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/15">
              <Focus className="size-3.5 text-primary" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium text-[12.5px]">{targetLabel ?? i18n._({ id: 'editor.paint.object', message: 'Object' })}
              </div>
              <div className="text-[10.5px] text-muted-foreground">
                {i18n._({ id: 'editor.paint.isolatedEscToLeave', message: 'Isolated · Esc to leave' })}
              </div>
            </div>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  className="h-7 rounded-full px-3 text-[11.5px]"
                  onClick={() => usePaintIsolation.getState().setTarget(null)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {i18n._({ id: 'editor.paint.changeObject', message: 'Change' })}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {i18n._({ id: 'editor.paint.pickAnotherObject', message: 'Pick another object' })}
              </TooltipContent>
            </Tooltip>
          </div>
          <div className="flex gap-0.5 rounded-[11px] bg-background/40 p-0.5">
            {PAINT_ISOLATION_VIEWS.map((value) => (
              <ChoiceButton
                key={value}
                label={i18n._(VIEW_LABELS[value])}
                onClick={() => usePaintIsolation.getState().setView(value)}
                selected={view === value}
                tooltip={i18n._(
                  value === view ? VIEW_AGAIN_TOOLTIPS[value] : VIEW_TOOLTIPS[value],
                )}
              >
                <ViewGlyph view={value} />
              </ChoiceButton>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** The material a paint click applies: a swatch, its name and where it comes from. */
function ActiveMaterialCard({ material }: { material: ActivePaintMaterial | null }) {
  const i18n = usePascalI18n()
  const sceneId = getSceneMaterialIdFromRef(material?.materialPreset)
  const sceneMaterial = useScene((s) =>
    sceneId ? s.materials[sceneId as SceneMaterialId] : undefined,
  )
  const { swatch, name, source } = describeActivePaintMaterial(material, sceneMaterial)

  return (
    <div
      className="mb-3 flex shrink-0 items-center gap-2.5 rounded-[14px] bg-raised/60 p-1.5 pr-3"
      data-paint-active-material
    >
      <div
        className={cn(
          'size-10 shrink-0 rounded-[10px] bg-background/60',
          !swatch && 'border border-border border-dashed',
        )}
      >
        {swatch ? (
          <MaterialSwatchFill className="size-full rounded-full" swatch={swatch} />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[10.5px] text-muted-foreground">
          {i18n._({ id: 'editor.paint.paintingWith', message: 'Painting with' })}
        </div>
        <div className="truncate font-medium text-[12.5px]">{name}</div>
      </div>
      <span className="shrink-0 rounded-full bg-background/60 px-2 py-0.5 text-[10.5px] text-muted-foreground">
        {source}
      </span>
    </div>
  )
}

export function MaterialPaintPanel({ onCreateMaterialRequest }: MaterialPaintPanelProps) {
  const i18n = usePascalI18n()
  const painting = useEditor((s) => s.mode === 'material-paint')
  const mode = usePaintRegionMode((s) => s.mode)
  const erasing = painting && mode === 'erase'
  const {
    activePaintMaterial,
    materialCount,
    selectMaterial,
    createCustomMaterial: createMaterial,
  } = useMaterialPaintPanelModel()
  const [autoEditMaterialId, setAutoEditMaterialId] = useState<SceneMaterialId | null>(null)
  const createCustomMaterial = () => setAutoEditMaterialId(createMaterial())

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {/* Fixed: regular or isolated, the tool, then the paint area. */}
      <IsolationControl />
      <PaintModeControl />

      {/* Erasing paints nothing: no swatches to pick from. */}
      {erasing ? null : (
        <>
          <ActiveMaterialCard material={activePaintMaterial} />
          {/* A stable hook for host-app onboarding to point at. Static, and read
              only from outside: nothing here depends on it. */}
          <div className="min-h-0 flex-1" data-guide-target="paint-material">
            <MaterialPicker
              onCreateMaterialRequest={onCreateMaterialRequest}
              onSelectMaterialPreset={selectMaterial}
              selectedMaterialPreset={activePaintMaterial?.materialPreset}
            />
          </div>

          {/* Fixed footer: scene materials, always visible, with a `+` to add one. */}
          <div className="mt-2 shrink-0 space-y-1.5 border-border border-t pt-2">
            <div className="flex items-center justify-between">
              <span className="font-medium text-[11.5px] text-dim-foreground">
                {i18n._({ id: 'editor.paint.sceneMaterials', message: 'Scene materials' })}
              </span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    aria-label={i18n._({ id: 'editor.paint.addMaterial', message: 'Add material' })}
                    onClick={createCustomMaterial}
                    size="icon-sm"
                    type="button"
                    variant="outline"
                  >
                    <Plus />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {i18n._({ id: 'editor.paint.addMaterial', message: 'Add material' })}
                </TooltipContent>
              </Tooltip>
            </div>
            <div className="subtle-scrollbar max-h-56 overflow-y-auto">
              {materialCount > 0 ? (
                <SceneMaterialList autoEditId={autoEditMaterialId} />
              ) : (
                <p className="px-0.5 py-1 text-muted-foreground text-xs">
                  {i18n._({
                    id: 'editor.paint.noCustomMaterials',
                    message: 'No custom materials yet — add one with +.',
                  })}
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
