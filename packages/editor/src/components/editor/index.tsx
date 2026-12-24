'use client'

import { Icon } from '@iconify/react'
import {
  acquireSceneReadOnlyLease,
  computeSceneBoundsXZ,
  createI18n,
  emitter,
  getCatalogMaterialById,
  getLibraryMaterialIdFromRef,
  getMaterialSwatch,
  getSceneMaterialIdFromRef,
  initSpaceDetectionSync,
  initSpatialGridSync,
  type MessageDescriptor,
  PascalI18nProvider,
  spatialGridManager,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  type HoverStyles,
  InteractiveSystem,
  PERF_OVERLAY_ENABLED,
  recordPerfSample,
  requestViewerFrame,
  SceneEnvironment,
  useViewer,
  Viewer,
  type ViewerBreadcrumbHandler,
  type ViewerImmersiveSession,
  ViewerPresentations,
  type ViewportTelemetryHandler,
} from '@pascal-app/viewer'
import { useViewerUiSounds } from '@pascal-app/viewer/sfx'
import {
  type ActionMenuPlacement,
  ExplodeAssemblies,
  FLOATING_SURFACE,
  ParametricViewerRooms,
  SceneLoader,
  SKY_DOCK_HEIGHT,
  SkyControl,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useIsMobile,
  useViewerFloorDisplay,
  ViewerHoverLabel,
  ViewerSelectionManager,
  ViewerStage,
  type ViewerStageMode,
} from '@pascal-app/viewer/ui'
import {
  type CSSProperties,
  memo,
  Profiler,
  type ProfilerOnRenderCallback,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ViewerOverlay } from '../../components/viewer-overlay'
import { ViewerZoneSystem } from '../../components/viewer-zone-system'
import { useAutoFrame } from '../../hooks/use-auto-frame'
import { type SaveStatus, useAutoSave } from '../../hooks/use-auto-save'
import { useKeyboard } from '../../hooks/use-keyboard'
import { useSaveShortcut } from '../../hooks/use-save-shortcut'
import { useSceneLoader } from '../../hooks/use-scene-loader'
import { type HINT_KEY_NAMES, toolHintKey, toolHintKeyDescriptor } from '../../i18n/node-messages'
import { useCeilingEditSessionOwner } from '../../lib/ceiling-edit-session'
import { showsWholeBuilding, useEditorLevelDisplay } from '../../lib/editor-level-display'
import { isSceneView } from '../../lib/editor-views'
import { initFinishScriptRefresh } from '../../lib/geometry-script/finish-scripts'
import { useGestureLifecycleOwner } from '../../lib/gesture-lifecycle'
import { shouldShowEditingControls } from '../../lib/interaction/overlay-policy'
import {
  createLocalProjectPresentationPersistence,
  type LocalProjectPresentationPersistence,
} from '../../lib/local-project-presentation-persistence'
import { type ActivePaintMaterial, hasActivePaintMaterial } from '../../lib/material-paint'
import { usePaintIsolation } from '../../lib/paint-isolation'
import { usePaintRegionHovering } from '../../lib/paint-region-hover'
import { resetPaintMode, usePaintRegionMode } from '../../lib/paint-region-mode'
import {
  applySceneGraphToEditor,
  applySceneGraphToEditorChunked,
  loadSceneTextFromLocalStorage,
  type SceneGraph,
  writePersistedSelection,
} from '../../lib/scene'
import { disposeSFXBus, initSFXBus } from '../../lib/sfx-bus'
import { useUnitFocusRules } from '../../lib/units'
import { cn } from '../../lib/utils'
import { type CameraHintAction, useCameraHintFocus } from '../../store/use-camera-hint-focus'
import useEditor from '../../store/use-editor'
import useFloorplanMode from '../../store/use-floorplan-mode'
import useInteractionScope from '../../store/use-interaction-scope'
import { useModelDownload } from '../../store/use-model-download'
import useSessionGroups from '../../store/use-session-groups'
import { paneOfView, VIEW_2D, VIEW_3D, type ViewPaneIndex } from '../../store/view-layout'
import { FloorplanDimensionHitsGate } from '../editor-2d/renderers/floorplan-dimension-edit-overlay'
import { PointAskLayer } from '../point-ask/point-ask-layer'
import { CeilingSelectionAffordanceSystem } from '../systems/ceiling/ceiling-selection-affordance-system'
import { CeilingSystem, CeilingTopsSync } from '../systems/ceiling/ceiling-system'
import { RoofEditSystem } from '../systems/roof/roof-edit-system'
import { SelectionAffordanceManager } from '../systems/selection-affordance-manager'
import { StairEditSystem } from '../systems/stair/stair-edit-system'
import { ZoneSystem } from '../systems/zone/zone-system'
import { BoxSelectTool } from '../tools/select/box-select-tool'
import { ToolManager } from '../tools/tool-manager'
import { ActionMenu } from '../ui/action-menu'
import { TOP_MENU_CLEARANCE } from '../ui/action-menu/placement'
import { CommandPalette, type CommandPaletteEmptyAction } from '../ui/command-palette'
import { EditorCommands } from '../ui/command-palette/editor-commands'
import { useSwatchImage } from '../ui/controls/material-swatch-fill'
import { FloatingLevelSelector } from '../ui/floating-level-selector'
import { HelperManager } from '../ui/helpers/helper-manager'
import { DATA_VIEW } from '../ui/opening-data/actions'
import { PanelManager } from '../ui/panels/panel-manager'
import { ErrorBoundary } from '../ui/primitives/error-boundary'
import { useSidebarStore } from '../ui/primitives/sidebar'
import { RightStack } from '../ui/right-stack'
import { AppSidebar } from '../ui/sidebar/app-sidebar'
import type { ExtraPanel } from '../ui/sidebar/icon-rail'
import { SettingsPanel, type SettingsPanelProps } from '../ui/sidebar/panels/settings-panel'
import { SitePanel, type SitePanelProps } from '../ui/sidebar/panels/site-panel'
import { PluginsMenuPanel } from '../ui/sidebar/plugins-menu-panel'
import type { SidebarTab } from '../ui/sidebar/tab-bar'
import { PLUGINS_MANAGER_PANEL_ID, useHostPanels } from '../ui/sidebar/use-plugin-panels'
import { BimLayers, useBimLayers } from './bim-layers'
import { CaptureCameraRig } from './capture-camera-rig'
import { CustomCameraControls } from './custom-camera-controls'
import { DeleteConfirmationDialog } from './delete-confirmation-dialog'
import { EditorLayoutV2 } from './editor-layout-v2'
import { ExportManager } from './export-manager'
import { FenceTangentLines3D } from './fence-tangent-lines-3d'
import { FirstPersonControls, FirstPersonOverlay } from './first-person-controls'
import { FloatingActionMenu } from './floating-action-menu'
import { FloatingBuildingActionMenu } from './floating-building-action-menu'
import { FloorplanModeCoordinator } from './floorplan-mode-coordinator'
import { FloorplanPanel } from './floorplan-panel'
import { FollowPascal } from './follow-pascal'
import { FootprintHeightHandle } from './footprint-height-handle'
import { Grid } from './grid'
import { GroupFloatingActionMenu } from './group-floating-action-menu'
import { GroupRotateHandle } from './group-rotate-handle'
import { GroupSelectionBox3D } from './group-selection-box-3d'
import { EditorHandleHitPriority } from './handles/handle-hit-priority'
import { NodeArrowHandles } from './node-arrow-handles'
import { VisibleInspectionParts } from './open-wall-ends-3d-layer'
import { QuickMeasurementHud } from './quick-measurement-hud'
import { RiserDiagramPanel } from './riser-diagram-panel'
import { RoomLabels3D } from './room-labels'
import { SceneLoadFailure, SceneUpgradeNotice } from './scene-upgrade-notice'
import { SelectionManager } from './selection-manager'
import { SiteEdgeLabels } from './site-edge-labels'
import { SlabHoleHighlights } from './slab-hole-highlights'
import { SnapshotCaptureOverlay } from './snapshot-capture-overlay'
import { EditorThreeContextBridge } from './three-context-bridge'
import { type SnapshotCameraData, ThumbnailGenerator } from './thumbnail-generator'
import { VectorEdgeExtractor } from './vector-edge-extractor'
import { HostView } from './views/host-view'
import { SceneRegion } from './views/scene-region'
import { useActiveViewLayout, useEditorViews } from './views/use-editor-views'
import { leaveUnavailableView } from './views/view-bar'
import { WallMeasurementLabel } from './wall-measurement-label'
import { WallMoveSideHandles } from './wall-move-side-handles'
import { WallOpeningHighlights } from './wall-opening-highlights'
import { WallRegionHandles } from './wall-region-handles'

const CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY = 'editor-camera-controls-hint-dismissed:v1'
const PREVIEW_STAGE_SWITCHER_POSITION =
  'top-28 right-4 left-auto translate-x-0 md:top-4 md:right-auto md:left-1/2 md:-translate-x-1/2'
const DELETE_CURSOR_BADGE_COLOR = '#ef4444'
const DELETE_CURSOR_BADGE_OFFSET_X = 14
const DELETE_CURSOR_BADGE_OFFSET_Y = 14
const PAINT_CURSOR_BADGE_COLOR = '#818cf8'
const PAINT_CURSOR_BADGE_DISABLED_COLOR = '#94a3b8'
// Neutral: erasing paints no colour.
const ERASE_CURSOR_BADGE_COLOR = '#e4e4e7'
const PAINT_CURSOR_BADGE_OFFSET_X = 14
const PAINT_CURSOR_BADGE_OFFSET_Y = 14
const PRESENTATION_PROJECT_NOT_RESTORED = Symbol('presentation-project-not-restored')
const useClientLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
// `aim`: a region sub-mode off what it draws on — the HUD says where to go; no
// forbidden sign, since nothing is refused. `isolate`: isolated painting waits
// for the click that picks its object — any object takes it.
type PaintCursorBadgeState = 'empty' | 'ready' | 'aim' | 'blocked' | 'isolate'
const recordEditorRender: ProfilerOnRenderCallback = (_id, _phase, actualDuration) => {
  if (PERF_OVERLAY_ENABLED) recordPerfSample('react-render', actualDuration)
}
const EDITOR_HOVER_STYLES: HoverStyles = {
  default: { visibleColor: 0x00_aa_ff, hiddenColor: 0xf3_ff_47, strength: 5, pulse: true },
  delete: { visibleColor: 0xef_44_44, hiddenColor: 0x99_1b_1b, strength: 6, pulse: false },
  'paint-ready': { visibleColor: 0xf5_9e_0b, hiddenColor: 0xfd_e0_68, strength: 5, pulse: true },
  // Erasing paints nothing: a neutral outline, no paint colour.
  'erase-ready': { visibleColor: 0xe4_e4_e7, hiddenColor: 0xa1_a1_aa, strength: 5, pulse: false },
  // Point and ask: the agent accent, steady (nothing animates a hover), the occluded parts faint.
  point: { visibleColor: 0xa9_9b_ff, hiddenColor: 0x5b_4f_c9, strength: 5, pulse: false },
  'paint-disabled': {
    visibleColor: 0x94_a3_b8,
    hiddenColor: 0x47_55_69,
    strength: 4,
    pulse: false,
  },
}
const EDITOR_DEFAULT_RENDER = { shading: 'solid' } as const

