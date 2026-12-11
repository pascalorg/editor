'use client'

import {
  type AnyNode,
  type AnyNodeId,
  cornerPair,
  fusesAtCorner,
  isAutoFrameDepth,
  openingExteriorFace,
  openingHostFacing,
  resolveHostedOpeningFrameDepth,
  resolveOpeningCasingHost,
  runAsSingleSceneHistoryStep,
  scriptImages,
  useInteractive,
  usePascalI18n,
  useScene,
  type WindowNode,
  type WindowType,
} from '@pascal-app/core'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  cornerPartnerUpdates,
  cornerSideWidth,
  getWindowStyleOverrides,
  SHAPED_WINDOW_TYPES,
  SILLLESS_WINDOW_TYPES,
  unwrapCorner,
  WINDOW_STYLE_CHOICES,
  windowStylesOf,
  windowTakesStyle,
  windowTypeChange,
  wrapCorner,
} from '@pascal-app/core/building'
import {
  ActionButton,
  ActionGroup,
  cn,
  duplicateNodeAndPickUp,
  FinishSwatch,
  PanelSection,
  PanelWrapper,
  SegmentedControl,
  SliderControl,
  ToggleControl,
  triggerSFX,
  useEditor,
  writeWindowChanges,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Copy, FlipHorizontal2, Move, Trash2 } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo } from 'react'
import { AuthoredParams } from '../item/authored-params'
import { constrainCurtainOpening, curtainOpeningLimits } from '../shared/curtain-opening-limits'
import { OpeningCasingSection } from '../shared/opening-casing-section'
import { OpeningDepthPositionControl } from '../shared/opening-depth-position'
import { WINDOW_STYLE_MESSAGES, WINDOW_TYPE_MESSAGES } from '../shared/opening-labels'
import { createOpeningPropertyPreview } from '../shared/opening-property-preview'
import { openingPropertyPreviewHost } from '../shared/opening-property-preview-host'
import { windowTypeOptions } from './type-options'

function isSameWindowValue(current: unknown, next: unknown): boolean {
  if (typeof current === 'number' && typeof next === 'number') {
    return Math.abs(current - next) < 1e-6
  }

  if (Array.isArray(current) && Array.isArray(next)) {
    return (
      current.length === next.length &&
      current.every((value, index) => isSameWindowValue(value, next[index]))
    )
  }

  return Object.is(current, next)
}

function getMaxSharedWindowRadius(width: number, height: number) {
  return Math.max(0, Math.min(width / 2, height / 2))
}

function normalizeWindowCornerRadii(
  radii: [number, number, number, number],
  width: number,
  height: number,
): [number, number, number, number] {
  const next = radii.map((radius) => Math.max(radius, 0)) as [number, number, number, number]
  const scale = Math.min(
    1,
    Math.max(width, 0) / Math.max(next[0] + next[1], 1e-6),
    Math.max(width, 0) / Math.max(next[3] + next[2], 1e-6),
    Math.max(height, 0) / Math.max(next[0] + next[3], 1e-6),
    Math.max(height, 0) / Math.max(next[1] + next[2], 1e-6),
  )

  if (scale >= 1) return next

  return next.map((radius) => radius * scale) as [number, number, number, number]
}

const INCH = 0.0254
const MIN_SHUTTER_WIDTH = 0.15
const MIN_ROLLER_BOX_HEIGHT = 0.12
const MAX_ROLLER_BOX_HEIGHT = 0.35
const DEFAULT_ROLLER_BOX_HEIGHT = 0.18
// What the viewer draws for an inside sill without its own sizes (window-system `addWindowDetails`).
const INSIDE_SILL_DEPTH = 0.06
const INSIDE_SILL_THICKNESS = 0.03
const INSIDE_SILL_OVERHANG = 0.015

// The declared slot defaults (packages/core/src/node-slots/window.ts), shown as "Default". The
// hardware follows the frame until it is painted.
const FRAME_FINISH_DEFAULT = 'library:preset-softwhite'
const SHUTTERS_FINISH_DEFAULT = 'library:preset-charcoal'

// What the viewer draws (window-system `addWindowDetails`): the handle and hinges on these sashes,
// the per-sash grid in these types, neither on a corner window.
const SASH_HARDWARE_TYPES: ReadonlySet<WindowType> = new Set([
  'casement',
  'awning',
  'hopper',
  'tilt-turn',
])
const SASH_GRID_TYPES: ReadonlySet<WindowType> = new Set([
  'casement',
  'sliding',
  'single-hung',
  'double-hung',
  'awning',
  'hopper',
  'tilt-turn',
])

/**
 * Which way a casement or awning sash without `openingDirection` opens today: toward the face it
 * was placed from (window-pose `poseWindowMovingParts`; an awning hinged at the bottom the other
 * way), read against the exterior face.
 */
function legacyOpeningDirection(
  node: WindowNode,
  nodes: Readonly<Record<string, AnyNode>>,
): 'outward' | 'inward' {
  const exterior = (openingExteriorFace(node, nodes) === 'a' ? 1 : -1) * openingHostFacing(node)
  const placed = node.windowType === 'awning' && node.awningDirection === 'down' ? -1 : 1
  return placed * exterior > 0 ? 'outward' : 'inward'
}

/** A small caption over a row, as the door panel's Hinges side. */
function Captioned({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <span className="px-1 font-medium text-[10px] text-muted-foreground/80 uppercase tracking-wider">
        {label}
      </span>
      {children}
    </div>
  )
}

/** The Corner section's pill buttons: a token hover, the press, the keyboard focus ring. */
const CORNER_BUTTON =
  'outline-hidden transition-[background-color,scale] duration-150 hover:bg-foreground/[0.06] focus-visible:outline-2 focus-visible:outline-foreground/50 focus-visible:outline-offset-2 motion-safe:active:scale-[0.96]'

/** A change to one side of a corner window that both share, made on its partner too. */
function syncCornerPartner(windowId: string, updates: Partial<WindowNode>) {
  const scene = useScene.getState()
  const partnerUpdate = cornerPartnerUpdates(scene.nodes, windowId, updates)
  const partnerId = (scene.nodes[windowId as AnyNodeId] as WindowNode | undefined)?.corner
    ?.partnerId
  if (!partnerUpdate || !partnerId) return
  scene.updateNode(partnerId as AnyNodeId, partnerUpdate)
  scene.dirtyNodes.add(partnerId as AnyNodeId)
  const parentId = scene.nodes[partnerId as AnyNodeId]?.parentId
  if (parentId) scene.dirtyNodes.add(parentId as AnyNodeId)
}