/**
 * Wire up module-level singletons (spatial grid, space detection, SFX) for
 * an Editor mount. Returns a teardown function that detaches the scene-store
 * subscriptions and resets the shared singletons so a subsequent remount —
 * including hot navigation back to the editor in the same tab — starts from
 * a clean slate.
 */
function initializeEditorRuntime(): () => void {
  const unsubscribeSpatialGrid = initSpatialGridSync()
  const unsubscribeSpaceDetection = initSpaceDetectionSync(useScene, useEditor)
  const stopFinishScriptRefresh = initFinishScriptRefresh()
  initSFXBus()

  return () => {
    unsubscribeSpatialGrid()
    unsubscribeSpaceDetection?.()
    stopFinishScriptRefresh()

    spatialGridManager.clear()
    disposeSFXBus()

    const outliner = useViewer.getState().outliner
    outliner.selectedObjects.length = 0
    outliner.hoveredObjects.length = 0
  }
}
export interface EditorProps {
  /** UI locale. Hosts may also call `setLocale` before mounting. */
  locale?: string
  /** Opt-in pixel evidence for regions and optional free-click / note-composer comment mode. */
  pointAsk?: { enrichedRegions?: boolean; freeClick?: boolean; noteComposer?: boolean }
  // Layout version — 'v1' (default) or 'v2' (navbar + two-column)
  layoutVersion?: 'v1' | 'v2'
  // Viewport edge the tool menu docks to (desktop only; mobile stays at the bottom)
  actionMenuPlacement?: ActionMenuPlacement
  /** Host-owned glyph for Point and ask, matching the dock's other tool icons. */
  pointAskIcon?: ReactNode

  // UI slots (v1)
  appMenuButton?: ReactNode
  sidebarTop?: ReactNode

  // UI slots (v2)
  navbarSlot?: ReactNode
  sidebarTabs?: (SidebarTab & { component: React.ComponentType })[]
  /**
   * The tab (one of `sidebarTabs`) shown on desktop in the column beside the
   * side menu whenever no tool panel is open: a tool panel takes its place
   * there, and closing the tool brings it back.
   */
  columnTabId?: string
  /** Listed after the side menu's entries (v2 desktop), e.g. recent chats. */
  sideMenuFooter?: ReactNode
  /**
   * The v2 side menu heading the one Plugins entry joins, e.g. the host's
   * "Project". The project's plugins open from that entry instead of each
   * having its own. Defaults to a Plugins heading of its own.
   */
  pluginsMenuSection?: string
  viewerToolbarLeft?: ReactNode
  viewerToolbarRight?: ReactNode
  /**
   * Full-bleed surface swapped in over the whole stage (v2) — e.g. a builder
   * with its own canvas. The scene stays mounted underneath (no WebGL re-init)
   * and the view bar steps aside. Something to show *beside* the scene is a
   * view instead (`registerEditorHostView`).
   */
  stageOverlay?: ReactNode
  /**
   * Chrome that belongs to the scene (v2), positioned over the 3D and 2D panes
   * with the level selector and tool dock — e.g. a capture bar. Hidden while
   * no scene view is on screen.
   */
  sceneOverlay?: ReactNode
  /** Show each pane's view bar (v2, default true). Off for a host that presents one fixed view. */
  viewBar?: boolean
  /**
   * Docked below the node inspector (v2). Hosts mount the "save as preset"
   * affordance here so it reads as part of the inspector surface and shows
   * only while a node is selected.
   */
  inspectorFooter?: ReactNode
  /**
   * Docked below the multi-selection panel (v2). Hosts mount whole-selection
   * affordances here (e.g. "Save to my catalog"); shows only while more than
   * one node is selected.
   */
  multiSelectionFooter?: ReactNode

  /** Host-owned content mounted inside the editor's React Three Fiber scene. */
  viewerSceneSlot?: ReactNode
  /** Host-owned SVG content mounted in the transformed floor-plan scene. */
  floorplanSceneSlot?: ReactNode

  projectId?: string | null

  // Persistence — defaults to localStorage when omitted
  guardAgainstSceneWipe?: boolean
  onLoad?: () => Promise<SceneGraph | string | null>
  onSaveSerialized?: (
    scene: import('@pascal-app/core/document').SerializedScene,
    options?: { keepalive?: boolean },
  ) => Promise<void>
  onSave?: (scene: SceneGraph, options?: { keepalive?: boolean }) => Promise<void>
  /**
   * Cmd/Ctrl+S. Return true when the host handled the save (the community
   * version checkpoint); anything else falls through to flushing the autosave,
   * so the chord still saves when the host's control isn't mounted.
   */
  onSaveShortcut?: () => boolean | undefined
  onDirty?: () => void
  onSaveStatusChange?: (status: SaveStatus) => void

  // Version preview
  previewScene?: SceneGraph
  isVersionPreviewMode?: boolean

  // Loading indicator (e.g. project fetching in community mode)
  isLoading?: boolean

  /**
   * Replaces the loading surface inside the canvas panes in both layouts.
   * Loading failures always use the editor's error/retry surface.
   * Omit (or pass null) to use the default SceneLoader.
   */
  loadingSlot?: ReactNode

  // Fires when scene loading starts/finishes — lets hosts measure
  // open-to-interactive time without reaching into internal loader state.
  onLoaderChange?: (visible: boolean) => void

  // Thumbnail
  onThumbnailCapture?: (blob: Blob, cameraData: SnapshotCameraData) => void

  /** Viewer diagnostics for the host's error-reporter trail; see `<Viewer onBreadcrumb>`. */
  onViewerBreadcrumb?: ViewerBreadcrumbHandler

  /**
   * Field performance telemetry from the 3D viewport, aggregated: frame pacing
   * while the view moves, input-to-change delay, load time and the device's
   * coarse context. See `<Viewer onTelemetry>`. Nothing is collected without it.
   */
  onViewerTelemetry?: ViewportTelemetryHandler

  /**
   * When true, skip the viewer post-FX pipeline (same as `?disable=postFx`).
   * Hosts use this for a stable local "light preview" without relying only on
   * module-load URL flags or shading toggles.
   */
  disablePostFx?: boolean

  /** Host-provided immersive XR runtime for the main 3D canvas. */
  immersive?: ViewerImmersiveSession

  // Version preview overlays (rendered by host app)
  sidebarOverlay?: ReactNode
  viewerBanner?: ReactNode

  /** Shown in the preview header. */
  projectName?: string | null

  // Panel config (passed through to sidebar panels — v1 only)
  settingsPanelProps?: SettingsPanelProps
  sitePanelProps?: SitePanelProps
  extraSidebarPanels?: ExtraPanel[]

  // Command palette fallback when no commands match
  commandPaletteEmptyAction?: CommandPaletteEmptyAction
}

function EditorSceneCrashFallback() {
  const i18n = usePascalI18n()
  return (
    <div className="fixed inset-0 z-80 flex items-center justify-center bg-background/95 p-4 text-foreground">
      <div className="w-full max-w-md rounded-2xl border border-border/60 bg-background p-6 shadow-xl">
        <h2 className="font-semibold text-lg">
          {i18n._({
            id: 'editor.theEditorSceneFailedToRender',
            message: 'The editor scene failed to render',
          })}
        </h2>
        <p className="mt-2 text-muted-foreground text-sm">
          {i18n._({
            id: 'editor.youCanRetryTheSceneOr',
            message:
              'You can retry the scene or return home without reloading the whole app shell.',
          })}
        </p>
        <div className="mt-4 flex items-center gap-2">
          <button
            className="rounded-md border border-border bg-accent px-3 py-2 font-medium text-sm hover:bg-accent/80"
            onClick={() => window.location.reload()}
            type="button"
          >
            {i18n._({ id: 'editor.reloadEditor', message: 'Reload editor' })}
          </button>
          <a
            className="rounded-md border border-border bg-background px-3 py-2 font-medium text-sm hover:bg-accent/40"
            href="/"
          >
            {i18n._({ id: 'editor.backToHome', message: 'Back to home' })}
          </a>
        </div>
      </div>
    </div>
  )
}

// ── Sidebar slot: in-flow, resizable, collapses to a grab strip ──────────────

function SidebarSlot({ children }: { children: ReactNode }) {
  const i18n = usePascalI18n()
  const width = useSidebarStore((s) => s.width)
  const isCollapsed = useSidebarStore((s) => s.isCollapsed)
  const setIsCollapsed = useSidebarStore((s) => s.setIsCollapsed)
  const setWidth = useSidebarStore((s) => s.setWidth)
  const isDragging = useSidebarStore((s) => s.isDragging)
  const setIsDragging = useSidebarStore((s) => s.setIsDragging)

  const isResizing = useRef(false)
  const isExpanding = useRef(false)

  const handleResizerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      isResizing.current = true
      setIsDragging(true)
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
    },
    [setIsDragging],
  )

  const handleGrabDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault()
      isExpanding.current = true
      setIsDragging(true)
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
    },
    [setIsDragging],
  )

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      if (isResizing.current) {
        setWidth(e.clientX)
      } else if (isExpanding.current && e.clientX > 60) {
        setIsCollapsed(false)
        setWidth(Math.max(240, e.clientX))
      }
    }
    const handlePointerUp = () => {
      isResizing.current = false
      isExpanding.current = false
      setIsDragging(false)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
    }
  }, [setWidth, setIsCollapsed, setIsDragging])

  return (
    // Outer: no overflow-hidden so the handle can extend into the gap
    <div
      className="relative h-full flex-shrink-0 rounded-xl"
      style={{
        width: isCollapsed ? 8 : width,
        transition: isDragging ? 'none' : 'width 150ms ease',
      }}
    >
      {/* Inner: overflow-hidden clips content to rounded corners */}
      <div className="h-full w-full overflow-hidden rounded-xl">
        {isCollapsed ? (
          <div
            className="absolute inset-0 z-10 cursor-col-resize transition-colors hover:bg-primary/20"
            onPointerDown={handleGrabDown}
            title={i18n._({ id: 'editor.expandSidebar', message: 'Expand sidebar' })}
          />
        ) : (
          children
        )}
      </div>

      {/* Handle: extends into the gap, centered on the gap midpoint */}
      {!isCollapsed && (
        <div
          className="group absolute inset-y-0 -right-3.5 z-10 flex w-4 cursor-col-resize items-stretch justify-center py-4"
          onPointerDown={handleResizerDown}
        >
          <div className="w-px self-stretch rounded-full bg-transparent transition-colors group-hover:bg-neutral-300" />
        </div>
      )}
    </div>
  )
}

// ── UI overlays: fixed, scoped to viewer area via transform containing block ──

function ViewerOverlays({ left, children }: { left: number; children: ReactNode }) {
  return (
    <div
      className="pointer-events-none"
      style={{
        position: 'fixed',
        top: 0,
        right: 0,
        bottom: 0,
        left,
        // Creates a containing block so position:fixed children are scoped here
        transform: 'translateZ(0)',
        zIndex: 30,
      }}
    >
      {children}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

function SelectionPersistenceManager({ enabled }: { enabled: boolean }) {
  const selection = useViewer((state) => state.selection)

  useEffect(() => {
    if (!enabled) {
      return
    }

    writePersistedSelection(selection)
  }, [enabled, selection])

  return null
}

type ShortcutKey = {
  value: string
}

type CameraControlHint = {
  action: CameraHintAction
  keys: ShortcutKey[]
  alternativeKeys?: ShortcutKey[]
}

const CAMERA_CONTROL_HINTS: CameraControlHint[] = [
  {
    action: 'Pan',
    keys: [{ value: 'Space' }, { value: 'Left click' }],
    alternativeKeys: [{ value: 'Middle click' }],
  },
  { action: 'Rotate', keys: [{ value: 'Right click' }] },
  { action: 'Zoom', keys: [{ value: 'Scroll' }] },
]

const CAMERA_SHORTCUT_KEY_META: Record<
  string,
  { icon?: string; label: MessageDescriptor; text?: string }
> = {
  'Left click': {
    icon: 'ph:mouse-left-click-fill',
    label: hintKeyName('Left click'),
  },
  'Middle click': {
    icon: 'qlementine-icons:mouse-middle-button-16',
    label: hintKeyName('Middle click'),
  },
  'Right click': {
    icon: 'ph:mouse-right-click-fill',
    label: hintKeyName('Right click'),
  },
  Scroll: {
    icon: 'qlementine-icons:mouse-middle-button-16',
    label: hintKeyName('Scroll wheel'),
  },
  Space: {
    icon: 'lucide:space',
    label: hintKeyName('Space'),
  },
}

function readCameraControlsHintDismissed(): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  try {
    return window.localStorage.getItem(CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function writeCameraControlsHintDismissed(dismissed: boolean) {
  if (typeof window === 'undefined') {
    return
  }

  try {
    if (dismissed) {
      window.localStorage.setItem(CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY, '1')
      return
    }

    window.localStorage.removeItem(CAMERA_CONTROLS_HINT_DISMISSED_STORAGE_KEY)
  } catch {}
}

/** Key names shared with the tool HUD (`editor.toolHint.key.*`). */
function hintKeyName(key: (typeof HINT_KEY_NAMES)[number]): MessageDescriptor {
  return toolHintKeyDescriptor(key) ?? { id: key, message: key }
}

const CAMERA_HINT_ACTION_LABELS: Record<CameraHintAction, MessageDescriptor> = {
  Pan: /* i18n */ { id: 'editor.cameraHint.pan', message: 'Pan' },
  Rotate: /* i18n */ { id: 'editor.cameraHint.rotate', message: 'Rotate' },
  Zoom: /* i18n */ { id: 'editor.cameraHint.zoom', message: 'Zoom' },
}

function InlineShortcutKey({ shortcutKey }: { shortcutKey: ShortcutKey }) {
  const i18n = usePascalI18n()
  const entry = CAMERA_SHORTCUT_KEY_META[shortcutKey.value]
  const meta = entry ? { ...entry, label: i18n._(entry.label) } : undefined

  if (meta?.icon) {
    return (
      <span
        aria-label={meta.label}
        className="inline-flex items-center text-foreground/90"
        role="img"
        title={meta.label}
      >
        <Icon aria-hidden="true" color="currentColor" height={16} icon={meta.icon} width={16} />
        <span className="sr-only">{meta.label}</span>
      </span>
    )
  }

  return (
    <span className="font-medium text-[11px] text-foreground/90">
      {meta?.text ?? toolHintKey(shortcutKey.value, i18n)}
    </span>
  )
}

function ShortcutSequence({ keys }: { keys: ShortcutKey[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1">
      {keys.map((key, index) => (
        <div className="flex items-center gap-1" key={`${key.value}-${index}`}>
          {index > 0 ? <span className="text-[10px] text-dim-foreground">+</span> : null}
          <InlineShortcutKey shortcutKey={key} />
        </div>
      ))}
    </div>
  )
}

function CameraControlHintItem({ hint }: { hint: CameraControlHint }) {
  const i18n = usePascalI18n()
  return (
    <div className="flex min-w-0 flex-col items-center gap-1.5 px-4 text-center first:pl-0 last:pr-0">
      <span className="font-medium text-[11px] text-dim-foreground">
        {i18n._(CAMERA_HINT_ACTION_LABELS[hint.action])}
      </span>
      <div className="flex flex-wrap items-center justify-center gap-1.5">
        <ShortcutSequence keys={hint.keys} />
        {hint.alternativeKeys ? (
          <>
            <span className="text-[10px] text-dim-foreground">/</span>
            <ShortcutSequence keys={hint.alternativeKeys} />
          </>
        ) : null}
      </div>
    </div>
  )
}

function ViewerCanvasControlsHint({
  belowTopMenu = false,
  onDismiss,
}: {
  belowTopMenu?: boolean
  onDismiss: () => void
}) {
  const i18n = usePascalI18n()
  const all = CAMERA_CONTROL_HINTS
  // A host teaching one gesture at a time narrows this to the one it is asking
  // for, and to nothing once it is done. Null — the default — is all of them.
  const focus = useCameraHintFocus((state) => state.actions)
  const hints = focus === null ? all : all.filter((hint) => focus.includes(hint.action))

  if (hints.length === 0) {
    return null
  }

  return (
    <div
      className={cn(
        'pointer-events-none absolute left-1/2 z-40 max-w-[calc(100%-2rem)] -translate-x-1/2',
        !belowTopMenu && 'top-14',
      )}
      style={belowTopMenu ? { top: TOP_MENU_CLEARANCE } : undefined}
    >
      <section
        aria-label={i18n._({ id: 'editor.cameraControlsHint', message: 'Camera controls hint' })}
        className={cn(
          'pointer-events-auto flex items-start gap-3 rounded-[12px] px-3.5 py-2.5',
          FLOATING_SURFACE,
        )}
      >
        <div
          className="grid min-w-0 flex-1 items-start divide-x divide-border"
          style={{ gridTemplateColumns: `repeat(${hints.length}, minmax(0, 1fr))` }}
        >
          {hints.map((hint) => (
            <CameraControlHintItem hint={hint} key={hint.action} />
          ))}
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              aria-label={i18n._({
                id: 'editor.dismissCameraControlsHint',
                message: 'Dismiss camera controls hint',
              })}
              className="flex h-5 shrink-0 items-center justify-center self-center border-border border-l pl-3 text-dim-foreground transition-colors hover:text-foreground"
              onClick={onDismiss}
              type="button"
            >
              <Icon
                aria-hidden="true"
                color="currentColor"
                height={14}
                icon="lucide:x"
                width={14}
              />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={8}>
            {i18n._({ id: 'editor.dismiss', message: 'Dismiss' })}
          </TooltipContent>
        </Tooltip>
      </section>
    </div>
  )
}

function DeleteCursorBadge({ position }: { position: { x: number; y: number } }) {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute z-40"
      style={{
        left: position.x + DELETE_CURSOR_BADGE_OFFSET_X,
        top: position.y + DELETE_CURSOR_BADGE_OFFSET_Y,
      }}
    >
      <div
        className="flex h-8 w-8 items-center justify-center rounded-xl border border-white/5 bg-zinc-900/95 shadow-[0_8px_16px_-4px_rgba(0,0,0,0.3),0_4px_8px_-4px_rgba(0,0,0,0.2)]"
        style={{
          boxShadow: `0 8px 16px -4px rgba(0,0,0,0.3), 0 4px 8px -4px rgba(0,0,0,0.2), 0 0 18px ${DELETE_CURSOR_BADGE_COLOR}22`,
        }}
      >
        <Icon
          aria-hidden="true"
          className="drop-shadow-[0_2px_4px_rgba(0,0,0,0.5)]"
          color={DELETE_CURSOR_BADGE_COLOR}
          height={18}
          icon="mdi:trash-can-outline"
          width={18}
        />
      </div>
    </div>
  )
}

function getActivePaintMaterialSwatchColor(
  material: ActivePaintMaterial | null,
  sceneMaterials: ReturnType<typeof useScene.getState>['materials'],
) {
  const directColor = material?.material?.properties?.color
  if (directColor) return directColor

  const sceneMaterialId = getSceneMaterialIdFromRef(material?.materialPreset)
  if (sceneMaterialId) {
    const sceneMaterial = sceneMaterials[sceneMaterialId as keyof typeof sceneMaterials]
    const sceneColor = sceneMaterial?.material.properties?.color
    if (sceneColor) return sceneColor
  }

  const catalogId =
    getLibraryMaterialIdFromRef(material?.materialPreset) ?? material?.material?.id ?? undefined
  const catalogMaterial = getCatalogMaterialById(catalogId)
  return (
    catalogMaterial?.previewColor ??
    catalogMaterial?.preset.mapProperties.color ??
    PAINT_CURSOR_BADGE_COLOR
  )
}

function getActivePaintMaterialSwatchImageUrl(
  material: ActivePaintMaterial | null,
  sceneMaterials: ReturnType<typeof useScene.getState>['materials'],
) {
  const directTextureUrl = material?.material?.texture?.url
  if (directTextureUrl) return directTextureUrl

  const sceneMaterialId = getSceneMaterialIdFromRef(material?.materialPreset)
  if (sceneMaterialId) {
    const sceneMaterial = sceneMaterials[sceneMaterialId as keyof typeof sceneMaterials]
    const sceneTextureUrl = sceneMaterial?.material.texture?.url
    if (sceneTextureUrl) return sceneTextureUrl
  }

  const catalogId =
    getLibraryMaterialIdFromRef(material?.materialPreset) ?? material?.material?.id ?? undefined
  const catalogMaterial = getCatalogMaterialById(catalogId)
  return catalogMaterial ? (getMaterialSwatch(catalogMaterial).imageUrl ?? undefined) : undefined
}

/** Whether the badge's image is a white albedo its colour tints (a siding's profile). */
function isActivePaintMaterialSwatchTinted(material: ActivePaintMaterial | null) {
  if (material?.material?.texture?.url || getSceneMaterialIdFromRef(material?.materialPreset))
    return false
  const catalogId =
    getLibraryMaterialIdFromRef(material?.materialPreset) ?? material?.material?.id ?? undefined
  const catalogMaterial = getCatalogMaterialById(catalogId)
  return catalogMaterial ? getMaterialSwatch(catalogMaterial).tinted : false
}

function PaintCursorBadge({
  position,
  state,
  swatchColor,
  swatchImageUrl,
  swatchTinted = false,
  isEraser,
  isPicker = false,
}: {
  position: { x: number; y: number }
  state: PaintCursorBadgeState
  swatchColor: string
  swatchImageUrl?: string
  /** Multiply the image by the colour (a tinted albedo). */
  swatchTinted?: boolean
  isEraser: boolean
  /** The eyedropper: the swatch is what a click would take. */
  isPicker?: boolean
}) {
  const accentColor =
    state === 'isolate'
      ? ERASE_CURSOR_BADGE_COLOR
      : state === 'ready'
        ? isEraser
          ? ERASE_CURSOR_BADGE_COLOR
          : swatchColor
        : PAINT_CURSOR_BADGE_DISABLED_COLOR
  const iconOpacity =
    state === 'ready' || state === 'isolate'
      ? 1
      : state === 'blocked' || state === 'aim'
        ? 0.62
        : 0.42
  const lineHeight = 18

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute z-40"
      data-paint-cursor-state={state}
      data-paint-cursor-tool={
        state === 'isolate' ? 'isolate' : isEraser ? 'erase' : isPicker ? 'pick' : 'paint'
      }
      style={{
        left: position.x,
        top: position.y,
      }}
    >
      <div
        className="-translate-x-1/2 -translate-y-full absolute top-0 left-1/2"
        style={{
          backgroundColor: accentColor,
          boxShadow: `0 0 12px ${accentColor}cc`,
          height: lineHeight,
          width: 2,
        }}
      />
      <div
        className="absolute top-0 left-1/2 flex h-8 w-8 items-center justify-center rounded-xl border border-white/5 bg-zinc-900/95 shadow-[0_8px_16px_-4px_rgba(0,0,0,0.3),0_4px_8px_-4px_rgba(0,0,0,0.2)]"
        style={{
          boxShadow: `0 8px 16px -4px rgba(0,0,0,0.3), 0 4px 8px -4px rgba(0,0,0,0.2), 0 0 18px ${accentColor}22`,
          transform: `translate(-50%, calc(-100% - ${lineHeight}px))`,
        }}
      >
        {state === 'isolate' || isPicker || isEraser ? (
          // Picking the isolated object, the eyedropper and the eraser carry
          // their own tool, never a paint colour.
          <Icon
            aria-hidden="true"
            className="text-white"
            color="currentColor"
            height={18}
            icon={
              state === 'isolate'
                ? 'lucide:focus'
                : isEraser
                  ? 'mdi:eraser-variant'
                  : 'lucide:pipette'
            }
            style={{ opacity: iconOpacity }}
            width={18}
          />
        ) : (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            alt=""
            aria-hidden="true"
            className="h-5 w-5 object-contain drop-shadow-[0_2px_4px_rgba(0,0,0,0.5)]"
            src="/icons/paint.webp"
            style={{
              filter: state === 'ready' ? undefined : 'grayscale(1)',
              opacity: iconOpacity,
            }}
          />
        )}
        {state === 'ready' || state === 'aim' ? (
          isEraser ? null : (
            <span
              className="-right-1 -bottom-1 absolute h-3.5 w-3.5 rounded-full border border-white/70 bg-cover bg-center shadow-[0_2px_6px_rgba(0,0,0,0.45)]"
              style={{
                backgroundColor: swatchColor,
                backgroundImage: swatchImageUrl
                  ? `url(${JSON.stringify(swatchImageUrl)})`
                  : undefined,
                backgroundBlendMode: swatchImageUrl && swatchTinted ? 'multiply' : undefined,
                opacity: state === 'aim' ? 0.55 : 1,
              }}
            />
          )
        ) : state === 'isolate' ? null : state === 'blocked' ? (
          <span className="-right-1 -bottom-1 absolute flex h-3.5 w-3.5 items-center justify-center rounded-full border border-white/30 bg-zinc-950 text-rose-300 shadow-[0_2px_6px_rgba(0,0,0,0.45)]">
            <Icon
              aria-hidden="true"
              color="currentColor"
              height={12}
              icon="mdi:cancel"
              width={12}
            />
          </span>
        ) : (
          <span className="-right-1 -bottom-1 absolute flex h-3.5 w-3.5 items-center justify-center rounded-full border border-white/30 bg-zinc-950 font-semibold text-[9px] text-slate-300 shadow-[0_2px_6px_rgba(0,0,0,0.45)]">
            ?
          </span>
        )}
      </div>
    </div>
  )
}

// Subscribes to `gridSnapStep` so the visible grid cell size matches whatever
// the wall draft tool snaps to — otherwise the cursor lands between visible
// grid lines when the user picks a finer snap (0.25 / 0.1 / 0.05).
function SnapAwareGrid() {
  const gridSnapStep = useEditor((s) => s.gridSnapStep)
  return <Grid cellColor="#aaa" cellSize={gridSnapStep} fadeDistance={500} sectionColor="#ccc" />
}

// ── Viewer scene content: memoized so <Viewer> doesn't re-render on mode/viewMode changes ──

const ViewerSceneContent = memo(function ViewerSceneContent({
  isVersionPreviewMode,
  isLoading,
  isFirstPersonMode,
  isXRMode,
  isStudioMode,
  onThumbnailCapture,
  viewerSceneSlot,
  presentationsReady,
}: {
  isVersionPreviewMode: boolean
  isLoading: boolean
  isFirstPersonMode: boolean
  isXRMode: boolean
  isStudioMode: boolean
  onThumbnailCapture?: (blob: Blob, cameraData: SnapshotCameraData) => void
  viewerSceneSlot?: ReactNode
  presentationsReady: boolean
}) {
  // Studio mode is a clean render/snapshot surface — no selection or editing
  // affordances. It mirrors version-preview's chrome gating on the canvas.
  // Capture (snapshot) mode is camera-only for the same reason: suppress
  // selection, editing handles, and the tool manager (which mounts the site
  // boundary flags) so the framed shot stays clean.
  const isCaptureMode = useEditor((s) => s.isCaptureMode)
  const noEditing = isVersionPreviewMode || isFirstPersonMode || isStudioMode || isCaptureMode
  return (
    <>
      <SceneEnvironment />
      {!(isFirstPersonMode || isStudioMode || isCaptureMode) && <SelectionManager />}
      {!(noEditing || isXRMode) && <BoxSelectTool />}
      {!noEditing && <EditorHandleHitPriority />}
      {!noEditing && <NodeArrowHandles />}
      {!noEditing && <FootprintHeightHandle />}
      {!noEditing && <GroupRotateHandle />}
      {!noEditing && <GroupSelectionBox3D />}
      {!noEditing && <WallOpeningHighlights />}
      {!noEditing && <SlabHoleHighlights />}
      {!noEditing && <WallMoveSideHandles />}
      {!noEditing && <WallRegionHandles />}
      {!noEditing && <FenceTangentLines3D />}
      {!(noEditing || isXRMode) && <FloatingActionMenu />}
      {!(noEditing || isXRMode) && <GroupFloatingActionMenu />}
      {!(noEditing || isXRMode) && <FloatingBuildingActionMenu />}
      {!(noEditing || isXRMode) && <RoomLabels3D />}
      {!(isFirstPersonMode || isXRMode) && <WallMeasurementLabel />}
      <ExportManager />
      {isFirstPersonMode ? <ViewerZoneSystem /> : <ZoneSystem />}
      <CeilingSystem />
      <CeilingSelectionAffordanceSystem />
      {!noEditing && <SelectionAffordanceManager />}
      <RoofEditSystem />
      <StairEditSystem />
      {!(isLoading || isFirstPersonMode) && <SnapAwareGrid />}
      {!(isLoading || noEditing) && <ToolManager />}
      {isFirstPersonMode && <FirstPersonControls />}
      {isCaptureMode && !isXRMode && <CaptureCameraRig />}
      {!isXRMode && <CustomCameraControls sceneReady={!isLoading} />}
      <EditorThreeContextBridge />
      {!isXRMode && <FollowPascal />}
      {!isXRMode && <ThumbnailGenerator onThumbnailCapture={onThumbnailCapture} />}
      {!isXRMode && <VectorEdgeExtractor />}
      {!(isFirstPersonMode || isXRMode) && <SiteEdgeLabels />}
      {presentationsReady ? <ViewerPresentations /> : null}
      {!noEditing && viewerSceneSlot}
    </>
  )
})

// ── Delete cursor badge: isolated component so cursor moves don't re-render ViewerCanvas ──
// Subscribes to mode itself and manages cursor position state independently.

function DeleteCursorLayer({
  containerRef,
  isVersionPreviewMode,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>
  isVersionPreviewMode: boolean
}) {
  const mode = useEditor((s) => s.mode)
  const badgeRef = useRef<HTMLDivElement>(null)
  const active = mode === 'delete' && !isVersionPreviewMode

  useEffect(() => {
    if (!active) {
      if (badgeRef.current) {
        badgeRef.current.style.display = 'none'
      }
      return
    }
    const el = containerRef.current
    if (!el) return
    let frame = 0
    let nextX = 0
    let nextY = 0
    const badge = badgeRef.current

    const flushPosition = () => {
      frame = 0
      if (!badge) return
      badge.style.display = 'block'
      badge.style.transform = `translate(${nextX + DELETE_CURSOR_BADGE_OFFSET_X}px, ${nextY + DELETE_CURSOR_BADGE_OFFSET_Y}px)`
    }

    const onMove = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect()
      nextX = e.clientX - rect.left
      nextY = e.clientY - rect.top

      if (frame === 0) {
        frame = window.requestAnimationFrame(flushPosition)
      }
    }
    const onLeave = () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
      if (badge) {
        badge.style.display = 'none'
      }
    }
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerleave', onLeave)
    return () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame)
      }
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerleave', onLeave)
    }
  }, [active, containerRef])

  if (!active) return null

  return (
    <div
      className="pointer-events-none z-40"
      ref={badgeRef}
      style={{ display: 'none', position: 'absolute', left: 0, top: 0 }}
    >
      <DeleteCursorBadge position={{ x: 0, y: 0 }} />
    </div>
  )
}