export default function WindowPanel() {
  const i18n = usePascalI18n()
  const selectedId = useViewer((s) => s.selection.selectedIds[0])
  const setSelection = useViewer((s) => s.setSelection)
  const deleteNode = useScene((s) => s.deleteNode)
  const setMovingNode = useEditor((s) => s.setMovingNode)
  const preview = useMemo(
    () =>
      selectedId
        ? createOpeningPropertyPreview<WindowNode>(
            selectedId as AnyNodeId,
            openingPropertyPreviewHost,
          )
        : null,
    [selectedId],
  )
  useEffect(() => () => preview?.cancel(), [preview])

  const node = useScene((s) =>
    selectedId ? (s.nodes[selectedId as AnyNode['id']] as WindowNode | undefined) : undefined,
  )
  // The depth the frame renders at: explicit, or the host wall's thickness plus the lip.
  const frameDepth = useScene((s) => (node ? resolveHostedOpeningFrameDepth(node, s.nodes) : 0))
  // Shutters hang where casing can: not on a curtain wall, a dormer or a script's unit; nor on a
  // roof's gable face or a corner window, where the second shutter has no wall beside it.
  const takesShutters = useScene(
    (s) =>
      node?.type === 'window' &&
      !node.roofSegmentId &&
      !node.corner &&
      resolveOpeningCasingHost(node, s.nodes) !== null,
  )
  const imperial = useViewer((s) => s.unit) === 'imperial'

  // Stable handler refs ("Custom panels" in wiki/architecture/node-definitions.md).
  // Without them, the 15+ SliderControls in this panel would loop on drag.
  const handleUpdate = useCallback(
    (updates: Partial<WindowNode>) => {
      if (!selectedId) return
      const liveNode = useScene.getState().nodes[selectedId as AnyNodeId]
      if (liveNode?.type !== 'window') return

      updates = constrainCurtainOpening(liveNode, updates, useScene.getState().nodes)
      const hasChange = Object.entries(updates).some(([key, value]) => {
        const currentValue = liveNode[key as keyof WindowNode]
        return !isSameWindowValue(currentValue, value)
      })
      if (!hasChange) return

      // A corner window's partner follows in the same undo step, so undo never splits the pair.
      runAsSingleSceneHistoryStep(useScene, () => {
        useScene.getState().updateNode(selectedId as AnyNode['id'], updates)
        const scene = useScene.getState()
        scene.dirtyNodes.add(selectedId as AnyNodeId)
        if (liveNode.parentId) scene.dirtyNodes.add(liveNode.parentId as AnyNodeId)
        syncCornerPartner(selectedId, updates)
      })
    },
    [selectedId],
  )

  // A corner window's sides: its partner, and whether this window can wrap its corner. Planned
  // when the window, its wall or its partner changes, not on every scene update.
  const hostWall = useScene((s) =>
    node?.parentId ? s.nodes[node.parentId as AnyNodeId] : undefined,
  )
  const cornerPartner = useScene((s) => {
    const partner = node?.corner ? s.nodes[node.corner.partnerId as AnyNodeId] : undefined
    return partner?.type === 'window' ? (partner as WindowNode) : undefined
  })
  const cornerState = useMemo(() => {
    // Read from the scene below; these only say when to plan again.
    void hostWall
    void cornerPartner
    if (node?.type !== 'window') return 'none'
    const nodes = useScene.getState().nodes
    if (cornerPair(nodes, node)) return 'paired'
    // Within 0.30 m of a corner, not only at it: the window waiting there is adopted, or a partner made.
    try {
      wrapCorner(nodes, node.id)
      return 'wrappable'
    } catch (error) {
      if (isAgentRefusal(error)) return 'none'
      throw error
    }
  }, [node, hostWall, cornerPartner])
  const corner =
    cornerState === 'paired' && cornerPartner
      ? { paired: true as const, partner: cornerPartner }
      : cornerState === 'wrappable'
        ? { paired: false as const }
        : null
  const writeWindows = (updates: Record<string, Partial<WindowNode>>) =>
    writeWindowChanges({ create: null, updates, remove: [] })
  const wrapTheCorner = () => {
    if (!selectedId) return
    try {
      const { create, updates } = wrapCorner(useScene.getState().nodes, selectedId)
      writeWindowChanges({ create, updates, remove: [] })
    } catch (error) {
      // The scene changed since the panel offered it: the window stays as it is.
      if (!isAgentRefusal(error)) throw error
    }
  }
  const setCornerWidth = (windowId: string, width: number) => {
    const update = cornerSideWidth(useScene.getState().nodes, windowId, width)
    if (update) writeWindows({ [windowId]: update })
  }
  const setCornerPost = (post: 'none' | 'post') => {
    if (!(selectedId && corner?.paired && node?.corner)) return
    writeWindows({
      [selectedId]: { corner: { ...node.corner, post } },
      [corner.partner.id]: { corner: { ...corner.partner.corner!, post } },
    })
  }

  const previewWindowUpdate = <K extends keyof WindowNode>(key: K, value: WindowNode[K]) =>
    preview?.preview({ [key]: value } as Partial<WindowNode>)
  // A committed change a corner window shares with its partner (its height, frame, sill) takes the
  // partner along, in the same undo step.
  const commitPreview = (updates: Partial<WindowNode>) =>
    runAsSingleSceneHistoryStep(useScene, () => {
      preview?.commit(updates)
      if (selectedId) syncCornerPartner(selectedId, updates)
    })
  const commitWindowPreview = <K extends keyof WindowNode>(key: K, value: WindowNode[K]) =>
    commitPreview({ [key]: value } as Partial<WindowNode>)

  const handleClose = useCallback(() => {
    setSelection({ selectedIds: [] })
  }, [setSelection])

  const handleFlip = useCallback(() => {
    if (!node) return
    handleUpdate({
      side: node.side === 'front' ? 'back' : 'front',
      rotation: [node.rotation[0], node.rotation[1] + Math.PI, node.rotation[2]],
    })
  }, [node, handleUpdate])

  const handleMove = useCallback(() => {
    if (!node) return
    triggerSFX('sfx:item-pick')
    setMovingNode(node)
    setSelection({ selectedIds: [] })
  }, [node, setMovingNode, setSelection])

  const handleDelete = useCallback(() => {
    if (!(selectedId && node)) return
    triggerSFX('sfx:item-delete')
    deleteNode(selectedId as AnyNode['id'])
    if (node.parentId) useScene.getState().dirtyNodes.add(node.parentId as AnyNodeId)
    setSelection({ selectedIds: [] })
  }, [selectedId, node, deleteNode, setSelection])

  const handleDuplicate = useCallback(() => {
    if (node) duplicateNodeAndPickUp(node)
  }, [node])

  if (!(node && node.type === 'window' && selectedId)) return null

  const limits = curtainOpeningLimits(node, useScene.getState().nodes)
  const numCols = node.columnRatios.length
  const numRows = node.rowRatios.length

  const colSum = node.columnRatios.reduce((a, b) => a + b, 0)
  const rowSum = node.rowRatios.reduce((a, b) => a + b, 0)
  const normCols = node.columnRatios.map((r) => r / colSum)
  const normRows = node.rowRatios.map((r) => r / rowSum)
  const isOpening = node.openingKind === 'opening'
  // Built from a script: its params replace the parametric frame's fields, as on an authored item.
  const scripted = Boolean(node.source)
  const openingShape = node.openingShape ?? 'rectangle'
  const windowShape =
    openingShape === 'arch' || openingShape === 'rounded' ? openingShape : 'rectangle'
  const openingRadiusMode = node.openingRadiusMode ?? 'all'
  const openingCornerRadii = node.openingCornerRadii ?? [0.15, 0.15, 0.15, 0.15]
  const cornerRadius = node.cornerRadius ?? 0.15
  const archHeight = node.archHeight ?? 0.35
  const openingRevealRadius = node.openingRevealRadius ?? 0.025
  const maxRoundedRadius = Math.max(0.01, getMaxSharedWindowRadius(node.width, node.height))
  const displayedWindowType = node.windowType === 'hopper' ? 'awning' : (node.windowType ?? 'fixed')
  const awningDirection = node.windowType === 'hopper' ? 'down' : (node.awningDirection ?? 'up')
  const windowType = node.windowType ?? 'fixed'
  const isFixedWindow = windowType === 'fixed'
  const isTrackSashWindow =
    windowType === 'sliding' || windowType === 'single-hung' || windowType === 'double-hung'
  const isOperableSashWindow =
    windowType === 'casement' ||
    windowType === 'awning' ||
    windowType === 'hopper' ||
    windowType === 'tilt-turn' ||
    windowType === 'louvered'
  const isOperableWindow = isTrackSashWindow || isOperableSashWindow
  const supportsWindowShape = SHAPED_WINDOW_TYPES.has(node.windowType ?? 'fixed')
  const hasSashHardware = !node.corner && SASH_HARDWARE_TYPES.has(windowType)
  // Curved sashes take no grid: the viewer draws it in rectangular ones only.
  const takesSashGrid =
    !node.corner &&
    SASH_GRID_TYPES.has(windowType) &&
    (openingShape === 'rectangle' || !SHAPED_WINDOW_TYPES.has(windowType))
  const supportsGrid = isFixedWindow || takesSashGrid
  const showGridDivisions = isFixedWindow || node.sashGrid === true
  const supportsSill = !SILLLESS_WINDOW_TYPES.has(node.windowType)
  const showWindowTypeSection = !scripted && !isOpening
  const windowStyles = windowStylesOf(node)
  const showWindowShapeSection = !scripted && !isOpening && supportsWindowShape
  const showOpeningShapeSection = !scripted && isOpening
  const showFrameSection = !scripted && !isOpening
  const showGridSection = !scripted && !isOpening && supportsGrid
  const showStyleSection = !scripted && !isOpening && windowTakesStyle(node.windowType)
  const showSillSection = !scripted && !isOpening && supportsSill
  const showHardwareSection = !scripted && !isOpening && hasSashHardware
  const showShuttersSection = !scripted && !isOpening && takesShutters
  const shutters = node.shutters ?? 'none'
  const rollerShutter = node.rollerShutter ?? 'none'
  // One shutter per side shares the window's width; a single shutter covers all of it.
  const shutterWidth =
    node.shutterWidth ?? ((node.shutterSides ?? 'both') === 'both' ? node.width / 2 : node.width)
  const maxShutterWidth = Math.max(node.width, MIN_SHUTTER_WIDTH)
  const toShownLength = (meters: number) => (imperial ? meters / INCH : meters)
  const showOperationSection = !scripted && !isOpening && isOperableWindow
  const showAwningDirectionSection = !scripted && !isOpening && displayedWindowType === 'awning'
  const showCasementSection = !scripted && !isOpening && windowType === 'casement'
  const showTiltTurnSection = !scripted && !isOpening && windowType === 'tilt-turn'
  // Casement and awning sashes open outward or inward; a saved window without the field keeps the
  // way it opens today, toward the face it was placed from.
  const showOpensRow =
    !scripted && !isOpening && (windowType === 'casement' || windowType === 'awning')
  const openingDirection =
    node.openingDirection ?? legacyOpeningDirection(node, useScene.getState().nodes)
  const showFlipSide = !isOpening
  const operationLabel = isTrackSashWindow
    ? windowType === 'sliding'
      ? i18n._({ id: 'node.window.operation.slide', message: 'Slide' })
      : i18n._({ id: 'node.window.operation.raise', message: 'Raise' })
    : windowType === 'tilt-turn'
      ? i18n._(WINDOW_TYPE_MESSAGES['tilt-turn'])
      : windowType === 'casement'
        ? i18n._({ id: 'node.window.operation.swing', message: 'Swing' })
        : windowType === 'louvered'
          ? i18n._({ id: 'node.window.operation.slats', message: 'Slats' })
          : i18n._({ id: 'node.window.operation.tilt', message: 'Tilt' })

  const setOperationState = (value: number) => {
    useInteractive.getState().cancelWindowAnimation(node.id, 'operationState')
    useInteractive.getState().removeWindowOpenState(node.id, 'operationState')
    handleUpdate({ operationState: Math.max(0, Math.min(1, value)) })
  }

  const setShutterState = (field: 'shutterOpen' | 'rollerShutterOpen', value: number) => {
    const interactive = useInteractive.getState()
    interactive.cancelWindowAnimation(node.id, field)
    interactive.removeWindowOpenState(node.id, field)
    interactive.removeMechanismPart(node.id, 'shutters')
    handleUpdate({ [field]: Math.max(0, Math.min(100, value)) / 100 })
  }

  const getDimensionUpdates = (updates: Partial<Pick<WindowNode, 'width' | 'height'>>) => {
    const nextWidth = updates.width ?? node.width
    const nextHeight = updates.height ?? node.height
    const nextUpdates: Partial<WindowNode> = { ...updates }

    if (openingShape === 'rounded') {
      if (openingRadiusMode === 'individual') {
        const nextRadii = normalizeWindowCornerRadii(
          openingCornerRadii as [number, number, number, number],
          nextWidth,
          nextHeight,
        )
        nextUpdates.openingCornerRadii = nextRadii
      } else {
        const nextRadius = Math.min(
          Math.max(cornerRadius, 0),
          getMaxSharedWindowRadius(nextWidth, nextHeight),
        )
        nextUpdates.cornerRadius = nextRadius
      }
    }

    if (openingShape === 'arch') {
      const nextArchHeight = Math.min(Math.max(archHeight, 0.05), Math.max(nextHeight, 0.05))
      nextUpdates.archHeight = nextArchHeight
    }

    return nextUpdates
  }

  const setOpeningCornerRadius = (index: number, value: number, commit = false) => {
    const next = [...openingCornerRadii] as [number, number, number, number]
    next[index] = value
    if (commit) {
      commitWindowPreview('openingCornerRadii', next)
    } else {
      previewWindowUpdate('openingCornerRadii', next)
    }
  }

  const setColumnRatio = (index: number, newVal: number) => {
    const clamped = Math.max(0.05, Math.min(0.95, newVal))
    const neighborIdx = index < numCols - 1 ? index + 1 : index - 1
    const delta = clamped - normCols[index]!
    const neighborVal = Math.max(0.05, normCols[neighborIdx]! - delta)
    const newRatios = normCols.map((v, i) => {
      if (i === index) return clamped
      if (i === neighborIdx) return neighborVal
      return v
    })
    handleUpdate({ columnRatios: newRatios })
  }

  const setRowRatio = (index: number, newVal: number) => {
    const clamped = Math.max(0.05, Math.min(0.95, newVal))
    const neighborIdx = index < numRows - 1 ? index + 1 : index - 1
    const delta = clamped - normRows[index]!
    const neighborVal = Math.max(0.05, normRows[neighborIdx]! - delta)
    const newRatios = normRows.map((v, i) => {
      if (i === index) return clamped
      if (i === neighborIdx) return neighborVal
      return v
    })
    handleUpdate({ rowRatios: newRatios })
  }

  return (
    <PanelWrapper
      icon={scriptImages(node)?.thumbnail ?? '/icons/window.webp'}
      onClose={handleClose}
      title={node.name || i18n._({ id: 'node.window.panel.window', message: 'Window' })}
      width={320}
    >
      {!scripted && (
        <PanelSection title={i18n._({ id: 'node.window.panel.type', message: 'Type' })}>
          <SegmentedControl
            onChange={(value) =>
              handleUpdate({
                openingKind: value as WindowNode['openingKind'],
                ...(value === 'opening'
                  ? {
                      openingShape,
                      openingRadiusMode,
                      openingCornerRadii,
                      cornerRadius,
                      archHeight,
                      openingRevealRadius,
                    }
                  : {}),
              })
            }
            options={[
              {
                value: 'window',
                label: i18n._({ id: 'node.window.panel.window', message: 'Window' }),
              },
              {
                value: 'opening',
                label: i18n._({ id: 'node.window.panel.opening', message: 'Opening' }),
              },
            ]}
            value={node.openingKind ?? 'window'}
          />
        </PanelSection>
      )}

      {showWindowTypeSection && (
        <PanelSection
          title={i18n._({ id: 'node.window.panel.windowType', message: 'Window type' })}
        >
          <div className="grid grid-cols-2 gap-2 px-1 pt-1">
            {windowTypeOptions.map((option) => {
              const isSelected = displayedWindowType === option.value
              return (
                <button
                  className={cn(
                    'flex min-h-12 items-center rounded-lg border px-3 py-2.5 text-left text-xs transition-colors',
                    isSelected
                      ? 'border-orange-400/60 bg-orange-400/10 text-foreground'
                      : 'border-border/50 bg-black/4 dark:bg-[#2C2C2E] text-muted-foreground hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground',
                  )}
                  key={option.value}
                  onClick={() =>
                    handleUpdate({
                      ...windowTypeChange(node, option.value),
                      ...(option.value === 'awning' ? { awningDirection } : {}),
                    })
                  }
                  type="button"
                >
                  <span className="truncate font-medium">
                    {i18n._(WINDOW_TYPE_MESSAGES[option.value])}
                  </span>
                </button>
              )
            })}
          </div>
        </PanelSection>
      )}

      {showStyleSection && (
        <PanelSection title={i18n._({ id: 'node.window.panel.style', message: 'Style' })}>
          <div className="grid grid-cols-2 gap-2 px-1 pt-1">
            {WINDOW_STYLE_CHOICES.map((style) => (
              <button
                aria-pressed={windowStyles.includes(style)}
                className={cn(
                  'flex min-h-10 items-center rounded-lg border px-3 py-2 text-left text-xs transition-colors',
                  windowStyles.includes(style)
                    ? 'border-orange-400/60 bg-orange-400/10 text-foreground'
                    : 'border-border/50 bg-black/4 dark:bg-[#2C2C2E] text-muted-foreground hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground',
                )}
                key={style}
                onClick={() => handleUpdate(getWindowStyleOverrides(style))}
                type="button"
              >
                <span className="truncate font-medium">{i18n._(WINDOW_STYLE_MESSAGES[style])}</span>
              </button>
            ))}
          </div>
          {!windowStyles.length && (
            <p className="px-1 pt-2 text-muted-foreground text-xs">
              {i18n._({
                id: 'node.window.panel.customThePanesMatchNoStyle',
                message: 'Custom: the panes match no style.',
              })}
            </p>
          )}
        </PanelSection>
      )}

      {!scripted && (
        <PanelSection title={i18n._({ id: 'node.window.panel.dimensions', message: 'Dimensions' })}>
          {limits && (
            <p className="text-[11px] text-muted-foreground">
              {i18n._({
                id: 'node.window.panel.sizeIsLimitedToTheWall',
                message: 'Size is limited to the wall, including clearance for the opening frame.',
              })}
            </p>
          )}
          {!corner?.paired && (
            <SliderControl
              label={i18n._({ id: 'node.window.panel.width', message: 'Width' })}
              max={limits?.width}
              min={0.01}
              onChange={(v) => preview?.preview(getDimensionUpdates({ width: v }))}
              onCommit={(v) => preview?.commit(getDimensionUpdates({ width: v }))}
              onCancel={() => preview?.cancel()}
              previewWhileTyping
              precision={2}
              restoreOnCommit={false}
              step={0.01}
              unit="m"
              value={node.width}
            />
          )}
          <SliderControl
            label={i18n._({ id: 'node.window.panel.height', message: 'Height' })}
            max={limits?.height}
            min={0.01}
            onChange={(v) => preview?.preview(getDimensionUpdates({ height: v }))}
            onCommit={(v) => commitPreview(getDimensionUpdates({ height: v }))}
            onCancel={() => preview?.cancel()}
            previewWhileTyping
            precision={2}
            restoreOnCommit={false}
            step={0.01}
            unit="m"
            value={node.height}
          />
        </PanelSection>
      )}

      <PanelSection title={i18n._({ id: 'node.window.panel.position', message: 'Position' })}>
        {!corner?.paired && (
          <SliderControl
            label={
              <>
                X
                <sub className="ml-[1px] text-[11px] opacity-70">
                  {i18n._({ id: 'node.window.panel.pos', message: 'pos' })}
                </sub>
              </>
            }
            onChange={(v) => handleUpdate({ position: [v, node.position[1], node.position[2]] })}
            precision={2}
            step={0.1}
            unit="m"
            value={node.position[0]}
          />
        )}
        <SliderControl
          label={
            <>
              Y
              <sub className="ml-[1px] text-[11px] opacity-70">
                {i18n._({ id: 'node.window.panel.pos', message: 'pos' })}
              </sub>
            </>
          }
          onChange={(v) => handleUpdate({ position: [node.position[0], v, node.position[2]] })}
          precision={2}
          step={0.1}
          unit="m"
          value={node.position[1]}
        />
        {showFlipSide && (
          <div className="px-1 pt-2 pb-1">
            <ActionButton
              className="w-full"
              icon={<FlipHorizontal2 className="h-4 w-4" />}
              label={i18n._({ id: 'node.window.panel.flipSide', message: 'Flip side' })}
              onClick={handleFlip}
            />
          </div>
        )}
      </PanelSection>

      {scripted && <AuthoredParams node={node} />}

      {showGridSection && (
        <PanelSection title={i18n._({ id: 'node.window.panel.grid', message: 'Grid' })}>
          {!isFixedWindow && (
            <ToggleControl
              checked={node.sashGrid === true}
              label={i18n._({
                id: 'node.window.panel.divideEachSash',
                message: 'Divide each sash',
              })}
              onChange={(checked) => handleUpdate({ sashGrid: checked })}
            />
          )}
          {showGridDivisions && (
            <>
              <SliderControl
                label={i18n._({ id: 'node.window.panel.columns', message: 'Columns' })}
                max={8}
                min={1}
                onChange={(v) => {
                  const n = Math.max(1, Math.min(8, Math.round(v)))
                  handleUpdate({ columnRatios: Array(n).fill(1 / n) })
                }}
                precision={0}
                step={1}
                value={numCols}
              />
              <SliderControl
                label={i18n._({ id: 'node.window.panel.rows', message: 'Rows' })}
                max={8}
                min={1}
                onChange={(v) => {
                  const n = Math.max(1, Math.min(8, Math.round(v)))
                  handleUpdate({ rowRatios: Array(n).fill(1 / n) })
                }}
                precision={0}
                step={1}
                value={numRows}
              />

              {numCols > 1 && (
                <div className="mt-2 flex flex-col gap-1">
                  <div className="mb-1 px-1 font-medium text-[10px] text-muted-foreground/80 uppercase tracking-wider">
                    {i18n._({ id: 'node.window.panel.colWidths', message: 'Column widths' })}
                  </div>
                  {normCols.map((ratio, i) => (
                    <SliderControl
                      key={`c-${i}`}
                      label={`C${i + 1}`}
                      max={95}
                      min={5}
                      onChange={(v) => setColumnRatio(i, v / 100)}
                      precision={1}
                      step={1}
                      unit="%"
                      value={Math.round(ratio * 100 * 10) / 10}
                    />
                  ))}
                  <div className="mt-1 border-border/50 border-t pt-1">
                    <SliderControl
                      label={i18n._({ id: 'node.window.panel.divider', message: 'Divider' })}
                      max={0.1}
                      min={0.005}
                      onChange={(v) => handleUpdate({ columnDividerThickness: v })}
                      precision={3}
                      step={0.01}
                      unit="m"
                      value={node.columnDividerThickness ?? 0.03}
                    />
                  </div>
                </div>
              )}

              {numRows > 1 && (
                <div className="mt-2 flex flex-col gap-1">
                  <div className="mb-1 px-1 font-medium text-[10px] text-muted-foreground/80 uppercase tracking-wider">
                    {i18n._({ id: 'node.window.panel.rowHeights', message: 'Row heights' })}
                  </div>
                  {normRows.map((ratio, i) => (
                    <SliderControl
                      key={`r-${i}`}
                      label={`R${i + 1}`}
                      max={95}
                      min={5}
                      onChange={(v) => setRowRatio(i, v / 100)}
                      precision={1}
                      step={1}
                      unit="%"
                      value={Math.round(ratio * 100 * 10) / 10}
                    />
                  ))}
                  <div className="mt-1 border-border/50 border-t pt-1">
                    <SliderControl
                      label={i18n._({ id: 'node.window.panel.divider', message: 'Divider' })}
                      max={0.1}
                      min={0.005}
                      onChange={(v) => handleUpdate({ rowDividerThickness: v })}
                      precision={3}
                      step={0.01}
                      unit="m"
                      value={node.rowDividerThickness ?? 0.03}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </PanelSection>
      )}

      {corner && (
        <PanelSection title={i18n._({ id: 'node.window.panel.corner', message: 'Corner' })}>
          {corner.paired ? (
            <div className="flex flex-col gap-2 px-1 pb-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">
                  {corner.partner.name
                    ? i18n._({
                        id: 'node.window.panel.wrapsTheCornerWithNamed',
                        message: 'Wraps the corner with {partner}',
                        values: { partner: corner.partner.name },
                      })
                    : i18n._({
                        id: 'node.window.panel.wrapsTheCornerWithPartner',
                        message: 'Wraps the corner with its partner',
                      })}
                </span>
                <button
                  className={cn(
                    'rounded-full border border-border/50 px-3 py-1 text-xs',
                    CORNER_BUTTON,
                  )}
                  onClick={() =>
                    selectedId && writeWindows(unwrapCorner(useScene.getState().nodes, selectedId))
                  }
                  type="button"
                >
                  {i18n._({ id: 'node.window.panel.unwrap', message: 'Unwrap' })}
                </button>
              </div>
              <SliderControl
                label={i18n._({ id: 'node.window.panel.thisSide', message: 'This side' })}
                min={0.1}
                onChange={(v) => selectedId && setCornerWidth(selectedId, v)}
                precision={2}
                step={0.05}
                unit="m"
                value={node.width}
              />
              <SliderControl
                label={i18n._({ id: 'node.window.panel.otherSide', message: 'Other side' })}
                min={0.1}
                onChange={(v) => setCornerWidth(corner.partner.id, v)}
                precision={2}
                step={0.05}
                unit="m"
                value={corner.partner.width}
              />
              {/* Only a fixed window's glass fuses; the other types' frames meet at the corner. */}
              {fusesAtCorner(node) && (
                <SegmentedControl
                  onChange={setCornerPost}
                  options={[
                    {
                      label: i18n._({ id: 'node.window.panel.fusedGlass', message: 'Fused glass' }),
                      value: 'none',
                    },
                    {
                      label: i18n._({ id: 'node.window.panel.cornerPost', message: 'Corner post' }),
                      value: 'post',
                    },
                  ]}
                  value={node.corner?.post ?? 'none'}
                />
              )}
            </div>
          ) : (
            <div className="px-1 pb-1">
              <button
                className={cn(
                  'w-full rounded-full border border-border/50 px-3 py-2 text-xs',
                  CORNER_BUTTON,
                )}
                onClick={wrapTheCorner}
                type="button"
              >
                {i18n._({ id: 'node.window.panel.wrapTheCorner', message: 'Wrap the corner' })}
              </button>
            </div>
          )}
        </PanelSection>
      )}

      {showWindowShapeSection && (
        <PanelSection title={i18n._({ id: 'node.window.panel.topShape', message: 'Top shape' })}>
          <SegmentedControl
            onChange={(value) =>
              handleUpdate({
                openingShape: value as WindowNode['openingShape'],
                ...(value === 'rounded'
                  ? {
                      openingRadiusMode,
                      openingCornerRadii,
                      cornerRadius: Math.min(cornerRadius, maxRoundedRadius),
                      openingRevealRadius,
                      sill: false,
                    }
                  : {}),
                ...(value === 'arch' ? { archHeight } : {}),
              })
            }
            options={[
              {
                value: 'rectangle',
                label: i18n._({ id: 'node.window.panel.rect', message: 'Rect' }),
              },
              {
                value: 'rounded',
                label: i18n._({ id: 'node.window.panel.rounded', message: 'Rounded' }),
              },
              { value: 'arch', label: i18n._({ id: 'node.window.panel.arch', message: 'Arch' }) },
            ]}
            value={windowShape}
          />
          {windowShape === 'rounded' && (
            <div className="mt-2 flex flex-col gap-1">
              <SegmentedControl
                onChange={(value) =>
                  handleUpdate({ openingRadiusMode: value as WindowNode['openingRadiusMode'] })
                }
                options={[
                  { value: 'all', label: i18n._({ id: 'node.window.panel.all', message: 'All' }) },
                  {
                    value: 'individual',
                    label: i18n._({ id: 'node.window.panel.individual', message: 'Individual' }),
                  },
                ]}
                value={openingRadiusMode}
              />
              {openingRadiusMode === 'all' ? (
                <SliderControl
                  label={i18n._({ id: 'node.window.panel.cornerRadius', message: 'Corner radius' })}
                  max={maxRoundedRadius}
                  min={0}
                  onChange={(value) => previewWindowUpdate('cornerRadius', value)}
                  onCommit={(value) => commitWindowPreview('cornerRadius', value)}
                  onCancel={() => preview?.cancel()}
                  previewWhileTyping
                  restoreOnCommit={false}
                  precision={2}
                  step={0.05}
                  unit="m"
                  value={cornerRadius}
                />
              ) : (
                <>
                  {[
                    [i18n._({ id: 'node.cornerRadius.topLeft', message: 'Top left' }), 0],
                    [i18n._({ id: 'node.cornerRadius.topRight', message: 'Top right' }), 1],
                    [i18n._({ id: 'node.cornerRadius.bottomRight', message: 'Bottom right' }), 2],
                    [i18n._({ id: 'node.cornerRadius.bottomLeft', message: 'Bottom left' }), 3],
                  ].map(([label, index]) => (
                    <SliderControl
                      key={label}
                      label={label}
                      max={maxRoundedRadius}
                      min={0}
                      onChange={(value) => setOpeningCornerRadius(index as number, value)}
                      onCommit={(value) => setOpeningCornerRadius(index as number, value, true)}
                      onCancel={() => preview?.cancel()}
                      previewWhileTyping
                      restoreOnCommit={false}
                      precision={2}
                      step={0.05}
                      unit="m"
                      value={openingCornerRadii[index as number] ?? 0}
                    />
                  ))}
                </>
              )}
              <SliderControl
                label={i18n._({ id: 'node.window.panel.revealRadius', message: 'Reveal radius' })}
                max={0.08}
                min={0}
                onChange={(value) => previewWindowUpdate('openingRevealRadius', value)}
                onCommit={(value) => commitWindowPreview('openingRevealRadius', value)}
                onCancel={() => preview?.cancel()}
                previewWhileTyping
                restoreOnCommit={false}
                precision={3}
                step={0.005}
                unit="m"
                value={openingRevealRadius}
              />
            </div>
          )}
          {windowShape === 'arch' && (
            <div className="mt-2 flex flex-col gap-1">
              <SliderControl
                label={i18n._({ id: 'node.window.panel.archHeight', message: 'Arch height' })}
                max={Math.max(0.05, node.height)}
                min={0.05}
                onChange={(value) => previewWindowUpdate('archHeight', value)}
                onCommit={(value) => commitWindowPreview('archHeight', value)}
                onCancel={() => preview?.cancel()}
                previewWhileTyping
                precision={2}
                restoreOnCommit={false}
                step={0.05}
                unit="m"
                value={archHeight}
              />
            </div>
          )}
        </PanelSection>
      )}

      {showOpeningShapeSection && (
        <PanelSection
          title={i18n._({ id: 'node.window.panel.openingShape', message: 'Opening shape' })}
        >
          <SegmentedControl
            onChange={(value) =>
              handleUpdate({ openingShape: value as WindowNode['openingShape'] })
            }
            options={[
              {
                value: 'rectangle',
                label: i18n._({ id: 'node.window.panel.rect', message: 'Rect' }),
              },
              {
                value: 'rounded',
                label: i18n._({ id: 'node.window.panel.rounded', message: 'Rounded' }),
              },
              { value: 'arch', label: i18n._({ id: 'node.window.panel.arch', message: 'Arch' }) },
            ]}
            value={openingShape}
          />
          {openingShape === 'rounded' && (
            <div className="mt-2 flex flex-col gap-1">
              <SegmentedControl
                onChange={(value) =>
                  handleUpdate({ openingRadiusMode: value as WindowNode['openingRadiusMode'] })
                }
                options={[
                  { value: 'all', label: i18n._({ id: 'node.window.panel.all', message: 'All' }) },
                  {
                    value: 'individual',
                    label: i18n._({ id: 'node.window.panel.individual', message: 'Individual' }),
                  },
                ]}
                value={openingRadiusMode}
              />
              {openingRadiusMode === 'all' ? (
                <SliderControl
                  label={i18n._({ id: 'node.window.panel.cornerRadius', message: 'Corner radius' })}
                  max={maxRoundedRadius}
                  min={0}
                  onChange={(value) => previewWindowUpdate('cornerRadius', value)}
                  onCommit={(value) => commitWindowPreview('cornerRadius', value)}
                  onCancel={() => preview?.cancel()}
                  previewWhileTyping
                  restoreOnCommit={false}
                  precision={2}
                  step={0.05}
                  unit="m"
                  value={cornerRadius}
                />
              ) : (
                <>
                  {[
                    [i18n._({ id: 'node.cornerRadius.topLeft', message: 'Top left' }), 0],
                    [i18n._({ id: 'node.cornerRadius.topRight', message: 'Top right' }), 1],
                    [i18n._({ id: 'node.cornerRadius.bottomRight', message: 'Bottom right' }), 2],
                    [i18n._({ id: 'node.cornerRadius.bottomLeft', message: 'Bottom left' }), 3],
                  ].map(([label, index]) => (
                    <SliderControl
                      key={label}
                      label={label}
                      max={maxRoundedRadius}
                      min={0}
                      onChange={(value) => setOpeningCornerRadius(index as number, value)}
                      onCommit={(value) => setOpeningCornerRadius(index as number, value, true)}
                      onCancel={() => preview?.cancel()}
                      previewWhileTyping
                      restoreOnCommit={false}
                      precision={2}
                      step={0.05}
                      unit="m"
                      value={openingCornerRadii[index as number] ?? 0}
                    />
                  ))}
                </>
              )}
              <SliderControl
                label={i18n._({ id: 'node.window.panel.revealRadius', message: 'Reveal radius' })}
                max={0.08}
                min={0}
                onChange={(value) => previewWindowUpdate('openingRevealRadius', value)}
                onCommit={(value) => commitWindowPreview('openingRevealRadius', value)}
                onCancel={() => preview?.cancel()}
                previewWhileTyping
                restoreOnCommit={false}
                precision={3}
                step={0.005}
                unit="m"
                value={openingRevealRadius}
              />
            </div>
          )}
          {openingShape === 'arch' && (
            <div className="mt-2 flex flex-col gap-1">
              <SliderControl
                label={i18n._({ id: 'node.window.panel.archHeight', message: 'Arch height' })}
                max={Math.max(0.05, node.height)}
                min={0.05}
                onChange={(value) => previewWindowUpdate('archHeight', value)}
                onCommit={(value) => commitWindowPreview('archHeight', value)}
                onCancel={() => preview?.cancel()}
                previewWhileTyping
                precision={2}
                restoreOnCommit={false}
                step={0.05}
                unit="m"
                value={archHeight}
              />
            </div>
          )}
        </PanelSection>
      )}

      {(showOperationSection || showAwningDirectionSection || showCasementSection) && (
        <PanelSection title={operationLabel}>
          <div className="flex flex-col gap-2">
            {showAwningDirectionSection && (
              <div>
                <SegmentedControl
                  onChange={(value) =>
                    handleUpdate({
                      windowType: 'awning',
                      awningDirection: value as WindowNode['awningDirection'],
                    })
                  }
                  options={[
                    { value: 'up', label: i18n._({ id: 'node.window.panel.up', message: 'Up' }) },
                    {
                      value: 'down',
                      label: i18n._({ id: 'node.window.panel.down', message: 'Down' }),
                    },
                  ]}
                  value={awningDirection}
                />
              </div>
            )}
            {showCasementSection && (
              <div className="space-y-2">
                <SegmentedControl
                  onChange={(value) =>
                    handleUpdate({ casementStyle: value as WindowNode['casementStyle'] })
                  }
                  options={[
                    {
                      value: 'single',
                      label: i18n._({ id: 'node.window.panel.single', message: 'Single' }),
                    },
                    {
                      value: 'french',
                      label: i18n._({ id: 'node.window.panel.french', message: 'French' }),
                    },
                  ]}
                  value={node.casementStyle ?? 'single'}
                />
                {(node.casementStyle ?? 'single') === 'single' && (
                  <SegmentedControl
                    onChange={(value) =>
                      handleUpdate({ hingesSide: value as WindowNode['hingesSide'] })
                    }
                    options={[
                      {
                        value: 'left',
                        label: i18n._({ id: 'node.window.panel.left', message: 'Left' }),
                      },
                      {
                        value: 'right',
                        label: i18n._({ id: 'node.window.panel.right', message: 'Right' }),
                      },
                    ]}
                    value={node.hingesSide ?? 'left'}
                  />
                )}
              </div>
            )}
            {showTiltTurnSection && (
              <>
                <Captioned
                  label={i18n._({ id: 'node.window.panel.tiltTurnMode', message: 'Mode' })}
                >
                  <SegmentedControl
                    onChange={(value) => handleUpdate({ tiltTurnMode: value })}
                    options={[
                      {
                        value: 'tilt',
                        label: i18n._({ id: 'node.window.panel.tiltTurnTilt', message: 'Tilt' }),
                      },
                      {
                        value: 'turn',
                        label: i18n._({ id: 'node.window.panel.tiltTurnTurn', message: 'Turn' }),
                      },
                    ]}
                    value={node.tiltTurnMode ?? 'tilt'}
                  />
                </Captioned>
                {node.tiltTurnMode === 'turn' && (
                  <Captioned
                    label={i18n._({ id: 'node.window.panel.hingesSide', message: 'Hinges side' })}
                  >
                    <SegmentedControl
                      onChange={(value) => handleUpdate({ hingesSide: value })}
                      options={[
                        {
                          value: 'left',
                          label: i18n._({ id: 'node.window.panel.left', message: 'Left' }),
                        },
                        {
                          value: 'right',
                          label: i18n._({ id: 'node.window.panel.right', message: 'Right' }),
                        },
                      ]}
                      value={node.hingesSide ?? 'left'}
                    />
                  </Captioned>
                )}
              </>
            )}
            {showOpensRow && (
              <Captioned label={i18n._({ id: 'node.window.panel.opens', message: 'Opens' })}>
                <SegmentedControl
                  onChange={(value) => handleUpdate({ openingDirection: value })}
                  options={[
                    {
                      value: 'outward',
                      label: i18n._({ id: 'node.window.panel.outward', message: 'Outward' }),
                    },
                    {
                      value: 'inward',
                      label: i18n._({ id: 'node.window.panel.inward', message: 'Inward' }),
                    },
                  ]}
                  value={openingDirection}
                />
              </Captioned>
            )}
            {showOperationSection && (
              <div>
                <SliderControl
                  label={
                    showTiltTurnSection
                      ? i18n._({ id: 'node.window.panel.open', message: 'Open' })
                      : operationLabel
                  }
                  max={1}
                  min={0}
                  onChange={setOperationState}
                  precision={2}
                  restoreOnCommit={false}
                  step={0.05}
                  value={Math.round((node.operationState ?? 0) * 100) / 100}
                />
              </div>
            )}
          </div>
        </PanelSection>
      )}

      {showFrameSection && (
        <PanelSection title={i18n._({ id: 'node.window.panel.frame', message: 'Frame' })}>
          <SliderControl
            label={i18n._({ id: 'node.window.panel.thickness', message: 'Thickness' })}
            min={0}
            onChange={(v) => previewWindowUpdate('frameThickness', v)}
            onCommit={(v) => commitWindowPreview('frameThickness', v)}
            onCancel={() => preview?.cancel()}
            previewWhileTyping
            restoreOnCommit={false}
            precision={3}
            step={0.01}
            unit="m"
            value={node.frameThickness}
          />
          <SliderControl
            label={
              isAutoFrameDepth(node)
                ? i18n._({ id: 'node.window.panel.frameDepthAuto', message: 'Depth (auto)' })
                : i18n._({ id: 'node.window.panel.depth', message: 'Depth' })
            }
            min={0}
            onChange={(v) => previewWindowUpdate('frameDepth', v)}
            onCommit={(v) => commitWindowPreview('frameDepth', v)}
            onCancel={() => preview?.cancel()}
            previewWhileTyping
            restoreOnCommit={false}
            precision={3}
            step={0.01}
            unit="m"
            value={frameDepth}
          />
          {!isAutoFrameDepth(node) && (
            <div className="flex items-center justify-between px-2 text-muted-foreground text-xs">
              <span>
                {i18n._({
                  id: 'node.window.panel.autoFollowsTheWall',
                  message: 'Auto follows the wall',
                })}
              </span>
              <button
                className="rounded-full border border-border/50 px-2.5 py-0.5 transition-colors hover:bg-accent"
                onClick={() => handleUpdate({ frameDepth: undefined })}
                type="button"
              >
                {i18n._({ id: 'node.window.panel.auto', message: 'Auto' })}
              </button>
            </div>
          )}
          <OpeningDepthPositionControl node={node} onUpdate={handleUpdate} />
        </PanelSection>
      )}

      {showSillSection && (
        <PanelSection title={i18n._({ id: 'node.window.panel.sill', message: 'Sill' })}>
          <ToggleControl
            checked={node.sill}
            label={i18n._({ id: 'node.window.panel.enableSill', message: 'Enable sill' })}
            onChange={(checked) => handleUpdate({ sill: checked })}
          />
          {node.sill && (
            <div className="mt-1 flex flex-col gap-1">
              <SliderControl
                label={i18n._({ id: 'node.window.panel.depth', message: 'Depth' })}
                min={0}
                onChange={(v) => handleUpdate({ sillDepth: v })}
                precision={3}
                step={0.01}
                unit="m"
                value={node.sillDepth}
              />
              <SliderControl
                label={i18n._({ id: 'node.window.panel.thickness', message: 'Thickness' })}
                min={0}
                onChange={(v) => handleUpdate({ sillThickness: v })}
                precision={3}
                step={0.01}
                unit="m"
                value={node.sillThickness}
              />
              {/* Past the opening on each side. */}
              <SliderControl
                label={i18n._({ id: 'node.window.panel.overhang', message: 'Overhang' })}
                max={0.15}
                min={0}
                onChange={(v) => handleUpdate({ sillOverhang: Math.max(0, Math.min(0.15, v)) })}
                precision={3}
                step={0.005}
                unit="m"
                value={node.sillOverhang ?? node.sillDepth * 0.4}
              />
            </div>
          )}
          <ToggleControl
            checked={node.sillInterior === true}
            label={i18n._({ id: 'node.window.panel.insideSill', message: 'Inside sill' })}
            onChange={(checked) => handleUpdate({ sillInterior: checked })}
          />
          {node.sillInterior === true && (
            <div className="mt-1 flex flex-col gap-1">
              <SliderControl
                label={i18n._({ id: 'node.window.panel.depth', message: 'Depth' })}
                max={0.3}
                min={0.02}
                onChange={(v) =>
                  handleUpdate({ sillInteriorDepth: Math.max(0.02, Math.min(0.3, v)) })
                }
                precision={3}
                step={0.005}
                unit="m"
                value={node.sillInteriorDepth ?? INSIDE_SILL_DEPTH}
              />
              <SliderControl
                label={i18n._({ id: 'node.window.panel.thickness', message: 'Thickness' })}
                max={0.05}
                min={0.015}
                onChange={(v) =>
                  handleUpdate({ sillInteriorThickness: Math.max(0.015, Math.min(0.05, v)) })
                }
                precision={3}
                step={0.005}
                unit="m"
                value={node.sillInteriorThickness ?? INSIDE_SILL_THICKNESS}
              />
              {/* Past the casing's outer edge, or the opening's when the room side is uncased. */}
              <SliderControl
                label={i18n._({ id: 'node.window.panel.overhang', message: 'Overhang' })}
                max={0.15}
                min={0}
                onChange={(v) =>
                  handleUpdate({ sillInteriorOverhang: Math.max(0, Math.min(0.15, v)) })
                }
                precision={3}
                step={0.005}
                unit="m"
                value={node.sillInteriorOverhang ?? INSIDE_SILL_OVERHANG}
              />
            </div>
          )}
          {(node.sill || node.sillInterior === true) && (
            <div className="mt-1 border-border/50 border-t pt-1">
              {/* Both sills share the slot; it follows the frame until painted. */}
              <FinishSwatch
                fallback={node.slots?.frame ?? FRAME_FINISH_DEFAULT}
                label={i18n._({ id: 'node.window.panel.finish', message: 'Finish' })}
                node={node}
                paintRole="sill"
                value={node.slots?.sill}
              />
            </div>
          )}
        </PanelSection>
      )}

      <OpeningCasingSection node={node} onUpdate={handleUpdate} />

      {showShuttersSection && (
        <PanelSection title={i18n._({ id: 'node.window.panel.shutters', message: 'Shutters' })}>
          <SegmentedControl
            onChange={(value) => handleUpdate({ shutters: value })}
            options={[
              {
                value: 'none',
                label: i18n._({ id: 'node.window.panel.shuttersNone', message: 'None' }),
              },
              {
                value: 'louvered',
                label: i18n._({ id: 'node.window.panel.shuttersLouvered', message: 'Louvered' }),
              },
              {
                value: 'panel',
                label: i18n._({ id: 'node.window.panel.shuttersPanel', message: 'Panel' }),
              },
              {
                value: 'board-batten',
                label: i18n._({
                  id: 'node.window.panel.shuttersBoardBatten',
                  message: 'Board and batten',
                }),
              },
            ]}
            value={shutters}
          />
          {shutters !== 'none' && (
            <div className="mt-1 flex flex-col gap-1">
              <Captioned label={i18n._({ id: 'node.window.panel.shutterSides', message: 'Sides' })}>
                <SegmentedControl
                  onChange={(value) => handleUpdate({ shutterSides: value })}
                  options={[
                    {
                      value: 'both',
                      label: i18n._({ id: 'node.window.panel.shutterSidesBoth', message: 'Both' }),
                    },
                    {
                      value: 'left',
                      label: i18n._({ id: 'node.window.panel.left', message: 'Left' }),
                    },
                    {
                      value: 'right',
                      label: i18n._({ id: 'node.window.panel.right', message: 'Right' }),
                    },
                  ]}
                  value={node.shutterSides ?? 'both'}
                />
              </Captioned>
              {/* In inches on an imperial plan, as the casing width: feet would show 1.2 ft. */}
              <SliderControl
                label={i18n._({ id: 'node.window.panel.width', message: 'Width' })}
                max={toShownLength(maxShutterWidth)}
                min={toShownLength(MIN_SHUTTER_WIDTH)}
                onChange={(value) => {
                  const meters = imperial ? value * INCH : value
                  handleUpdate({
                    shutterWidth: Math.min(Math.max(meters, MIN_SHUTTER_WIDTH), maxShutterWidth),
                  })
                }}
                precision={imperial ? 1 : 2}
                step={imperial ? 0.5 : 0.01}
                unit={imperial ? 'in' : 'm'}
                value={toShownLength(shutterWidth)}
              />
              {/* 0 % closed over the window, 100 % flat against the wall. */}
              <SliderControl
                label={i18n._({ id: 'node.window.panel.open', message: 'Open' })}
                max={100}
                min={0}
                onChange={(v) => setShutterState('shutterOpen', v)}
                precision={0}
                restoreOnCommit={false}
                step={5}
                unit="%"
                value={Math.round((node.shutterOpen ?? 1) * 100)}
              />
            </div>
          )}
          <div className="mt-1 flex flex-col gap-1 border-border/50 border-t pt-1">
            <Captioned
              label={i18n._({ id: 'node.window.panel.rollerShutter', message: 'Roller shutter' })}
            >
              <SegmentedControl
                onChange={(value) => handleUpdate({ rollerShutter: value })}
                options={[
                  {
                    value: 'none',
                    label: i18n._({ id: 'node.window.panel.rollerShutterNone', message: 'None' }),
                  },
                  {
                    value: 'box',
                    label: i18n._({ id: 'node.window.panel.rollerShutterBox', message: 'Box' }),
                  },
                  {
                    value: 'concealed',
                    label: i18n._({
                      id: 'node.window.panel.rollerShutterConcealed',
                      message: 'Concealed',
                    }),
                  },
                ]}
                value={rollerShutter}
              />
            </Captioned>
            {rollerShutter === 'box' && (
              <SliderControl
                label={i18n._({
                  id: 'node.window.panel.rollerShutterBoxHeight',
                  message: 'Box height',
                })}
                max={MAX_ROLLER_BOX_HEIGHT}
                min={MIN_ROLLER_BOX_HEIGHT}
                onChange={(value) =>
                  handleUpdate({
                    rollerShutterBoxHeight: Math.min(
                      Math.max(value, MIN_ROLLER_BOX_HEIGHT),
                      MAX_ROLLER_BOX_HEIGHT,
                    ),
                  })
                }
                precision={2}
                step={0.01}
                unit="m"
                value={node.rollerShutterBoxHeight ?? DEFAULT_ROLLER_BOX_HEIGHT}
              />
            )}
            {rollerShutter !== 'none' && (
              <SliderControl
                label={i18n._({ id: 'node.window.panel.open', message: 'Open' })}
                max={100}
                min={0}
                onChange={(v) => setShutterState('rollerShutterOpen', v)}
                precision={0}
                restoreOnCommit={false}
                step={5}
                unit="%"
                value={Math.round((node.rollerShutterOpen ?? 1) * 100)}
              />
            )}
          </div>
          {(shutters !== 'none' || rollerShutter !== 'none') && (
            <div className="mt-1 border-border/50 border-t pt-1">
              {/* The shutters and the roller shutter's box, guides and slats share the slot. */}
              <FinishSwatch
                fallback={SHUTTERS_FINISH_DEFAULT}
                label={i18n._({ id: 'node.window.panel.finish', message: 'Finish' })}
                node={node}
                paintRole="shutters"
                value={node.slots?.shutters}
              />
            </div>
          )}
        </PanelSection>
      )}

      {showHardwareSection && (
        <PanelSection title={i18n._({ id: 'node.window.panel.hardware', message: 'Hardware' })}>
          <ToggleControl
            checked={node.windowHandle !== false}
            label={i18n._({ id: 'node.window.panel.handle', message: 'Handle' })}
            onChange={(checked) => handleUpdate({ windowHandle: checked })}
          />
          <FinishSwatch
            fallback={node.slots?.frame ?? FRAME_FINISH_DEFAULT}
            label={i18n._({ id: 'node.window.panel.finish', message: 'Finish' })}
            node={node}
            paintRole="hardware"
            value={node.slots?.hardware}
          />
        </PanelSection>
      )}

      <PanelSection title={i18n._({ id: 'node.window.panel.actions', message: 'Actions' })}>
        <ActionGroup>
          <ActionButton
            icon={<Move className="h-3.5 w-3.5" />}
            label={i18n._({ id: 'node.window.panel.move', message: 'Move' })}
            onClick={handleMove}
          />
          <ActionButton
            icon={<Copy className="h-3.5 w-3.5" />}
            label={i18n._({ id: 'node.window.panel.duplicate', message: 'Duplicate' })}
            onClick={handleDuplicate}
          />
          <ActionButton
            className="hover:bg-red-500/20"
            icon={<Trash2 className="h-3.5 w-3.5 text-red-600 dark:text-red-400" />}
            label={i18n._({ id: 'node.window.panel.delete', message: 'Delete' })}
            onClick={handleDelete}
          />
        </ActionGroup>
      </PanelSection>
    </PanelWrapper>
  )
}