function PaintCursorLayer({
  containerRef,
  isVersionPreviewMode,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>
  isVersionPreviewMode: boolean
}) {
  const mode = useEditor((s) => s.mode)
  const activePaintMaterial = useEditor((s) => s.activePaintMaterial)
  const paintMode = usePaintRegionMode((s) => s.mode)
  const picked = usePaintRegionMode((s) => s.picked)
  const paintEraser = paintMode === 'erase'
  const picking = paintMode === 'pick'
  const paintHover = useEditor((s) => s.paintHover)
  const awaitingIsolation = usePaintIsolation((s) => s.enabled && s.targetId === null)
  const sceneMaterials = useScene((s) => s.materials)
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null)
  const active = mode === 'material-paint' && !isVersionPreviewMode

  useEffect(() => {
    if (!active) {
      setPosition(null)
      return
    }
    const el = containerRef.current
    if (!el) return
    let frame = 0
    let nextX = 0
    let nextY = 0

    const flushPosition = () => {
      frame = 0
      setPosition({ x: nextX, y: nextY })
    }

    const updateFromEvent = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect()
      nextX = e.clientX - rect.left
      nextY = e.clientY - rect.top
      if (frame === 0) {
        frame = window.requestAnimationFrame(flushPosition)
      }
    }
    const onLeave = () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame)
        frame = 0
      }
      setPosition(null)
    }
    el.addEventListener('pointermove', updateFromEvent)
    el.addEventListener('pointerenter', updateFromEvent)
    el.addEventListener('pointerdown', updateFromEvent)
    el.addEventListener('pointerleave', onLeave)
    return () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame)
      }
      el.removeEventListener('pointermove', updateFromEvent)
      el.removeEventListener('pointerenter', updateFromEvent)
      el.removeEventListener('pointerdown', updateFromEvent)
      el.removeEventListener('pointerleave', onLeave)
    }
  }, [active, containerRef])

  const hasPaint = paintEraser || picking || hasActivePaintMaterial(activePaintMaterial)
  // A region sub-mode reads its own surfaces (walls, floors), not the whole-surface hover.
  const regionMode = paintMode === 'rectangle' || paintMode === 'polygon'
  const regionHovering = usePaintRegionHovering()
  const badgeState: PaintCursorBadgeState = awaitingIsolation
    ? 'isolate'
    : !hasPaint
      ? 'empty'
      : picking
        ? picked
          ? 'ready'
          : 'aim'
        : regionMode
          ? regionHovering
            ? 'ready'
            : 'aim'
          : paintHover != null
            ? 'ready'
            : 'blocked'
  const swatchMaterial = picking ? picked : activePaintMaterial
  const swatchColor = getActivePaintMaterialSwatchColor(swatchMaterial, sceneMaterials)
  // Found where the swatch tiles find it (the host, else the asset base).
  const swatchImage = useSwatchImage(
    getActivePaintMaterialSwatchImageUrl(swatchMaterial, sceneMaterials),
  )
  const swatchImageUrl = swatchImage.url ?? undefined
  const swatchTinted = isActivePaintMaterialSwatchTinted(swatchMaterial)

  if (!active || !position) return null

  return (
    <div
      className="pointer-events-none absolute z-40"
      style={{ left: 0, top: 0, transform: `translate(${position.x}px, ${position.y}px)` }}
    >
      <PaintCursorBadge
        isEraser={paintEraser}
        isPicker={picking}
        position={{ x: 0, y: 0 }}
        state={badgeState}
        swatchColor={swatchColor}
        swatchImageUrl={swatchImageUrl}
        swatchTinted={swatchTinted}
      />
    </div>
  )
}

// The loader's fallback can take it down while the scene data is still
// loading; until then the scene is read-only, so say why edits are refused.
function SceneDataPendingNotice() {
  const i18n = usePascalI18n()
  return (
    <div className="pointer-events-none absolute inset-x-0 top-3 z-40 flex justify-center">
      <div
        className="flex items-center gap-2 rounded-full border border-border bg-background/90 px-3 py-1.5 text-muted-foreground text-xs shadow-sm backdrop-blur-md"
        role="status"
      >
        <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
        {i18n._({
          id: 'editor.sceneData.pending',
          message: 'Still loading the project. Editing is paused until it finishes.',
        })}
      </div>
    </div>
  )
}

// ── Viewer canvas: memoized, subscribes to the view layout internally ──
// This prevents Editor from re-rendering when the layout changes.

/** Style for non-3D panes (2D plan and host views): hidden with `display: none`. */
export function resolveEditorPaneStyle(pane: ViewPaneIndex | null): CSSProperties {
  return pane === null ? { display: 'none' } : { gridColumn: pane + 1, gridRow: 1 }
}

/**
 * Style for the 3D viewer pane. Unlike 2D/host panes, hiding it with
 * `display: none` collapses the WebGPU/WebGL canvas to 0×0 and stalls headless
 * or sheet captures when 3D has never been opened. Keeping it mounted out of
 * grid flow with non-zero dimensions, `visibility: hidden`, `pointerEvents: none`,
 * and `zIndex: -1` lets the canvas initialize without intercepting input or
 * disturbing the grid.
 */
export function resolveViewer3dPaneStyle(pane: ViewPaneIndex | null): CSSProperties {
  return pane === null
    ? {
        position: 'absolute',
        inset: 0,
        visibility: 'hidden',
        pointerEvents: 'none',
        zIndex: -1,
      }
    : { gridColumn: pane + 1, gridRow: 1 }
}

const ViewerCanvas = memo(function ViewerCanvas({
  isVersionPreviewMode,
  isLoading,
  isFirstPersonMode,
  isStudioMode,
  hasLoadedInitialScene,
  showLoader,
  isSceneDataLoading,
  loadingOverlay,
  sceneReadyKey,
  onSceneReadyChange,
  onThumbnailCapture,
  onViewerBreadcrumb,
  onViewerTelemetry,
  presentationsReady,
  sceneDataPending,
  viewerSceneSlot,
  floorplanSceneSlot,
  disablePostFx = false,
  immersive,
  hintBelowTopMenu = false,
  pointAsk,
}: {
  isVersionPreviewMode: boolean
  isLoading: boolean
  isFirstPersonMode: boolean
  isStudioMode: boolean
  hasLoadedInitialScene: boolean
  showLoader: boolean
  isSceneDataLoading: boolean
  loadingOverlay: ReactNode
  sceneReadyKey: number
  onSceneReadyChange: (ready: boolean) => void
  onThumbnailCapture?: (blob: Blob, cameraData: SnapshotCameraData) => void
  onViewerBreadcrumb?: ViewerBreadcrumbHandler
  onViewerTelemetry?: ViewportTelemetryHandler
  presentationsReady: boolean
  sceneDataPending: boolean
  viewerSceneSlot?: ReactNode
  floorplanSceneSlot?: ReactNode
  disablePostFx?: boolean
  immersive?: ViewerImmersiveSession
  hintBelowTopMenu?: boolean
  pointAsk?: EditorProps['pointAsk']
}) {
  const layout = useActiveViewLayout()
  const views = useEditorViews()
  const isPreviewMode = useEditor((s) => s.isPreviewMode)
  const isCaptureMode = useEditor((s) => s.isCaptureMode)
  const textures = useViewer((s) => s.textures)
  const isMobile = useIsMobile()
  const planOnRight = layout.split && layout.panes[1] === VIEW_2D
  useUnitFocusRules()
  const wholeBuilding = useEditor((s) =>
    showsWholeBuilding({
      isPreviewMode: s.isPreviewMode,
      isFirstPersonMode,
      captureMode: s.captureMode,
      captureLevelId: s.captureLevelId,
    }),
  )
  const bimLayers = useBimLayers()
  // Right-drag is reserved for camera rotation. Keep picking for every
  // tool, active gesture and captured handle, even in a dense BIM scene.
  const idleGesture = useInteractionScope((s) => s.scope.kind === 'idle')
  const selecting = useEditor(
    (s) => s.mode === 'select' && !s.tool && s.floorplanSelectionTool !== 'marquee',
  )
  const review = !!bimLayers.info && !isCaptureMode && !isVersionPreviewMode && !isStudioMode
  useEditorLevelDisplay(wholeBuilding || review)
  const presetIsolation = useEditor((s) =>
    s.captureMode.mode === 'preset' ? s.captureMode.isolated : null,
  )
  // Isolated painting shows only its object (the viewer keeps its subtree:
  // a wall's doors and windows stay).
  const paintIsolationTarget = usePaintIsolation((s) => s.targetId)
  const paintIsolation = useMemo(
    () => (paintIsolationTarget ? [paintIsolationTarget] : null),
    [paintIsolationTarget],
  )

  const [isCameraControlsHintVisible, setIsCameraControlsHintVisible] = useState<boolean | null>(
    null,
  )

  const viewerAreaRef = useRef<HTMLDivElement>(null)
  // State mirror of `viewerAreaRef` so the floorplan compass portal re-renders
  // once the container exists (a plain ref mutation wouldn't trigger it).
  const [viewerAreaEl, setViewerAreaEl] = useState<HTMLDivElement | null>(null)
  const setViewerAreaNode = useCallback((el: HTMLDivElement | null) => {
    viewerAreaRef.current = el
    setViewerAreaEl(el)
  }, [])
  const viewer3dRef = useRef<HTMLDivElement>(null)
  const isResizingPanes = useRef(false)

  const handlePaneDividerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    isResizingPanes.current = true
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [])

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      if (!isResizingPanes.current) return
      if (!viewerAreaRef.current) return
      const rect = viewerAreaRef.current.getBoundingClientRect()
      useEditor.getState().setViewPaneRatio((e.clientX - rect.left) / rect.width)
    }
    const handlePointerUp = () => {
      isResizingPanes.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
    }
  }, [])

  useEffect(() => {
    setIsCameraControlsHintVisible(!readCameraControlsHintDismissed())
  }, [])

  const dismissCameraControlsHint = useCallback(() => {
    setIsCameraControlsHintVisible(false)
    writeCameraControlsHintDismissed(true)
  }, [])

  const pane2d = paneOfView(layout, VIEW_2D)
  const pane3d = paneOfView(layout, VIEW_3D)
  const show3d = pane3d !== null
  const keepMotion = useEditor((state) => state.keepMotion)
  // Tools, modes and overlays live in the editor store: a change there asks the resting 3D view for frames.
  useEffect(() => useEditor.subscribe(() => requestViewerFrame('editor')), [])
  // Panes are grid cells placed by `gridColumn`, in a fixed DOM order: moving a
  // view to the other pane restyles it rather than reparenting it, so the 3D
  // canvas keeps its WebGL context and the plan its session through a swap.
  const paneStyle = resolveEditorPaneStyle
  const hostPanes = ([0, 1] as const).filter(
    (pane) => (pane === 0 || layout.split) && !isSceneView(layout.panes[pane]),
  )
  const focusPane = (pane: ViewPaneIndex) => () => {
    if (layout.split) useEditor.getState().focusViewPane(pane)
  }

  return (
    <ErrorBoundary fallback={<EditorSceneCrashFallback />}>
      {/* `relative` so the floorplan compass (portaled here to stay visible in
          every layout) can anchor to this container's bottom-left. */}
      <div className="relative h-full" ref={setViewerAreaNode}>
        {sceneDataPending ? <SceneDataPendingNotice /> : null}
        <QuickMeasurementHud />
        <DeleteConfirmationDialog />
        {!isVersionPreviewMode && (
          <PointAskLayer
            enrichedRegions={pointAsk?.enrichedRegions}
            freeClick={pointAsk?.freeClick}
          />
        )}
        <div
          className="absolute inset-0 grid"
          data-view-split={layout.split || undefined}
          style={{
            gridTemplateColumns: layout.split
              ? `minmax(0, ${layout.ratio}fr) minmax(0, ${1 - layout.ratio}fr)`
              : 'minmax(0, 1fr)',
            gridTemplateRows: 'minmax(0, 1fr)',
          }}
        >
          {/* 2D floorplan — always mounted once shown, hidden via CSS to preserve state */}
          <div
            aria-busy={isSceneDataLoading}
            className="relative min-w-0 overflow-hidden"
            data-pascal-viewer-2d
            data-view-pane={pane2d ?? undefined}
            onPointerDownCapture={pane2d === null ? undefined : focusPane(pane2d)}
            style={paneStyle(pane2d)}
          >
            <div className="relative isolate h-full w-full overflow-hidden">
              <FloorplanPanel compassHost={viewerAreaEl} floorplanSceneSlot={floorplanSceneSlot} />
            </div>
            {isSceneDataLoading && loadingOverlay}
          </div>

          {/* 3D viewer — always mounted, hidden out-of-flow with non-zero size so the
              WebGPU/WebGL canvas initializes even when 3D has never been opened */}
          <div
            aria-busy={showLoader}
            aria-hidden={!show3d}
            className="relative min-w-0 overflow-hidden"
            data-pascal-viewer-3d
            data-view-pane={pane3d ?? undefined}
            onPointerDownCapture={pane3d === null ? undefined : focusPane(pane3d)}
            ref={viewer3dRef}
            style={resolveViewer3dPaneStyle(pane3d)}
          >
            <div
              className="relative isolate h-full"
              style={
                review
                  ? {
                      background: bimLayers.names.some((n) =>
                        ['Floors', 'Walls', 'Parcel'].includes(n),
                      )
                        ? '#e1e5eb'
                        : '#202b3b',
                    }
                  : undefined
              }
            >
              <DeleteCursorLayer
                containerRef={viewer3dRef}
                isVersionPreviewMode={isVersionPreviewMode}
              />
              <PaintCursorLayer
                containerRef={viewer3dRef}
                isVersionPreviewMode={isVersionPreviewMode}
              />
              {!showLoader && isCameraControlsHintVisible && !isFirstPersonMode ? (
                <ViewerCanvasControlsHint
                  belowTopMenu={hintBelowTopMenu}
                  onDismiss={dismissCameraControlsHint}
                />
              ) : null}
              {/* The shell can time out before the scene is editable. Do not let
                  a preset act on that partial graph or reset during hydration. */}
              {review &&
                !isSceneDataLoading &&
                !showLoader &&
                !isFirstPersonMode &&
                !paintIsolation && <BimLayers model={bimLayers} />}
              <SelectionPersistenceManager enabled={hasLoadedInitialScene && !showLoader} />
              <Viewer
                defaultRender={EDITOR_DEFAULT_RENDER}
                disablePostFx={disablePostFx}
                hoverStyles={EDITOR_HOVER_STYLES}
                daylight={!review}
                deferOrbitHover={
                  review && selecting && idleGesture && !isFirstPersonMode && !immersive
                }
                inspectionResolution={review && !immersive}
                deferInitialDraw={review && showLoader && !immersive}
                isolationContext={
                  review && !presetIsolation && !paintIsolation ? bimLayers.context : undefined
                }
                exactIsolation={review && !presetIsolation && !paintIsolation}
                isolate={presetIsolation ?? paintIsolation ?? (review ? bimLayers.ids : null)}
                // Preset captures isolate one subtree and keep the exterior transparent.
                // Other modes retain the viewer's configured background policy.
                transparent={presetIsolation === null && !review ? undefined : true}
                onSceneReadyChange={onSceneReadyChange}
                onBreadcrumb={onViewerBreadcrumb}
                onTelemetry={onViewerTelemetry}
                renderContext="editor"
                renderMode={keepMotion ? 'continuous' : 'on-demand'}
                renderPaused={!show3d && !showLoader}
                sceneReadyKey={sceneReadyKey}
                immersive={immersive}
                // Walk/drone framing during snapshot capture is camera-only: the
                // viewer's default selection manager would hover-highlight whatever
                // the cursor crosses, which orbit capture never does.
                selectionManager={isFirstPersonMode && !isCaptureMode ? 'default' : 'custom'}
              >
                {review && !paintIsolation && !presetIsolation && bimLayers.motion && (
                  <ExplodeAssemblies {...bimLayers.motion} />
                )}
                <VisibleInspectionParts.Provider value={review ? bimLayers.ids : null}>
                  <ViewerSceneContent
                    isFirstPersonMode={isFirstPersonMode}
                    isLoading={showLoader}
                    isXRMode={immersive != null}
                    isStudioMode={isStudioMode}
                    isVersionPreviewMode={isVersionPreviewMode}
                    onThumbnailCapture={onThumbnailCapture}
                    presentationsReady={presentationsReady}
                    viewerSceneSlot={viewerSceneSlot}
                  />
                </VisibleInspectionParts.Provider>
              </Viewer>
              {!showLoader &&
              !review &&
              textures &&
              !isMobile &&
              !(
                isFirstPersonMode ||
                isStudioMode ||
                isVersionPreviewMode ||
                isCaptureMode ||
                isPreviewMode
              ) ? (
                // Beside the compass (which moves to the plan's corner when the plan is on the right).
                <SkyControl
                  height={SKY_DOCK_HEIGHT.editor}
                  style={{ left: planOnRight ? 12 : 48 }}
                />
              ) : null}
            </div>
            {showLoader && loadingOverlay}
          </div>

          {hostPanes.map((pane) => {
            const viewId = layout.panes[pane]
            return (
              <div
                aria-busy={isSceneDataLoading}
                className="relative min-w-0 overflow-hidden"
                data-view-pane={pane}
                key={viewId}
                onFocusCapture={focusPane(pane)}
                onPointerDownCapture={focusPane(pane)}
                style={paneStyle(pane)}
              >
                <HostView
                  key={viewId}
                  onShowScene={() => leaveUnavailableView(pane)}
                  view={views.find((view) => view.id === viewId)}
                />
                {/* A restored pane's plugin is known only once the project has loaded: until
                    then it would read "This view isn't available". */}
                {isSceneDataLoading && loadingOverlay}
              </div>
            )
          })}
        </div>

        {layout.split && (
          <div
            className="absolute inset-y-0 z-10 flex w-6 -translate-x-1/2 cursor-col-resize items-center justify-center"
            onPointerDown={handlePaneDividerDown}
            style={{ left: `${layout.ratio * 100}%` }}
          >
            <div className="h-8 w-1 rounded-full bg-neutral-400" />
          </div>
        )}
      </div>
    </ErrorBoundary>
  )
})

function PreviewStage({
  isFirstPersonMode,
  isVersionPreviewMode = false,
  mode,
  onModeChange,
  pointAsk,
  projectName,
  showLoader,
  loadingOverlay,
  viewerContent,
}: {
  isFirstPersonMode: boolean
  isVersionPreviewMode?: boolean
  mode: ViewerStageMode
  onModeChange: (mode: ViewerStageMode) => void
  pointAsk?: EditorProps['pointAsk']
  projectName?: string | null
  showLoader: boolean
  loadingOverlay: ReactNode
  viewerContent: ReactNode
}) {
  const hasFloorplan = useScene((state) =>
    Object.values(state.nodes).some((node) => node.type === 'level'),
  )

  const handleModeChange = useCallback(
    (nextMode: ViewerStageMode) => {
      if (nextMode !== '3d') useEditor.getState().setFirstPersonMode(false)
      onModeChange(nextMode)
    },
    [onModeChange],
  )

  useViewerFloorDisplay()
  useViewerUiSounds()
  const stageMode = isFirstPersonMode || !hasFloorplan ? '3d' : mode
  const stageModes = hasFloorplan && !isFirstPersonMode ? undefined : (['3d'] as const)

  return (
    <div className="dark relative h-full w-full overflow-hidden bg-neutral-100 text-foreground">
      {isFirstPersonMode && !isVersionPreviewMode ? (
        <PointAskLayer
          enrichedRegions={pointAsk?.enrichedRegions}
          freeClick={pointAsk?.freeClick}
        />
      ) : null}
      {isFirstPersonMode ? (
        <FirstPersonOverlay onExit={() => useEditor.getState().setFirstPersonMode(false)} />
      ) : (
        <ViewerOverlay
          hideBottomBar={stageMode !== '3d'}
          onBack={() => useEditor.getState().setPreviewMode(false)}
          projectName={projectName}
        />
      )}
      {isFirstPersonMode && !isVersionPreviewMode ? (
        <div className="pointer-events-none fixed top-6 right-6 z-40">
          <HelperManager pointAsk={pointAsk} />
        </div>
      ) : null}

      {stageMode === '3d' && !isFirstPersonMode ? <ViewerHoverLabel /> : null}
      <ViewerStage
        className="absolute inset-0"
        mode={stageMode}
        modes={stageModes}
        onModeChange={handleModeChange}
        showCompass={hasFloorplan && !isFirstPersonMode}
        showSwitcher={hasFloorplan && !isFirstPersonMode}
        switcherClassName={`${PREVIEW_STAGE_SWITCHER_POSITION} ${showLoader ? 'z-[70]' : ''}`}
      >
        {viewerContent}
        {showLoader && loadingOverlay}
      </ViewerStage>
    </div>
  )
}

function EditorContent({
  guardAgainstSceneWipe,
  pointAsk,
  layoutVersion = 'v1',
  actionMenuPlacement,
  pointAskIcon,
  appMenuButton,
  sidebarTop,
  navbarSlot,
  sidebarTabs,
  columnTabId,
  sideMenuFooter,
  pluginsMenuSection,
  viewerToolbarLeft,
  viewerToolbarRight,
  stageOverlay,
  sceneOverlay,
  viewBar = true,
  inspectorFooter,
  multiSelectionFooter,
  viewerSceneSlot,
  floorplanSceneSlot,
  projectId,
  onLoad,
  onSave,
  onSaveSerialized,
  onSaveShortcut,
  onDirty,
  onSaveStatusChange,
  previewScene,
  isVersionPreviewMode = false,
  isLoading = false,
  loadingSlot,
  onLoaderChange,
  onThumbnailCapture,
  onViewerBreadcrumb,
  onViewerTelemetry,
  disablePostFx = false,
  immersive,
  sidebarOverlay,
  viewerBanner,
  projectName,
  settingsPanelProps,
  sitePanelProps,
  extraSidebarPanels,
  commandPaletteEmptyAction,
}: EditorProps) {
  const i18n = usePascalI18n()
  const isMobile = useIsMobile()
  // A top-docked menu sits at the top of the scene panes on desktop (layout v2).
  const dockMenuOnTop = actionMenuPlacement === 'top' && !isMobile
  const isFirstPersonMode = useEditor((s) => s.isFirstPersonMode)
  const isStudioMode = useEditor((s) => s.workspaceMode === 'studio')
  const presentationProjectId = projectId ?? null
  const presentationPersistenceRef = useRef<LocalProjectPresentationPersistence | null>(null)
  const [restoredPresentationProjectId, setRestoredPresentationProjectId] = useState<
    string | null | typeof PRESENTATION_PROJECT_NOT_RESTORED
  >(PRESENTATION_PROJECT_NOT_RESTORED)
  const presentationsReady = restoredPresentationProjectId === presentationProjectId

  useClientLayoutEffect(() => {
    const persistence = createLocalProjectPresentationPersistence()
    presentationPersistenceRef.current = persistence
    return () => {
      presentationPersistenceRef.current = null
      persistence.dispose()
    }
  }, [])

  useClientLayoutEffect(() => {
    const persistence = presentationPersistenceRef.current
    if (!persistence) return
    persistence.switchProject(presentationProjectId)
    setRestoredPresentationProjectId(presentationProjectId)
  }, [presentationProjectId])

  useKeyboard({ isVersionPreviewMode, disabled: isFirstPersonMode || isStudioMode })
  useGestureLifecycleOwner()

  useAutoFrame()

  const { beginSceneLoad, completeSceneLoad, saveNow } = useAutoSave({
    guardAgainstSceneWipe,
    onSave,
    onSaveSerialized,
    onDirty,
    onSaveStatusChange,
    isVersionPreviewMode,
  })

  const handleSaveShortcut = useCallback(() => {
    if (onSaveShortcut?.() === true) return
    saveNow()
  }, [onSaveShortcut, saveNow])
  useSaveShortcut(handleSaveShortcut)

  const [hasPublishedScene, setHasPublishedScene] = useState(false)
  const [isSceneLoading, setIsSceneLoading] = useState(false)
  const [hasLoadedInitialScene, setHasLoadedInitialScene] = useState(false)
  // The `onLoad` the store's graph came from: a new one is pending from the
  // render that receives it, before the load effect resets the flags above.
  const [loadedFrom, setLoadedFrom] = useState<{ onLoad: typeof onLoad } | null>(null)
  // A failed `onLoad` is shown as an error with a retry, never as an empty
  // scene: an editor that renders the default scaffold after a failed load
  // autosaves that scaffold over the real project.
  const [sceneLoadError, setSceneLoadError] = useState<unknown>(null)
  const [sceneLoadAttempt, setSceneLoadAttempt] = useState(0)
  const [sceneReadyKey, setSceneReadyKey] = useState(0)
  const [sceneLoadGeneration, setSceneLoadGeneration] = useState(0)
  const [isViewerSceneReady, setIsViewerSceneReady] = useState(false)
  const [previewStageMode, setPreviewStageMode] = useState<ViewerStageMode>('3d')
  const isPreviewMode = useEditor((s) => s.isPreviewMode)
  const isCaptureMode = useEditor((s) => s.isCaptureMode)
  const readOnly = useScene((s) => s.readOnly)
  // Chrome only steps down for the top menu while the menu is actually there.
  const topMenuShown =
    dockMenuOnTop &&
    !(isVersionPreviewMode || isCaptureMode || isStudioMode) &&
    shouldShowEditingControls(readOnly)

  const sidebarWidth = useSidebarStore((s) => s.width)
  const isSidebarCollapsed = useSidebarStore((s) => s.isCollapsed)

  // Host-registered rail panels. Called unconditionally so
  // hook order is stable across the v1 / v2 layout branches below; the v1
  // AppSidebar path merges its own copy internally, the v2 path merges these
  // into its tab bar.
  const hostRailPanels = useHostPanels()

  useEffect(() => {
    const teardown = initializeEditorRuntime()
    return teardown
  }, [])
  useCeilingEditSessionOwner()

  useEffect(() => {
    void useEditor.persist.rehydrate()
    void useSidebarStore.persist.rehydrate()
  }, [])

  // A project opens on the column's tab (the chat) as it starts loading: once the saved layout
  // is restored (the effect above), once per project, and not again when preview hands the
  // layout back.
  const openedOnColumnRef = useRef<string | null>(null)
  useEffect(() => {
    if (layoutVersion !== 'v2' || !columnTabId) return
    const project = projectId ?? ''
    if (openedOnColumnRef.current === project) return
    // A project opened on a phone has had its opening: widening the window later keeps the tab
    // and tool in use.
    if (isMobile) {
      openedOnColumnRef.current = project
      return
    }
    const open = () => {
      openedOnColumnRef.current = project
      useEditor.getState().setActiveSidebarPanel(columnTabId)
    }
    // The restore may still be running; switching before it ends would be overwritten by it.
    if (useEditor.persist.hasHydrated()) open()
    else return useEditor.persist.onFinishHydration(open)
  }, [projectId, layoutVersion, columnTabId, isMobile])

  useEffect(() => {
    useViewer.getState().setProjectId(projectId ?? null)
    useFloorplanMode.getState().setProjectId(projectId ?? null)
    resetPaintMode()

    return () => {
      useViewer.getState().setProjectId(null)
      useFloorplanMode.getState().setProjectId(null)
      useModelDownload.setState({ includeNodeMetadata: false })
    }
  }, [projectId])

  // Load on mount, project switches, and explicit retry attempts.
  useEffect(() => {
    let cancelled = false
    const loadController = new AbortController()
    // The shell stays usable while loading; scene commands must not edit the
    // unloaded graph. Document hydration publishes stages while commands stay
    // locked; retain the lock on error.
    let releaseLoadingLock = acquireSceneReadOnlyLease()

    async function load(attempt: number) {
      beginSceneLoad()
      setSceneLoadGeneration((generation) => generation + 1)
      setSceneLoadError(null)
      setHasLoadedInitialScene(false)
      setIsViewerSceneReady(false)
      setIsSceneLoading(true)
      setHasPublishedScene(false)
      useScene.getState().unloadScene()
      useViewer.getState().resetSelection()
      // Session groups are not scene-graph state — clear on every load/switch.
      useSessionGroups.getState().clearGroups()

      let failed = false
      try {
        const sceneGraph = onLoad ? await onLoad() : loadSceneTextFromLocalStorage()
        if (!cancelled && attempt === sceneLoadAttempt) {
          await applySceneGraphToEditorChunked(sceneGraph, loadController.signal, () =>
            setHasPublishedScene(true),
          )
          releaseLoadingLock()
          if (cancelled) return
          if (useScene.document.nodeCount === 0) applySceneGraphToEditor(null)
          // The store holds the loaded graph: autosave resumes now, not on a
          // frame — a tab loaded while hidden never gets one.
          completeSceneLoad()
          setLoadedFrom({ onLoad })
          // A new project gets its own opening camera frame.
          useEditor.getState().setOpeningCameraSettled(false)
          setIsViewerSceneReady(false)
          setSceneReadyKey((key) => key + 1)
        }
      } catch (error) {
        // Leave the store unloaded and the autosave loop in its loading
        // state: nothing may be written until a load actually succeeds.
        failed = true
        if (!cancelled) {
          releaseLoadingLock()
          releaseLoadingLock = acquireSceneReadOnlyLease()
          console.error('[editor] scene load failed', error)
          setHasPublishedScene(false)
          setSceneLoadError(error ?? new Error('Scene load failed'))
        }
      } finally {
        if (!cancelled) {
          setIsSceneLoading(false)
          if (!failed) {
            setHasLoadedInitialScene(true)
            // A project opens in select mode. Rehydrate already drops the
            // persisted tool, but a host's rail panel may arm a mode of its
            // own when it mounts, and with a restored rail tab that mount can
            // land after rehydrate.
            useEditor.getState().armToolMode({ mode: 'select' })
          }
        }
      }
    }

    load(sceneLoadAttempt)

    return () => {
      cancelled = true
      loadController.abort()
      releaseLoadingLock()
    }
  }, [onLoad, beginSceneLoad, completeSceneLoad, sceneLoadAttempt])

  const retrySceneLoad = useCallback(() => {
    setSceneLoadAttempt((attempt) => attempt + 1)
  }, [])

  // Apply preview scene when version preview mode changes
  useEffect(() => {
    if (isVersionPreviewMode && previewScene) {
      // Drop session groups from the edit session so plain-click expand cannot
      // pull in members that are not part of the preview graph.
      useSessionGroups.getState().clearGroups()
      applySceneGraphToEditor(previewScene)
    }
  }, [isVersionPreviewMode, previewScene])

  // Lock scene graph and reset to select mode when entering version preview
  useEffect(() => {
    if (!isVersionPreviewMode) return
    const releaseReadOnly = acquireSceneReadOnlyLease()
    useEditor.getState().setMode('select')
    return releaseReadOnly
  }, [isVersionPreviewMode])

  useEffect(() => {
    if (!isPreviewMode) setPreviewStageMode('3d')
  }, [isPreviewMode])

  const handleSceneReadyChange = useCallback((ready: boolean) => {
    setIsViewerSceneReady(ready)
  }, [])

  const isEditorSceneLoading =
    isSceneLoading || !hasLoadedInitialScene || loadedFrom === null || loadedFrom.onLoad !== onLoad
  const isSceneDataLoading = isLoading || isEditorSceneLoading
  const { showLoader, sceneData } = useSceneLoader({
    isHostLoading: isLoading,
    isSceneDataLoading: isEditorSceneLoading,
    isViewerSceneReady,
    hasLoadError: sceneLoadError != null,
    loadKey: `${sceneLoadGeneration}:${sceneReadyKey}`,
  })

  // The useAutoFrame emit can be clobbered by the level-follow effect's
  // first-run pivot rest on fast (client-side navigation) loads. Re-emitting
  // here is the last word after every load-driven camera effect has run.
  // Once per load: a remounted viewer reports ready again, but only a new
  // load reframes; remounted controls rest their own pivot on the level.
  // A readiness fallback that took the loader down counts as ready here.
  const framedSceneReadyKeyRef = useRef<number | null>(null)
  useEffect(() => {
    if (showLoader || framedSceneReadyKeyRef.current === sceneReadyKey) return
    framedSceneReadyKeyRef.current = sceneReadyKey
    const nodes = useScene.getState().nodes
    if (Object.keys(nodes).length === 0) return
    const bounds = computeSceneBoundsXZ(nodes)
    emitter.emit('camera-controls:fit-scene', bounds ? { bounds } : {})
  }, [showLoader, sceneReadyKey])

  const visibleLoader =
    showLoader &&
    !hasPublishedScene &&
    !(
      isPreviewMode &&
      previewStageMode === '2d' &&
      !isLoading &&
      !isSceneLoading &&
      hasLoadedInitialScene
    )

  useEffect(() => {
    onLoaderChange?.(visibleLoader)
  }, [visibleLoader, onLoaderChange])

  const firstPersonPreviousLevelRef = useRef(useViewer.getState().selection.levelId)
  const wasFirstPersonModeRef = useRef(isFirstPersonMode)
  const firstPersonWasPreviewRef = useRef(isPreviewMode)

  useEffect(() => {
    const wasFirstPersonMode = wasFirstPersonModeRef.current
    const wasPreviewMode = firstPersonWasPreviewRef.current
    wasFirstPersonModeRef.current = isFirstPersonMode
    firstPersonWasPreviewRef.current = isPreviewMode

    if (isFirstPersonMode && !wasFirstPersonMode) {
      const viewer = useViewer.getState()
      firstPersonPreviousLevelRef.current = viewer.selection.levelId
      viewer.setCameraMode('perspective')
      viewer.setWallMode('up')
      viewer.setWalkthroughMode(true)
      viewer.setSelection({ selectedIds: [], zoneId: null })
      return
    }

    if (!(wasFirstPersonMode && !isFirstPersonMode)) return

    const viewer = useViewer.getState()
    const previousLevelId = firstPersonPreviousLevelRef.current
    firstPersonPreviousLevelRef.current = null
    viewer.setWalkthroughMode(false)

    // Leaving Preview has already restored the editor's complete selection.
    if ((wasPreviewMode && !isPreviewMode) || !previousLevelId) return

    const previousLevelNode = useScene.getState().nodes[previousLevelId]
    if (previousLevelNode?.type === 'level') {
      viewer.setSelection({
        levelId: previousLevelId,
        zoneId: null,
        selectedIds: [],
      })
    }
  }, [isFirstPersonMode, isPreviewMode])

  // The viewer's walkthrough says how the first-person camera moves, for the
  // viewer-side consumers that tell a walk from a drone flight.
  const firstPersonMovementMode = useEditor((s) => s.firstPersonMovementMode)
  useEffect(() => {
    if (isFirstPersonMode) useViewer.getState().setWalkthroughMovement(firstPersonMovementMode)
  }, [isFirstPersonMode, firstPersonMovementMode])

  const previewViewerContent = (
    <Viewer
      defaultRender={EDITOR_DEFAULT_RENDER}
      disablePostFx={disablePostFx}
      hoverStyles={EDITOR_HOVER_STYLES}
      onBreadcrumb={onViewerBreadcrumb}
      onTelemetry={onViewerTelemetry}
      renderContext="editor"
      selectionManager="custom"
    >
      <ExportManager />
      <ViewerSelectionManager />
      <ParametricViewerRooms />
      <CeilingSystem />
      <RoofEditSystem />
      <StairEditSystem />
      {isFirstPersonMode && <FirstPersonControls />}
      <CustomCameraControls />
      <EditorThreeContextBridge />
      <ThumbnailGenerator onThumbnailCapture={onThumbnailCapture} />
      <VectorEdgeExtractor />
      <InteractiveSystem />
      {presentationsReady ? <ViewerPresentations /> : null}
    </Viewer>
  )

  const loadingOverlay = showLoader ? (
    <div className="absolute inset-0 z-50" data-scene-loading>
      {sceneLoadError ? (
        <SceneLoadFailure error={sceneLoadError} onRetry={retrySceneLoad} />
      ) : (
        (loadingSlot ?? <SceneLoader className="bg-background" />)
      )}
    </div>
  ) : null

  const viewerCanvas = (
    <ViewerCanvas
      disablePostFx={disablePostFx}
      pointAsk={pointAsk}
      hintBelowTopMenu={topMenuShown}
      hasLoadedInitialScene={hasLoadedInitialScene}
      isFirstPersonMode={isFirstPersonMode}
      isLoading={isLoading}
      isSceneDataLoading={isSceneDataLoading}
      isStudioMode={isStudioMode}
      isVersionPreviewMode={isVersionPreviewMode}
      loadingOverlay={loadingOverlay}
      onSceneReadyChange={handleSceneReadyChange}
      onThumbnailCapture={onThumbnailCapture}
      onViewerBreadcrumb={onViewerBreadcrumb}
      onViewerTelemetry={onViewerTelemetry}
      presentationsReady={presentationsReady}
      sceneDataPending={!showLoader && sceneData === 'loading'}
      sceneReadyKey={sceneReadyKey}
      showLoader={showLoader}
      viewerSceneSlot={viewerSceneSlot}
      floorplanSceneSlot={floorplanSceneSlot}
      immersive={immersive}
    />
  )

  // ── V2 layout ──
  if (layoutVersion === 'v2') {
    // Registered host panels join the host's `sidebarTabs` as first-class tabs.
    // Explicit tabs keep precedence because they are already in the map first.
    const tabMap = new Map<string, SidebarTab & { component: React.ComponentType }>(
      sidebarTabs?.map((t) => [t.id, t]) ?? [],
    )
    for (const p of hostRailPanels) {
      if (!tabMap.has(p.id)) {
        tabMap.set(p.id, { id: p.id, label: p.label, icon: p.icon, component: p.component })
      }
    }

    // The project's plugins fold into the one Plugins entry, whose panel lists them.
    const hasPluginsEntry = hostRailPanels.some((p) => p.id === PLUGINS_MANAGER_PANEL_ID)
    const pluginsHeading = i18n._({ id: 'editor.sidebar.sideMenu.plugins', message: 'Plugins' })
    // A plugin that names a section of its own keeps its own entry there.
    const isListedPlugin = (p: (typeof hostRailPanels)[number]) =>
      hasPluginsEntry && p.pluginId !== undefined && p.section === pluginsHeading
    const listedPlugins = hostRailPanels
      .filter(isListedPlugin)
      .map((p) => ({ id: p.id, label: p.label, icon: p.icon }))

    const renderTabContent = (tabId: string) => {
      if (tabId === PLUGINS_MANAGER_PANEL_ID) {
        return <PluginsMenuPanel plugins={listedPlugins} />
      }
      // Built-in panels
      if (tabId === 'site') {
        return <SitePanel {...sitePanelProps} />
      }
      if (tabId === 'settings') {
        return <SettingsPanel {...settingsPanelProps} />
      }
      // External tabs (AI chat, catalog, etc.)
      const tab = tabMap.get(tabId)
      if (!tab) return null
      const Component = tab.component
      return <Component />
    }

    const tabBarTabs = [
      ...(sidebarTabs?.map(
        ({
          id,
          label,
          mobileDefaultSnap,
          mobileIcon,
          icon,
          noPanel,
          section,
          menuActions,
          menuNested,
        }) => ({
          id,
          label,
          mobileDefaultSnap,
          mobileIcon,
          icon,
          noPanel,
          section,
          menuActions,
          menuNested,
        }),
      ) ?? []),
      // Host panels appear after the explicit tabs in the rail. The icon
      // doubles as the mobile icon; a half-height sheet is a sensible default.
      // Plugins is one entry: a panel listing the project's plugins and the
      // directory, so the menu keeps its room for the host's footer.
      ...hostRailPanels.map((p) =>
        p.id === PLUGINS_MANAGER_PANEL_ID
          ? {
              id: p.id,
              label: p.label,
              menuOwnLabel: i18n._({
                id: 'editor.sidebar.plugins.browse',
                message: 'Browse plugins',
              }),
              section: pluginsMenuSection ?? p.section,
              mobileDefaultSnap: 0.5,
              mobileIcon: p.icon,
              icon: p.icon,
            }
          : {
              id: p.id,
              label: p.label,
              section: p.section,
              menuParent: isListedPlugin(p) ? PLUGINS_MANAGER_PANEL_ID : undefined,
              mobileDefaultSnap: 0.5,
              mobileIcon: p.icon,
              icon: p.icon,
              noPanel: p.noPanel,
              onSelect: p.onSelect,
              stageActive: p.stageActive,
              onDeselect: p.onDeselect,
            },
      ),
    ]

    return (
      <>
        <FloorplanModeCoordinator />
        <CeilingTopsSync />
        {!isLoading && isPreviewMode ? (
          <PreviewStage
            isFirstPersonMode={isFirstPersonMode}
            isVersionPreviewMode={isVersionPreviewMode}
            loadingOverlay={loadingOverlay}
            mode={previewStageMode}
            onModeChange={setPreviewStageMode}
            pointAsk={pointAsk}
            projectName={projectName}
            showLoader={visibleLoader}
            viewerContent={previewViewerContent}
          />
        ) : (
          <>
            <EditorLayoutV2
              navbarSlot={navbarSlot}
              overlays={
                <>
                  <SceneRegion>
                    {!(isCaptureMode || stageOverlay) && <FloatingLevelSelector />}
                    {!(isVersionPreviewMode || isCaptureMode || isStudioMode) &&
                      (dockMenuOnTop ? (
                        // Own row under the toolbar, below the level selector's opening list (z-20).
                        // No transform: the menu's fixed pill must anchor to the scene region.
                        <div className="pointer-events-none absolute inset-x-0 top-14 z-10 flex justify-center">
                          <div className="pointer-events-auto">
                            <ActionMenu inline placement="top" pointAskIcon={pointAskIcon} />
                          </div>
                        </div>
                      ) : (
                        <div className="pointer-events-auto">
                          <ActionMenu placement={actionMenuPlacement} pointAskIcon={pointAskIcon} />
                        </div>
                      ))}
                    {sceneOverlay}
                  </SceneRegion>
                  {/* The inspector and the shortcuts card share one right column. */}
                  <InspectorRegion>
                    <RightStack
                      belowTopMenu={topMenuShown}
                      reserveBottomMenu={!dockMenuOnTop}
                      helper={isCaptureMode ? null : <HelperManager pointAsk={pointAsk} />}
                      inspector={
                        isVersionPreviewMode || isCaptureMode || isStudioMode ? null : (
                          <PanelManager
                            inspectorFooter={inspectorFooter}
                            multiSelectionFooter={multiSelectionFooter}
                          />
                        )
                      }
                    />
                  </InspectorRegion>
                  {/* Capture mode drives walk / drone from its own overlay, which
                      owns the framing chrome — the walkthrough HUD would both
                      clutter the frame and offer a second, conflicting exit. */}
                  {isFirstPersonMode && !isCaptureMode && (
                    <FirstPersonOverlay
                      onExit={() => useEditor.getState().setFirstPersonMode(false)}
                    />
                  )}
                  {viewerBanner}
                  <SceneUpgradeNotice />
                  {projectId ? <SnapshotCaptureOverlay projectId={projectId} /> : null}
                </>
              }
              renderTabContent={renderTabContent}
              sidebarOverlay={sidebarOverlay}
              columnTabId={columnTabId}
              sideMenuFooter={sideMenuFooter}
              sidebarTabs={tabBarTabs}
              stageOverlay={stageOverlay}
              viewBar={viewBar}
              viewerContent={viewerCanvas}
              viewerToolbarLeft={viewerToolbarLeft}
              viewerToolbarRight={viewerToolbarRight}
            />
            <EditorCommands />
            <CommandPalette emptyAction={commandPaletteEmptyAction} />
          </>
        )}
      </>
    )
  }

  // ── V1 layout (existing) ──
  // p-3 (12px) padding on root + gap-3 (12px) between sidebar and viewer + sidebar width
  const LAYOUT_PADDING = 12
  const LAYOUT_GAP = 12
  const overlayLeft = LAYOUT_PADDING + (isSidebarCollapsed ? 8 : sidebarWidth) + LAYOUT_GAP

  return (
    <div className="flex h-full w-full gap-3 bg-neutral-100 p-3 text-foreground">
      <FloorplanModeCoordinator />
      <CeilingTopsSync />
      {!isLoading && isPreviewMode ? (
        <PreviewStage
          isFirstPersonMode={isFirstPersonMode}
          isVersionPreviewMode={isVersionPreviewMode}
          loadingOverlay={loadingOverlay}
          mode={previewStageMode}
          onModeChange={setPreviewStageMode}
          pointAsk={pointAsk}
          projectName={projectName}
          showLoader={visibleLoader}
          viewerContent={previewViewerContent}
        />
      ) : (
        <>
          {/* Sidebar */}
          <SidebarSlot>
            <AppSidebar
              appMenuButton={appMenuButton}
              commandPaletteEmptyAction={commandPaletteEmptyAction}
              extraPanels={extraSidebarPanels}
              settingsPanelProps={settingsPanelProps}
              sidebarTop={sidebarTop}
              sitePanelProps={sitePanelProps}
            />
          </SidebarSlot>

          {/* Viewer area */}
          <div className="relative flex-1 overflow-hidden rounded-xl">{viewerCanvas}</div>

          {/* Fixed UI overlays scoped to the viewer area */}
          <ViewerOverlays left={overlayLeft}>
            <InspectorRegion>
              <div className="pointer-events-auto">
                <ActionMenu placement={actionMenuPlacement} pointAskIcon={pointAskIcon} />
              </div>
              <RightStack
                helper={<HelperManager pointAsk={pointAsk} />}
                inspector={<PanelManager />}
                reserveBottomMenu={actionMenuPlacement !== 'top' || isMobile}
              />
            </InspectorRegion>
            <RiserDiagramPanel />
            {isFirstPersonMode && (
              <FirstPersonOverlay onExit={() => useEditor.getState().setFirstPersonMode(false)} />
            )}
          </ViewerOverlays>
        </>
      )}
    </div>
  )
}

// A fixed inspector must not sit over the schedule or its Apply button.
function InspectorRegion({ children }: { children: ReactNode }) {
  const layout = useActiveViewLayout()
  return paneOfView(layout, DATA_VIEW) === null ? children : <SceneRegion>{children}</SceneRegion>
}

function EditorFrame(props: EditorProps) {
  return (
    <Profiler id="editor" onRender={recordEditorRender}>
      <FloorplanDimensionHitsGate>
        <EditorContent {...props} />
      </FloorplanDimensionHitsGate>
    </Profiler>
  )
}

function LocalizedEditor(props: EditorProps & { locale: string }) {
  const i18n = useMemo(() => createI18n({ locale: props.locale }), [props.locale])

  return (
    <PascalI18nProvider i18n={i18n}>
      <EditorFrame {...props} />
    </PascalI18nProvider>
  )
}

export default function Editor(props: EditorProps) {
  return props.locale ? (
    <LocalizedEditor {...props} locale={props.locale} />
  ) : (
    <EditorFrame {...props} />
  )
}
