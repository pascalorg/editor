'use client'

import { type AnyNode, type AnyNodeId, type BuildingNode, emitter, type GuideNode, inspectionInfo, type LevelNode, type ScanNode, type SiteNode, queryNodes, useNodesOfKind, useScene, useSceneNodeSelector, type ZoneNode, useLocale, usePascalI18n, nodeAt } from '@pascal-app/core'
import { selectSceneRoot } from '@pascal-app/core/site-placement'
import { useViewer } from '@pascal-app/viewer'
import {
  Camera,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Boxes,
  Group,
  LayoutGrid,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pentagon,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { AnimatePresence, LayoutGroup, motion } from 'motion/react'
import {
  type ComponentType,
  lazy,
  memo,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { nodeRegistry } from '@pascal-app/core'

/** The site kind's inspector (`parametrics.customPanel`), mounted under the Site header. */
const SiteKindPanel = lazy(async () => {
  const def = nodeRegistry.get('site') as
    | { parametrics?: { customPanel?: () => Promise<{ default: ComponentType }> } }
    | undefined
  const loader = def?.parametrics?.customPanel
  if (!loader) return { default: () => null }
  return loader()
})
import { useShallow } from 'zustand/react/shallow'
import { ColorDot } from './../../../../../components/ui/primitives/color-dot'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@pascal-app/viewer/ui'
import {
  buildLevelDuplicateCreateOps,
  type LevelDuplicatePreset,
} from '@pascal-app/core/building'
import { addStoreyOnTop } from './../../../../../lib/add-storey'
import { commitOrSay } from './../../../../../lib/commit-or-say'
import { offerExteriorWallCopy } from './../../../../../components/ui/level-wall-copy-prompt'
import { deleteLevelWithFallbackSelection, navigateToLevel } from './../../../../../lib/level-selection'
import { formatAreaLabel, getAreaUnitLabel, getLinearUnitLabel, metersToLinearUnit, squareMetersToAreaUnit } from '@pascal-app/core'
import { createLocalGuideImage, createLocalScan } from './../../../../../lib/local-guide-image'
import { editorHostTreeChildrenRegistry } from './../../../../../lib/host-tree-children'
import { roofRefusalWords } from './../../../../../lib/roof-refusal'
import { requestRoomDeletion } from './../../../../../lib/room-structure-commands'
import {
  selectZoneOrRoom,
  useZoneSelected,
} from './../../../../../lib/room-zone-routing'
import { createUnitInBuilding, toggleZoneMembership } from './../../../../../lib/units'
import { cn } from './../../../../../lib/utils'
import useEditor from './../../../../../store/use-editor'
import useFloorplanMode from './../../../../../store/use-floorplan-mode'
import { useUploadStore } from '../../../../../store/use-upload'
import { SliderControl } from '../../../controls/slider-control'
import { LevelDuplicateDialog } from '../../../level-duplicate-dialog'
import { CollectionsSection } from './collection-tree-node'
import { InlineRenameInput, RoomRenameInput } from './inline-rename-input'
import { ZoneMembershipCheckbox } from './zone-membership-checkbox'
import { focusTreeNode, TreeNode, TreeNodeWrapper } from './tree-node'
import { TreeNodeDragProvider } from './tree-node-drag'
import type { EditDraft } from './object-details'
import { ObjectDrafts } from './object-drafts'
import { TreeRows } from './tree-page'
import { focusSystem, useBimFocus } from '../../../../editor/bim-systems'
import { resolveTreeChildIds } from './tree-structure'
import { zoneDefaultName } from './default-names'
import { nodeLabelDescriptor } from '../../../../../i18n/node-messages'
import { authoredLevelName, localizedLevelName } from '@pascal-app/viewer/ui'

// ============================================================================
// PROPERTY LINE SECTION
// ============================================================================

function calculatePerimeter(points: Array<[number, number]>): number {
  if (points.length < 2) return 0
  let perimeter = 0
  for (let i = 0; i < points.length; i++) {
    const [x1, z1] = points[i]!
    const [x2, z2] = points[(i + 1) % points.length]!
    perimeter += Math.sqrt((x2 - x1) ** 2 + (z2 - z1) ** 2)
  }
  return perimeter
}

function calculatePolygonArea(polygon: Array<[number, number]>): number {
  if (polygon.length < 3) return 0
  let area = 0
  const n = polygon.length
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    const [currentX, currentY] = polygon[i]!
    const [nextX, nextY] = polygon[j]!
    area += currentX * nextY
    area -= nextX * currentY
  }
  return Math.abs(area) / 2
}

function useSiteNode(): SiteNode | null {
  const sites = useNodesOfKind('site')
  const rootNodeIds = useScene((state) => (sites.length > 1 ? state.rootNodeIds : null))
  return selectSceneRoot(sites, rootNodeIds)
}

const PropertyLineSection = memo(function PropertyLineSection() {
  const i18n = usePascalI18n()
  const siteNode = useSiteNode()
  const updateNode = useScene((state) => state.updateNode)
  const mode = useEditor((state) => state.mode)
  const setMode = useEditor((state) => state.setMode)
  const viewerUnit = useViewer((state) => state.unit)

  if (!siteNode) return null

  const points = siteNode.polygon?.points ?? []
  const area = calculatePolygonArea(points)
  const perimeter = calculatePerimeter(points)
  const isEditing = mode === 'edit'

  // Property-line coordinates and readouts follow the metric/imperial toggle.
  const isImperial = viewerUnit === 'imperial'
  const linearLabel = getLinearUnitLabel(viewerUnit)
  const toDisplayLinear = (meters: number) => metersToLinearUnit(meters, viewerUnit)
  const displayArea = squareMetersToAreaUnit(area, viewerUnit)
  const displayPerimeter = toDisplayLinear(perimeter)

  const handleToggleEdit = () => {
    setMode(isEditing ? 'select' : 'edit')
  }

  const handlePointChange = (index: number, axis: 0 | 1, value: number) => {
    const newPoints = [...points.map((p) => [...p] as [number, number])]
    newPoints[index]![axis] = value
    updateNode(siteNode.id, {
      polygon: { type: 'polygon' as const, points: newPoints },
    })
  }

  const handleAddPoint = () => {
    const lastPoint = points[points.length - 1]
    const firstPoint = points[0]
    if (!(lastPoint && firstPoint)) return

    const newPoint: [number, number] = [
      (lastPoint[0] + firstPoint[0]) / 2,
      (lastPoint[1] + firstPoint[1]) / 2,
    ]
    const newPoints = [...points, newPoint]
    updateNode(siteNode.id, {
      polygon: { type: 'polygon' as const, points: newPoints },
    })
  }

  const handleDeletePoint = (index: number) => {
    if (points.length <= 3) return
    const newPoints = points.filter((_, i) => i !== index)
    updateNode(siteNode.id, {
      polygon: { type: 'polygon' as const, points: newPoints },
    })
  }

  return (
    <div className="relative border-border/50 border-b">
      {/* Vertical tree line */}
      <div className="absolute top-0 bottom-0 left-[21px] w-px bg-border/50" />

      {/* Header */}
      <div className="relative flex items-center justify-between py-2 pr-3 pl-10">
        {/* Horizontal branch line */}
        <div className="absolute top-1/2 left-[21px] h-px w-4 bg-border/50" />

        <div className="flex items-center gap-2">
          <Pentagon className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium text-sm">{i18n._({ id: 'editor.sidebar.panels.sitePanel.propertyLine', message: 'Property Line' })}</span>
        </div>
        <button
          className={cn(
            'flex h-6 w-6 cursor-pointer items-center justify-center rounded transition-colors',
            isEditing
              ? 'bg-orange-500/20 text-orange-700 dark:text-orange-400'
              : 'text-muted-foreground hover:bg-accent',
          )}
          onClick={handleToggleEdit}
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Measurements */}
      <div className="relative flex gap-3 pr-3 pb-2 pl-10">
        <div className="text-muted-foreground text-xs">
          {i18n._({ id: 'editor.sidebar.panels.sitePanel.area', message: 'Area:' })}{' '}
          <span className="text-foreground">
            {displayArea.toFixed(1)} {getAreaUnitLabel(viewerUnit)}
          </span>
        </div>
        <div className="text-muted-foreground text-xs">
          {i18n._({ id: 'editor.sidebar.panels.sitePanel.perimeter', message: 'Perimeter:' })}{' '}
          <span className="text-foreground">
            {displayPerimeter.toFixed(1)} {linearLabel}
          </span>
        </div>
      </div>

      {/* Vertex list (shown when editing) */}
      {isEditing && (
        <div className="relative pr-3 pb-2 pl-10">
          <div className="flex flex-col gap-1">
            {points.map((point, index) => (
              <div className="flex items-center gap-1.5 text-xs" key={index}>
                <span className="w-4 shrink-0 text-right text-muted-foreground">{index + 1}</span>
                <SliderControl
                  className="h-6 min-w-0 flex-1 px-1.5"
                  label="X"
                  onChange={(value) => handlePointChange(index, 0, value)}
                  precision={2}
                  step={0.5}
                  unit="m"
                  value={point[0]}
                />
                <SliderControl
                  className="h-6 min-w-0 flex-1 px-1.5"
                  label="Z"
                  onChange={(value) => handlePointChange(index, 1, value)}
                  precision={2}
                  step={0.5}
                  unit="m"
                  value={point[1]}
                />
                <button
                  className={cn(
                    'flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded',
                    points.length > 3
                      ? 'text-muted-foreground hover:bg-red-500/20 hover:text-red-600 dark:hover:text-red-400'
                      : 'cursor-not-allowed text-muted-foreground/30',
                  )}
                  disabled={points.length <= 3}
                  onClick={() => handleDeletePoint(index)}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
          <button
            className="mt-1.5 flex cursor-pointer items-center gap-1 rounded px-2 py-1 text-muted-foreground text-xs transition-colors hover:bg-raised hover:text-foreground"
            onClick={handleAddPoint}
          >
            <Plus className="h-3 w-3" />
            {i18n._({ id: 'editor.sidebar.panels.sitePanel.addPoint', message: 'Add point' })}
          </button>
        </div>
      )}
    </div>
  )
})

// ============================================================================
// SITE PHASE VIEW - Property line + building buttons
// ============================================================================

const CameraPopover = memo(function CameraPopover({
  nodeId,
  hasCamera,
  open,
  onOpenChange,
  buttonClassName,
}: {
  nodeId: AnyNodeId
  hasCamera: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  buttonClassName?: string
}) {
  const i18n = usePascalI18n()
  const updateNode = useScene((state) => state.updateNode)
  return (
    <Popover onOpenChange={onOpenChange} open={open}>
      <PopoverTrigger asChild>
        <button
          className={cn(
            'relative flex h-6 w-6 cursor-pointer items-center justify-center rounded',
            buttonClassName,
          )}
          onClick={(e) => e.stopPropagation()}
          title={i18n._({ id: 'editor.sidebar.panels.sitePanel.cameraSnapshot', message: 'Camera snapshot' })}
        >
          <Camera className="h-3.5 w-3.5" />
          {hasCamera && (
            <span className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-primary" />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-auto p-1"
        onClick={(e) => e.stopPropagation()}
        side="right"
      >
        <div className="flex flex-col gap-0.5">
          {hasCamera && (
            <button
              className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
              onClick={(e) => {
                e.stopPropagation()
                emitter.emit('camera-controls:view', { nodeId })
                onOpenChange(false)
              }}
            >
              <Camera className="h-3.5 w-3.5" />
              {i18n._({ id: 'editor.sidebar.panels.sitePanel.viewSnapshot', message: 'View snapshot' })}
            </button>
          )}
          <button
            className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
            onClick={(e) => {
              e.stopPropagation()
              emitter.emit('camera-controls:capture', { nodeId })
              onOpenChange(false)
            }}
          >
            <Camera className="h-3.5 w-3.5" />
            {hasCamera ? i18n._({ id: 'editor.sidebar.panels.sitePanel.updateSnapshot', message: 'Update snapshot' }) : i18n._({ id: 'editor.sidebar.panels.sitePanel.takeSnapshot', message: 'Take snapshot' })}
          </button>
          {hasCamera && (
            <button
              className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-destructive hover:text-destructive-foreground"
              onClick={(e) => {
                e.stopPropagation()
                updateNode(nodeId, { camera: undefined })
                onOpenChange(false)
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {i18n._({ id: 'editor.sidebar.panels.sitePanel.clearSnapshot', message: 'Clear snapshot' })}
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
})

const ReferenceItem = memo(function ReferenceItem({
  refNode,
  isLastRow,
  setSelectedReferenceId,
  handleDelete,
}: {
  refNode: ScanNode | GuideNode
  isLastRow: boolean
  setSelectedReferenceId: (id: string) => void
  handleDelete: (id: string, e: React.MouseEvent) => void
}) {
  const i18n = usePascalI18n()
  const [isEditing, setIsEditing] = useState(false)
  const [isExpanded, setIsExpanded] = useState(true)
  const updateNode = useScene((state) => state.updateNode)
  const selectedReferenceId = useEditor((state) => state.selectedReferenceId)
  const isCapture = refNode.type === 'scan'
  const isVisible = refNode.visible !== false
  useSyncExternalStore(
    editorHostTreeChildrenRegistry.subscribe,
    editorHostTreeChildrenRegistry.getSnapshot,
    editorHostTreeChildrenRegistry.getSnapshot,
  )
  const hostChildren = isCapture
    ? editorHostTreeChildrenRegistry.childrenForKind(refNode.type)
    : undefined
  const hasHostChildren = Boolean(hostChildren?.hasChildren(refNode))
  const HostChildren = hasHostChildren ? hostChildren?.component : undefined

  const handleSelect = () => {
    setSelectedReferenceId(refNode.id)
    useViewer.getState().setSelection({ selectedIds: [], zoneId: null })
  }

  const handleDoubleClick = () => {
    focusTreeNode(refNode.id as AnyNodeId)
  }

  return (
    <div className="relative flex flex-col">
      <div
        className={cn(
          'group/ref relative flex h-7 cursor-pointer select-none items-center pr-2 text-xs transition-colors hover:bg-raised/60',
          selectedReferenceId === refNode.id && 'bg-raised text-foreground',
          !isVisible && 'opacity-50',
        )}
        onClick={handleSelect}
        onDoubleClick={handleDoubleClick}
      >
        <div
          className={cn(
            'pointer-events-none absolute z-10 w-px bg-border/50',
            isLastRow && !(hasHostChildren && isExpanded) ? 'top-0 bottom-1/2' : 'top-0 bottom-0',
          )}
          style={{ left: 45 }}
        />
        <div
          className="pointer-events-none absolute top-1/2 z-10 h-px bg-border/50"
          style={{ left: 45, width: 8 }}
        />

        {isCapture ? (
          <button
            className="z-20 ml-[52px] flex h-4 w-4 shrink-0 items-center justify-center"
            onClick={(event) => {
              event.stopPropagation()
              if (hasHostChildren) setIsExpanded((expanded) => !expanded)
            }}
            type="button"
          >
            {hasHostChildren ? (
              <ChevronRight
                className={cn('h-3 w-3 transition-transform', isExpanded && 'rotate-90')}
              />
            ) : null}
          </button>
        ) : null}

        <div
          className={cn(
            'flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 py-0 text-muted-foreground group-hover/ref:text-foreground',
            !isCapture && 'pl-[60px]',
          )}
        >
          {isCapture ? (
            <img
              alt={i18n._({ id: 'editor.sidebar.panels.sitePanel.capture', message: 'Capture' })}
              className="h-3.5 w-3.5 shrink-0 object-contain opacity-70 transition-opacity group-hover/ref:opacity-100"
              src="/icons/mesh.webp"
            />
          ) : (
            <img
              alt={i18n._({ id: 'editor.sidebar.panels.sitePanel.guide', message: 'Guide' })}
              className="h-3.5 w-3.5 shrink-0 object-contain opacity-70 transition-opacity group-hover/ref:opacity-100"
              src="/icons/floorplan.webp"
            />
          )}
          <InlineRenameInput
            defaultName={isCapture ? 'Capture' : 'Guide Image'}
            isEditing={isEditing}
            nodeId={refNode.id}
            onStartEditing={() => setIsEditing(true)}
            onStopEditing={() => setIsEditing(false)}
          />
        </div>

        {isCapture ? (
          <button
            className="z-20 flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-black/5 hover:text-foreground group-hover/ref:opacity-100 dark:hover:bg-white/10"
            onClick={(event) => {
              event.stopPropagation()
              updateNode(refNode.id, { visible: !isVisible })
            }}
            title={isVisible ? i18n._({ id: 'editor.sidebar.panels.sitePanel.hide', message: 'Hide' }) : i18n._({ id: 'editor.sidebar.panels.sitePanel.show', message: 'Show' })}
            type="button"
          >
            {isVisible ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
          </button>
        ) : null}
        <button
          className="z-20 flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-black/5 hover:text-foreground group-hover/ref:opacity-100 dark:hover:bg-white/10"
          onClick={(e) => handleDelete(refNode.id, e)}
          title={i18n._({ id: 'editor.sidebar.panels.sitePanel.delete', message: 'Delete' })}
          type="button"
        >
          <Trash2 className="h-3 w-3" />
        </button>
      </div>
      {isExpanded && HostChildren ? (
        <HostChildren depth={3} nodeId={refNode.id} parentVisible={isVisible} />
      ) : null}
    </div>
  )
})

const MAX_FILE_SIZE = 200 * 1024 * 1024 // 200MB

interface LevelReferencesProps {
  levelId: string
  isLastLevel?: boolean
  projectId?: string
  onUploadAsset?: (projectId: string, levelId: string, file: File, type: 'scan' | 'guide') => void
  onDeleteAsset?: (projectId: string, url: string) => void
}

const LevelReferences = memo(function LevelReferences({
  levelId,
  isLastLevel,
  projectId,
  onUploadAsset,
  onDeleteAsset,
}: LevelReferencesProps) {
  const i18n = usePascalI18n()
  const createNode = useScene((s) => s.createNode)
  const deleteNode = useScene((s) => s.deleteNode)
  const setSelection = useViewer((s) => s.setSelection)
  const setShowGuides = useViewer((s) => s.setShowGuides)
  const setShowScans = useViewer((s) => s.setShowScans)
  const scans = useNodesOfKind('scan')
  const guides = useNodesOfKind('guide')
  // The kind subscriptions invalidate this indexed read while preserving mixed reference order.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scans and guides are the query's immutable inputs
  const references = useMemo(
    () =>
      queryNodes<ScanNode | GuideNode>(useScene.document.view().nodes, {
        type: ['scan', 'guide'],
        parentId: levelId,
      }),
    [scans, guides, levelId],
  )
  const setSelectedReferenceId = useEditor((s) => s.setSelectedReferenceId)
  const uploadState = useUploadStore((s) => s.uploads[levelId])
  const clearUpload = useUploadStore((s) => s.clearUpload)

  const uploading =
    uploadState?.status === 'preparing' ||
    uploadState?.status === 'uploading' ||
    uploadState?.status === 'confirming'
  const uploadingType = uploadState?.assetType ?? null
  const uploadError = uploadState?.error ?? null
  const progress = uploadState?.progress ?? 0

  const scanInputRef = useRef<HTMLInputElement>(null)

  const handleAddAsset = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''

    // Auto-detect type based on file extension/mime type
    const isScan =
      file.name.toLowerCase().endsWith('.glb') || file.name.toLowerCase().endsWith('.gltf')
    const isImage = file.type.startsWith('image/')
    const type = isScan ? 'scan' : 'guide'

    if (!(isScan || isImage)) {
      useUploadStore.getState().startUpload(levelId, type, file.name)
      useUploadStore
        .getState()
        .setError(levelId, 'Invalid file type. Please upload a .glb/.gltf scan or an image.')
      return
    }

    if (file.size > MAX_FILE_SIZE) {
      useUploadStore.getState().startUpload(levelId, type, file.name)
      useUploadStore
        .getState()
        .setError(
          levelId,
          `File is too large (${(file.size / 1024 / 1024).toFixed(0)} MB). Maximum size is 200 MB.`,
        )
      return
    }

    if (isImage) {
      useUploadStore.getState().startUpload(levelId, 'guide', file.name)
      useUploadStore.getState().setStatus(levelId, 'uploading')

      try {
        const guide = await createLocalGuideImage({ createNode, file, levelId })
        setShowGuides(true)
        setSelectedReferenceId(guide.id)
        setSelection({ selectedIds: [], zoneId: null })
        useUploadStore.getState().setResult(levelId, guide.url)
        window.setTimeout(() => useUploadStore.getState().clearUpload(levelId), 600)
      } catch {
        useUploadStore.getState().setError(levelId, 'Could not add that guide image.')
      }
      return
    }

    if (!onUploadAsset) {
      useUploadStore.getState().startUpload(levelId, 'scan', file.name)
      useUploadStore.getState().setStatus(levelId, 'uploading')

      try {
        const { scan, url } = await createLocalScan({ createNode, file, levelId })
        setShowScans(true)
        setSelectedReferenceId(scan.id)
        setSelection({ selectedIds: [], zoneId: null })
        useUploadStore.getState().setResult(levelId, url)
        window.setTimeout(() => useUploadStore.getState().clearUpload(levelId), 600)
      } catch {
        useUploadStore.getState().setError(levelId, 'Could not add that scan.')
      }
      return
    }

    if (!projectId) {
      useUploadStore.getState().startUpload(levelId, 'scan', file.name)
      useUploadStore.getState().setError(levelId, 'No active project. Please open a project first.')
      return
    }

    clearUpload(levelId)
    onUploadAsset(projectId, levelId, file, type)
  }

  const handleDelete = async (nodeId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    const refNode = useScene.getState().nodes[nodeId as AnyNodeId] as
      | ScanNode
      | GuideNode
      | undefined

    if (
      projectId &&
      refNode?.url &&
      (refNode.url.startsWith('http://') || refNode.url.startsWith('https://'))
    ) {
      onDeleteAsset?.(projectId, refNode.url)
    }
    deleteNode(nodeId as AnyNodeId)
  }

  const rows = [
    { type: 'upload' as const },
    ...references.map((ref) => ({ type: 'ref' as const, data: ref })),
  ]

  return (
    <div className="relative flex flex-col">
      {!isLastLevel && (
        <div
          className="pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-border/50"
          style={{ left: 21 }}
        />
      )}

      {rows.map((row, i) => {
        const isLastRow = i === rows.length - 1

        if (row.type === 'upload') {
          return (
            <div className="group/ref relative border-border/50 border-b" key="upload">
              <div
                className={cn(
                  'pointer-events-none absolute z-10 w-px bg-border/50',
                  isLastRow ? 'top-0 bottom-1/2' : 'top-0 bottom-0',
                )}
                style={{ left: 45 }}
              />
              <div
                className="pointer-events-none absolute top-1/2 z-10 h-px bg-border/50"
                style={{ left: 45, width: 8 }}
              />

              <button
                className="flex h-7 w-full cursor-pointer select-none items-center gap-2 py-0 pr-2 pl-[60px] text-left text-muted-foreground text-xs transition-colors hover:bg-raised/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                disabled={uploading}
                onClick={() => scanInputRef.current?.click()}
              >
                {uploading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                {uploading ? i18n._({
                      id: 'editor.sidebar.panels.sitePanel.uploadingProgress',
                      message:
                        '{assetType, select, guide {Uploading guide... {progress}%} other {Uploading scan... {progress}%}}',
                      values: { assetType: uploadingType, progress },
                    }) : i18n._({ id: 'editor.sidebar.panels.sitePanel.uploadScanFloorplan', message: 'Upload scan/floorplan' })}
              </button>

              <input
                accept=".glb,.gltf,image/jpeg,image/png,image/webp,image/gif"
                className="hidden"
                onChange={handleAddAsset}
                ref={scanInputRef}
                type="file"
              />
            </div>
          )
        }

        const ref = row.data as ScanNode | GuideNode
        return (
          <ReferenceItem
            handleDelete={handleDelete}
            isLastRow={isLastRow}
            key={ref.id}
            refNode={ref}
            setSelectedReferenceId={setSelectedReferenceId}
          />
        )
      })}

      {uploadError && (
        <div className="relative flex min-h-7 select-none items-center bg-destructive/5 py-1 pr-2 pl-[60px] text-[10px] text-destructive">
          <div
            className="pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-border/50"
            style={{ left: 45 }}
          />
          {uploadError}
        </div>
      )}
    </div>
  )
})

const LevelItem = memo(function LevelItem({
  level,
  levels,
  selectedLevelId,
  setSelection,
  updateNode,
  isLast,
  projectId,
  onUploadAsset,
  onDeleteAsset,
}: {
  level: LevelNode
  levels: LevelNode[]
  selectedLevelId: string | null
  setSelection: (selection: any) => void
  updateNode: (id: AnyNodeId, updates: Partial<AnyNode>) => void
  isLast?: boolean
  projectId?: string
  onUploadAsset?: (projectId: string, levelId: string, file: File, type: 'scan' | 'guide') => void
  onDeleteAsset?: (projectId: string, url: string) => void
}) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const [cameraPopoverOpen, setCameraPopoverOpen] = useState(false)
  const [duplicateDialogOpen, setDuplicateDialogOpen] = useState(false)
  const [isEditing, setIsEditing] = useState(false)
  const applyNodeChanges = useScene((s) => s.applyNodeChanges)
  const itemRef = useRef<HTMLDivElement>(null)
  const isSelected = selectedLevelId === level.id
  const canDeleteLevel = level.level !== 0
  const [isExpanded, setIsExpanded] = useState(isSelected)
  const buildingId =
    typeof level.parentId === 'string' && level.parentId.startsWith('building_')
      ? (level.parentId as BuildingNode['id'])
      : undefined

  const selectLevel = (levelId: LevelNode['id'], measure = true) => {
    if (measure) navigateToLevel(levelId, { buildingId })
    else setSelection(buildingId ? { buildingId, levelId } : { levelId })
  }

  useEffect(() => {
    setIsExpanded(isSelected)
  }, [isSelected])

  useEffect(() => {
    if (isSelected && itemRef.current) {
      itemRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [isSelected])

  const handleSelect = () => {
    selectLevel(level.id)
  }

  const handleDoubleClick = () => {
    focusTreeNode(level.id)
  }

  const handleDuplicateLevel = (preset: LevelDuplicatePreset = 'everything') => {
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
    selectLevel(newLevelId as LevelNode['id'], false)
    setDuplicateDialogOpen(false)
  }

  return (
    <div className="relative flex flex-col">
      <div
        className={cn(
          'group/level relative flex h-7 cursor-pointer select-none items-center pr-2 transition-all duration-200',
          isSelected
            ? 'bg-raised text-foreground'
            : 'text-muted-foreground hover:bg-raised/60 hover:text-foreground',
        )}
        data-level-row={level.id}
        onClick={handleSelect}
        onDoubleClick={handleDoubleClick}
        ref={itemRef}
      >
        {/* Vertical tree line */}
        <div
          className={cn(
            'pointer-events-none absolute left-[21px] z-10 w-px bg-border/50',
            isLast && !isExpanded ? 'top-0 bottom-1/2' : 'top-0 bottom-0',
          )}
        />
        {/* Horizontal branch line */}
        <div className="pointer-events-none absolute top-1/2 left-[21px] z-10 h-px w-[11px] bg-border/50" />
        <div
          className={cn(
            'pointer-events-none absolute top-[10px] left-[32px] z-10 h-[12px] w-4 transition-colors duration-200',
            isSelected ? 'bg-raised' : 'bg-background group-hover/level:bg-raised/60',
          )}
        />
        {/* Line down to children */}
        {isExpanded && (
          <div className="pointer-events-none absolute top-[16px] bottom-0 left-[45px] z-10 w-px bg-border/50" />
        )}

        <div className="relative z-20 flex h-7 items-center pr-1 pl-[28px]">
          <button
            aria-expanded={isExpanded}
            aria-label={
              isExpanded
                ? i18n._({ id: 'editor.layers.collapse', message: 'Collapse' })
                : i18n._({ id: 'editor.layers.expand', message: 'Expand' })
            }
            className="z-20 flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center bg-inherit"
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              if (isSelected) {
                setIsExpanded(!isExpanded)
              } else {
                selectLevel(level.id)
              }
            }}
          >
            {isExpanded ? (
              <ChevronDown className="h-3 w-3 text-muted-foreground" />
            ) : (
              <ChevronDown className="h-3 w-3 -rotate-90 text-muted-foreground" />
            )}
          </button>
        </div>

        <div className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 py-0 pl-0.5 text-sm">
          <img
            alt={i18n._({ id: 'editor.sidebar.panels.sitePanel.level', message: 'Level' })}
            className={cn(
              'h-4 w-4 shrink-0 object-contain transition-all duration-200',
              !isSelected && 'opacity-60 grayscale',
            )}
            src="/icons/level.webp"
          />
          <InlineRenameInput
            defaultName={localizedLevelName({ level: level.level }, i18n, locale)}
            displayName={localizedLevelName(level, i18n, locale)}
            editableName={(name) => authoredLevelName({ name, level: level.level })}
            isEditing={isEditing}
            nodeId={level.id}
            onStartEditing={() => setIsEditing(true)}
            onStopEditing={() => setIsEditing(false)}
          />
        </div>
        {/* Camera snapshot button */}
        <Popover onOpenChange={setCameraPopoverOpen} open={cameraPopoverOpen}>
          <PopoverTrigger asChild>
            <button
              className={cn(
                'relative mr-1 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 transition-colors group-hover/level:opacity-100',
                selectedLevelId === level.id
                  ? 'hover:bg-black/5 dark:hover:bg-white/10'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
              onClick={(e) => e.stopPropagation()}
              title={i18n._({ id: 'editor.sidebar.panels.sitePanel.cameraSnapshot', message: 'Camera snapshot' })}
            >
              <Camera className="h-3.5 w-3.5" />
              {level.camera && (
                <span className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-primary" />
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-auto p-1"
            onClick={(e) => e.stopPropagation()}
            side="right"
          >
            <div className="flex flex-col gap-0.5">
              {level.camera && (
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
                  onClick={(e) => {
                    e.stopPropagation()
                    emitter.emit('camera-controls:view', { nodeId: level.id })
                    setCameraPopoverOpen(false)
                  }}
                >
                  <Camera className="h-3.5 w-3.5" />
                  {i18n._({ id: 'editor.sidebar.panels.sitePanel.viewSnapshot', message: 'View snapshot' })}
                </button>
              )}
              <button
                className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
                onClick={(e) => {
                  e.stopPropagation()
                  emitter.emit('camera-controls:capture', { nodeId: level.id })
                  setCameraPopoverOpen(false)
                }}
              >
                <Camera className="h-3.5 w-3.5" />
                {level.camera ? i18n._({ id: 'editor.sidebar.panels.sitePanel.updateSnapshot', message: 'Update snapshot' }) : i18n._({ id: 'editor.sidebar.panels.sitePanel.takeSnapshot', message: 'Take snapshot' })}
              </button>
              {level.camera && (
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-destructive hover:text-destructive-foreground"
                  onClick={(e) => {
                    e.stopPropagation()
                    updateNode(level.id, { camera: undefined })
                    setCameraPopoverOpen(false)
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {i18n._({ id: 'editor.sidebar.panels.sitePanel.clearSnapshot', message: 'Clear snapshot' })}
                </button>
              )}
            </div>
          </PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger asChild>
            <button
              aria-label={i18n._({
                id: 'editor.layers.levelOptions',
                message: '{levelName} options',
                values: { levelName: localizedLevelName(level, i18n, locale) },
              })}
              className={cn(
                'mr-1 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 transition-colors group-hover/level:opacity-100',
                selectedLevelId === level.id
                  ? 'hover:bg-black/5 dark:hover:bg-white/10'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
              onClick={(e) => e.stopPropagation()}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-max min-w-48 max-w-72 p-1" side="right">
            <button
              className="flex w-full cursor-pointer items-center gap-2 rounded px-3 py-1.5 text-left text-sm transition-colors hover:bg-accent"
              onClick={() => handleDuplicateLevel()}
              title={i18n._({ id: 'editor.sidebar.panels.sitePanel.duplicateLevel', message: 'Duplicate level' })}
            >
              <Copy className="h-3.5 w-3.5" />
              {i18n._({ id: 'editor.sidebar.panels.sitePanel.duplicate', message: 'Duplicate' })}
            </button>
            <button
              className="flex w-full cursor-pointer items-center gap-2 rounded px-3 py-1.5 text-left text-sm transition-colors hover:bg-accent"
              onClick={() => setDuplicateDialogOpen(true)}
              title={i18n._({ id: 'editor.sidebar.panels.sitePanel.duplicateLevelWithOptions', message: 'Duplicate level with options' })}
            >
              <Copy className="h-3.5 w-3.5" />
              {i18n._({ id: 'editor.sidebar.panels.sitePanel.duplicateWithOptions', message: 'Duplicate with options...' })}
            </button>
            <button
              className="flex w-full items-center gap-2 rounded px-3 py-1.5 text-left text-sm transition-colors enabled:cursor-pointer enabled:hover:bg-accent enabled:hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!canDeleteLevel}
              onClick={() => deleteLevelWithFallbackSelection(level.id)}
              title={canDeleteLevel ? i18n._({ id: 'editor.sidebar.panels.sitePanel.deleteLevel', message: 'Delete level' }) : i18n._({ id: 'editor.sidebar.panels.sitePanel.theGroundLevelCannotBeDeleted', message: 'The ground level cannot be deleted' })}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {i18n._({ id: 'editor.sidebar.panels.sitePanel.delete', message: 'Delete' })}
            </button>
          </PopoverContent>
        </Popover>
      </div>
      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            animate={{ height: 'auto', opacity: 1 }}
            className="overflow-hidden"
            exit={{ height: 0, opacity: 0 }}
            initial={{ height: 0, opacity: 0 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.3 }}
          >
            <div className="relative border-border/50 border-b py-2 pr-3 pl-[60px]">
              <div className="pointer-events-none absolute top-0 bottom-0 left-[45px] z-10 w-px bg-border/50" />
              <SliderControl
                label={i18n._({ id: 'editor.sidebar.panels.sitePanel.baseElevation', message: 'Base elevation' })}
                onChange={(value) => updateNode(level.id, { baseElevation: value })}
                precision={2}
                step={0.05}
                unit="m"
                value={(level.baseElevation ?? 0)}
              />
            </div>
            <LevelReferences
              isLastLevel={isLast}
              levelId={level.id}
              onDeleteAsset={onDeleteAsset}
              onUploadAsset={onUploadAsset}
              projectId={projectId}
            />
          </motion.div>
        )}
      </AnimatePresence>
      <LevelDuplicateDialog
        level={level}
        onConfirm={handleDuplicateLevel}
        onOpenChange={setDuplicateDialogOpen}
        open={duplicateDialogOpen}
      />
    </div>
  )
})

const LevelsSection = memo(function LevelsSection({
  projectId,
  onUploadAsset,
  onDeleteAsset,
}: {
  projectId?: string
  onUploadAsset?: (projectId: string, levelId: string, file: File, type: 'scan' | 'guide') => void
  onDeleteAsset?: (projectId: string, url: string) => void
} = {}) {
  const i18n = usePascalI18n()
  const updateNode = useScene((state) => state.updateNode)
  const selectedBuildingId = useViewer((state) => state.selection.buildingId)
  const selectedLevelId = useViewer((state) => state.selection.levelId)
  const setSelection = useViewer((state) => state.setSelection)

  const building = useSceneNodeSelector((nodes) =>
    selectedBuildingId ? ((nodes[selectedBuildingId] as BuildingNode | undefined) ?? null) : null,
  )
  const levels = useSceneNodeSelector(
    useShallow((nodes) => {
      if (!selectedBuildingId) return []
      const bldg = nodes[selectedBuildingId] as BuildingNode | undefined
      if (!bldg) return []
      return bldg.children
        .map((id) => nodes[id])
        .filter((node): node is LevelNode => node?.type === 'level')
    }),
  )

  if (!building) return null

  const handleAddLevel = () => {
    const newLevel = addStoreyOnTop(building.id)
    if (!newLevel) return
    setSelection({ buildingId: building.id, levelId: newLevel.id })
    offerExteriorWallCopy(newLevel.id)
  }

  return (
    <div className="relative flex flex-col">
      {/* Level buttons */}
      <div className="flex min-h-0 flex-1 flex-col">
        <button
          className="relative flex h-7 cursor-pointer select-none items-center gap-2 py-0 pl-0 text-muted-foreground text-[13px] transition-all duration-200 hover:bg-raised/60 hover:text-foreground"
          onClick={handleAddLevel}
        >
          {/* Vertical tree line */}
          <div className="pointer-events-none absolute top-0 bottom-0 left-[21px] w-px bg-border/50" />
          {/* Horizontal branch line */}
          <div className="pointer-events-none absolute top-1/2 left-[21px] z-10 h-px w-[11px] bg-border/50" />

          <div className="relative z-10 flex items-center pr-1 pl-[38px]">
            <Plus className="h-3.5 w-3.5" />
          </div>
          <span className="truncate">{i18n._({ id: 'editor.sidebar.panels.sitePanel.addLevel', message: 'Add level' })}</span>
        </button>
        {levels.length === 0 && (
          <div className="relative flex h-7 select-none items-center py-0 pr-2 pl-[38px] text-muted-foreground text-xs">
            {/* Vertical tree line */}
            <div className="pointer-events-none absolute top-0 bottom-1/2 left-[21px] w-px bg-border/50" />
            {/* Horizontal branch line */}
            <div className="pointer-events-none absolute top-1/2 left-[21px] h-px w-[11px] bg-border/50" />
            {i18n._({ id: 'editor.sidebar.panels.sitePanel.noLevelsYet', message: 'No levels yet' })}
          </div>
        )}
        {[...levels].reverse().map((level, index) => (
          <LevelItem
            isLast={index === levels.length - 1}
            key={level.id}
            level={level}
            levels={levels}
            onDeleteAsset={onDeleteAsset}
            onUploadAsset={onUploadAsset}
            projectId={projectId}
            selectedLevelId={selectedLevelId}
            setSelection={setSelection}
            updateNode={updateNode}
          />
        ))}
      </div>
    </div>
  )
})

const UnitsSection = memo(function UnitsSection({
  buildingId,
}: {
  buildingId: BuildingNode['id']
}) {
  const i18n = usePascalI18n()
  const unitIds = useSceneNodeSelector(
    useShallow((nodes) => {
      const building = nodes[buildingId] as BuildingNode | undefined
      return (building?.children ?? []).filter((id) => nodeAt(nodes, id, 'unit'))
    }),
  )
  const hasUnits = unitIds.length > 0
  const [expanded, setExpanded] = useState(hasUnits)

  useEffect(() => {
    if (hasUnits) setExpanded(true)
  }, [hasUnits])

  const handleNewUnit = (event: React.MouseEvent) => {
    event.stopPropagation()
    createUnitInBuilding(buildingId)
    setExpanded(true)
  }

  return (
    <div className="subtle-scrollbar max-h-72 shrink-0 overflow-y-auto overflow-x-hidden">
      <TreeNodeWrapper
        actions={
          <button
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
            onClick={handleNewUnit}
            title={i18n._({ id: 'editor.sidebar.panels.sitePanel.newUnit', message: 'New unit' })}
            type="button"
          >
            <Plus className="h-3 w-3" />
          </button>
        }
        depth={1}
        expanded={expanded}
        hasChildren
        icon={<Group className="h-3.5 w-3.5" />}
        label={
          <span className="flex items-center gap-1.5">
            {i18n._({ id: 'editor.sidebar.panels.sitePanel.units', message: 'Units' })}
            {hasUnits && <span className="text-muted-foreground text-xs">{unitIds.length}</span>}
          </span>
        }
        onClick={() => setExpanded((value) => !value)}
        onToggle={() => setExpanded((value) => !value)}
      >
        {unitIds.map((unitId) => (
          <TreeNode depth={2} key={unitId} nodeId={unitId} />
        ))}
        <TreeNodeWrapper
          depth={2}
          expanded={false}
          hasChildren={false}
          icon={<Plus className="h-3.5 w-3.5" />}
          isLast
          label={i18n._({ id: 'editor.sidebar.panels.sitePanel.newUnit', message: 'New unit' })}
          onClick={handleNewUnit}
          onToggle={() => {}}
        />
      </TreeNodeWrapper>
    </div>
  )
})

const ZoneItem = memo(function ZoneItem({
  zone,
  depth,
  isLast,
}: {
  zone: ZoneNode
  depth: number
  isLast?: boolean
}) {
  const i18n = usePascalI18n()
  const [isEditing, setIsEditing] = useState(false)
  const [cameraPopoverOpen, setCameraPopoverOpen] = useState(false)
  const deleteNode = useScene((state) => state.deleteNode)
  const updateNode = useScene((state) => state.updateNode)
  const focusedUnitId = useViewer((state) => state.focusedUnitId)
  const focusedUnit = useSceneNodeSelector((nodes) => {
    const unit = nodeAt(nodes, focusedUnitId, 'unit')
    return unit ? unit : null
  })
  const hoveredId = useViewer((state) => state.hoveredId)
  const setSelection = useViewer((state) => state.setSelection)
  const setHoveredId = useViewer((state) => state.setHoveredId)
  const setMode = useEditor((state) => state.setMode)
  const unit = useViewer((state) => state.unit)

  const isSelected = useZoneSelected(zone.id)
  const isRoom = zone.spaceRole === 'room'
  const isHovered = hoveredId === zone.id

  const itemRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isSelected && itemRef.current) {
      itemRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [isSelected])

  const defaultName = zoneDefaultName(i18n, zone, formatAreaLabel(calculatePolygonArea(zone.polygon), unit))

  const handleClick = () => {
    setMode('select')
    selectZoneOrRoom(zone.id)
  }

  const handleDoubleClick = () => {
    focusTreeNode(zone.id)
  }

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation()
    // A room goes the way the room panel deletes it (its walls, or merged back).
    if (isRoom) return requestRoomDeletion(zone.id)
    deleteNode(zone.id)
    if (isSelected) {
      setSelection({ zoneId: null })
    }
  }

  const handleColorChange = (color: string) => {
    updateNode(zone.id, { color })
  }

  return (
    <div
      className={cn(
        'group/row relative flex h-7 cursor-pointer select-none items-center text-[13px] transition-all duration-200',
        isSelected
          ? 'bg-raised text-foreground'
          : isHovered
            ? 'bg-raised/60 text-foreground'
            : 'text-muted-foreground hover:bg-raised/60 hover:text-foreground',
      )}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onMouseEnter={() => setHoveredId(zone.id)}
      onMouseLeave={() => setHoveredId(null)}
      ref={itemRef}
      style={{ paddingLeft: depth * 12 + 28, paddingRight: 12 }}
    >
      {/* Vertical tree line */}
      <div
        className={cn(
          'pointer-events-none absolute w-px bg-border/50',
          isLast ? 'top-0 bottom-1/2' : 'top-0 bottom-0',
        )}
        style={{ left: (depth - 1) * 12 + 20 }}
      />
      {/* Horizontal branch line */}
      <div
        className="pointer-events-none absolute top-1/2 h-px bg-border/50"
        style={{ left: (depth - 1) * 12 + 20, width: 4 }}
      />

      {focusedUnit && (
        <ZoneMembershipCheckbox
          checked={focusedUnit.members.includes(zone.id)}
          onToggle={() => toggleZoneMembership(focusedUnit.id, zone.id)}
          unitName={focusedUnit.name || i18n._(nodeLabelDescriptor('unit', 'Unit'))}
        />
      )}
      <span className={cn('mr-2', !isSelected && 'opacity-40')}>
        <ColorDot
          color={zone.color}
          label={i18n._({
            id: 'editor.layers.spaceColour',
            message: '{role, select, room {Room colour} other {Zone colour}}',
            values: { role: zone.spaceRole ?? 'generic' },
          })}
          onChange={handleColorChange}
        />
      </span>
      <div className="min-w-0 flex-1 pr-1">
        <RoomRenameInput
          defaultName={defaultName}
          isEditing={isEditing}
          nodeId={zone.id}
          onStartEditing={() => setIsEditing(true)}
          onStopEditing={() => setIsEditing(false)}
        />
      </div>
      <div className="flex items-center gap-0.5">
        {/* Camera snapshot button */}
        <Popover onOpenChange={setCameraPopoverOpen} open={cameraPopoverOpen}>
          <PopoverTrigger asChild>
            <button
              className="relative flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-black/5 hover:text-foreground group-hover/row:opacity-100 dark:hover:bg-white/10"
              onClick={(e) => e.stopPropagation()}
              title={i18n._({ id: 'editor.sidebar.panels.sitePanel.cameraSnapshot', message: 'Camera snapshot' })}
            >
              <Camera className="h-3 w-3" />
              {zone.camera && (
                <span className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-primary" />
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-auto p-1"
            onClick={(e) => e.stopPropagation()}
            side="right"
          >
            <div className="flex flex-col gap-0.5">
              {zone.camera && (
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
                  onClick={(e) => {
                    e.stopPropagation()
                    emitter.emit('camera-controls:view', { nodeId: zone.id })
                    setCameraPopoverOpen(false)
                  }}
                >
                  <Camera className="h-3.5 w-3.5" />
                  {i18n._({ id: 'editor.sidebar.panels.sitePanel.viewSnapshot', message: 'View snapshot' })}
                </button>
              )}
              <button
                className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
                onClick={(e) => {
                  e.stopPropagation()
                  emitter.emit('camera-controls:capture', { nodeId: zone.id })
                  setCameraPopoverOpen(false)
                }}
              >
                <Camera className="h-3.5 w-3.5" />
                {zone.camera ? i18n._({ id: 'editor.sidebar.panels.sitePanel.updateSnapshot', message: 'Update snapshot' }) : i18n._({ id: 'editor.sidebar.panels.sitePanel.takeSnapshot', message: 'Take snapshot' })}
              </button>
              {zone.camera && (
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-destructive hover:text-destructive-foreground"
                  onClick={(e) => {
                    e.stopPropagation()
                    updateNode(zone.id, { camera: undefined })
                    setCameraPopoverOpen(false)
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {i18n._({ id: 'editor.sidebar.panels.sitePanel.clearSnapshot', message: 'Clear snapshot' })}
                </button>
              )}
            </div>
          </PopoverContent>
        </Popover>
        <button
          aria-label={i18n._({ id: 'editor.sidebar.panels.sitePanel.delete', message: 'Delete' })}
          className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-black/5 hover:text-foreground group-hover/row:opacity-100 focus-visible:opacity-100 dark:hover:bg-white/10"
          onClick={handleDelete}
          type="button"
        >
          <Trash2 className="h-3 w-3" />
        </button>
      </div>
    </div>
  )
})

const MultiSelectionBadge = memo(function MultiSelectionBadge() {
  const i18n = usePascalI18n()
  const selectedIds = useViewer((state) => state.selection.selectedIds)
  const setSelection = useViewer((state) => state.setSelection)

  if (selectedIds.length <= 1) return null

  return (
    <div className="pointer-events-none sticky top-4 z-50 flex h-0 w-full justify-center overflow-visible">
      <div className="pointer-events-auto flex items-center gap-2.5 rounded-full border border-primary/20 bg-primary px-0.5 py-4 pl-2 font-medium text-primary-foreground text-xs shadow-black/10 shadow-lg backdrop-blur-md">
        <span>{i18n._({
            id: 'editor.sidebar.panels.sitePanel.objectsSelected',
            message: '{count, plural, one {# object selected} other {# objects selected}}',
            values: { count: selectedIds.length },
          })}</span>
        <button
          className="cursor-pointer rounded-full p-1.5 transition-colors hover:bg-primary-foreground/20"
          onClick={() => setSelection({ selectedIds: [] })}
          title={i18n._({ id: 'editor.sidebar.panels.sitePanel.clearSelection', message: 'Clear selection' })}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
})

const RoomsSection = memo(function RoomsSection({ initiallyCollapsed = false }: { initiallyCollapsed?: boolean }) {
  const i18n = usePascalI18n()
  const selectedLevelId = useViewer((state) => state.selection.levelId)
  const armToolMode = useEditor((state) => state.armToolMode)
  const zones = useNodesOfKind('zone')
  const levelZones = useMemo(
    () =>
      selectedLevelId
        ? zones.filter(
            (node): node is ZoneNode => node.parentId === selectedLevelId,
          )
        : [],
    [zones, selectedLevelId],
  )
  const [expanded, setExpanded] = useState(!initiallyCollapsed)

  if (!selectedLevelId) return null

  const handleDrawZone = (event: React.MouseEvent) => {
    event.stopPropagation()
    armToolMode({ mode: 'build', tool: 'zone' })
  }

  const rooms = levelZones.filter((zone) => zone.spaceRole === 'room')
  const others = levelZones.filter((zone) => zone.spaceRole !== 'room')

  return (
    <div className="subtle-scrollbar max-h-72 shrink-0 overflow-y-auto overflow-x-hidden">
      <TreeNodeWrapper
        actions={
          <button
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
            onClick={handleDrawZone}
            title={i18n._({ id: 'editor.sidebar.panels.sitePanel.drawAZone', message: 'Draw a zone' })}
            type="button"
          >
            <Plus className="h-3 w-3" />
          </button>
        }
        depth={1}
        expanded={expanded}
        hasChildren
        icon={<LayoutGrid className="h-3.5 w-3.5" />}
        label={
          <span className="flex items-center gap-1.5">
            {i18n._({ id: 'editor.sidebar.panels.sitePanel.rooms', message: 'Rooms' })}
            {rooms.length > 0 && (
              <span className="text-muted-foreground text-xs">{rooms.length}</span>
            )}
          </span>
        }
        onClick={() => setExpanded((value) => !value)}
        onToggle={() => setExpanded((value) => !value)}
      >
        {levelZones.length === 0 && (
          <div className="border-border/50 border-b py-2 pr-3 pl-[52px] text-muted-foreground text-xs">
            {i18n._({ id: 'editor.sidebar.panels.sitePanel.closeWallsAroundASpaceTo', message: 'Close walls around a space to make a room.' })}
          </div>
        )}
        {rooms.map((zone, index) => (
          <ZoneItem
            depth={2}
            isLast={others.length === 0 && index === rooms.length - 1}
            key={zone.id}
            zone={zone}
          />
        ))}
        {others.length > 0 && (
          <>
            <div
              className="pt-3 pb-1 pl-[52px] font-medium text-[11px] text-muted-foreground"
              data-other-zones
            >
              {i18n._({ id: 'editor.sidebar.panels.sitePanel.otherZones', message: 'Other zones' })}
            </div>
            {others.map((zone, index) => (
              <ZoneItem depth={2} isLast={index === others.length - 1} key={zone.id} zone={zone} />
            ))}
          </>
        )}
      </TreeNodeWrapper>
    </div>
  )
})

const SiteElementsSection = memo(function SiteElementsSection() {
  const i18n = usePascalI18n()
  const site = useSiteNode()
  const elementChildren = useSceneNodeSelector(
    useShallow((nodes) => {
      if (!site) return []
      return resolveTreeChildIds(site.id, nodes).filter((childId) => {
        const node = nodes[childId]
        return (
          node && node.type !== 'building' &&
          !nodeRegistry.forNode(node)?.tree?.hidden?.(node, nodes)
        )
      })
    }),
  )
  const [expanded, setExpanded] = useState(!inspectionInfo(site) || elementChildren.length <= 8)

  if (elementChildren.length === 0) return null

  return (
    <div className="subtle-scrollbar max-h-72 shrink-0 overflow-y-auto overflow-x-hidden">
      <TreeNodeWrapper
        depth={1}
        expanded={expanded}
        hasChildren
        icon={<Boxes className="h-3.5 w-3.5" />}
        label={
          <span className="flex items-center gap-1.5">
            {i18n._({ id: 'editor.sidebar.panels.sitePanel.elements', message: 'Elements' })}
            <span className="text-muted-foreground text-xs">{elementChildren.length}</span>
          </span>
        }
        onClick={() => setExpanded((value) => !value)}
        onToggle={() => setExpanded((value) => !value)}
      >
        <TreeNodeDragProvider>
          <TreeRows ids={elementChildren} depth={2} />
        </TreeNodeDragProvider>
      </TreeNodeWrapper>
    </div>
  )
})

const ContentSection = memo(function ContentSection() {
  const i18n = usePascalI18n()
  const selectedLevelId = useViewer((state) => state.selection.levelId)
  const level = useSceneNodeSelector((nodes) =>
    selectedLevelId ? ((nodes[selectedLevelId] as LevelNode | undefined) ?? null) : null,
  )
  const elementChildren = useSceneNodeSelector(
    useShallow((nodes) => {
      if (!selectedLevelId) return []
      const lvl = nodes[selectedLevelId] as LevelNode | undefined
      if (!lvl) return []
      return lvl.children.filter((childId) => {
        const type = nodes[childId]?.type
        return type !== 'zone' && type !== 'scan'
      })
    }),
  )
  const [expanded, setExpanded] = useState(true)

  if (!level) {
    return (
      <div className="px-3 py-4 text-muted-foreground text-sm">{i18n._({ id: 'editor.sidebar.panels.sitePanel.selectALevelToViewContent', message: 'Select a level to view content' })}</div>
    )
  }

  return (
    <TreeNodeWrapper
      depth={1}
      expanded={expanded}
      hasChildren
      icon={<Boxes className="h-3.5 w-3.5" />}
      label={
        <span className="flex items-center gap-1.5">
          {i18n._({ id: 'editor.sidebar.panels.sitePanel.elements', message: 'Elements' })}
          {elementChildren.length > 0 && (
            <span className="text-muted-foreground text-xs">{elementChildren.length}</span>
          )}
        </span>
      }
      onClick={() => setExpanded((value) => !value)}
      onToggle={() => setExpanded((value) => !value)}
    >
      {elementChildren.length === 0 ? (
        <div className="border-border/50 border-b py-2 pr-3 pl-[52px] text-muted-foreground text-xs">
          {i18n._({ id: 'editor.sidebar.panels.sitePanel.noElementsOnThisLevel', message: 'No elements on this level' })}
        </div>
      ) : (
        <TreeNodeDragProvider>
          <TreeRows ids={elementChildren} depth={2} />
        </TreeNodeDragProvider>
      )}
    </TreeNodeWrapper>
  )
})

const BuildingItem = memo(function BuildingItem({
  building,
  isBuildingActive,
  buildingCameraOpen,
  setBuildingCameraOpen,
  projectId,
  onUploadAsset,
  onDeleteAsset,
}: {
  building: BuildingNode
  isBuildingActive: boolean
  buildingCameraOpen: string | null
  setBuildingCameraOpen: (id: string | null) => void
  projectId?: string
  onUploadAsset?: (projectId: string, levelId: string, file: File, type: 'scan' | 'guide') => void
  onDeleteAsset?: (projectId: string, url: string) => void
}) {
  const i18n = usePascalI18n()
  const setSelection = useViewer((state) => state.setSelection)
  const phase = useEditor((state) => state.phase)
  const setPhase = useEditor((state) => state.setPhase)
  const updateNode = useScene((state) => state.updateNode)
  const itemRef = useRef<HTMLDivElement>(null)
  const inspection = !!inspectionInfo(useSiteNode())

  useEffect(() => {
    if (isBuildingActive && itemRef.current) {
      itemRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }, [isBuildingActive])

  const handleSelect = () => {
    setSelection({ buildingId: building.id })
    if (phase === 'site') {
      setPhase('building')
    }
  }

  const handleDoubleClick = () => {
    focusTreeNode(building.id)
  }

  return (
    <div
      className={cn('flex shrink-0 flex-col overflow-hidden', isBuildingActive && 'min-h-0 flex-1')}
    >
      <div
        className={cn(
          'group/building flex h-10 shrink-0 cursor-pointer items-center border-border/50 border-b pr-2 transition-all duration-200',
          isBuildingActive
            ? 'bg-raised text-foreground'
            : 'text-muted-foreground hover:bg-raised/60 hover:text-foreground',
        )}
        onClick={handleSelect}
        onDoubleClick={handleDoubleClick}
        ref={itemRef}
      >
        <div className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 pl-3">
          <img
            alt={i18n._({ id: 'editor.sidebar.panels.sitePanel.building', message: 'Building' })}
            className={cn(
              'h-5 w-5 object-contain transition-all',
              !isBuildingActive && 'opacity-60 grayscale',
            )}
            src="/icons/building.webp"
          />
          <span className="truncate font-medium text-sm">{building.name || i18n._({ id: 'editor.sidebar.panels.sitePanel.building', message: 'Building' })}</span>
        </div>
        <Popover
          onOpenChange={(open) => setBuildingCameraOpen(open ? building.id : null)}
          open={buildingCameraOpen === building.id}
        >
          <PopoverTrigger asChild>
            <button
              className={cn(
                'relative mr-1.5 flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-0 transition-colors group-hover/building:opacity-100',
                isBuildingActive
                  ? 'text-muted-foreground hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
              onClick={(e) => e.stopPropagation()}
              title={i18n._({ id: 'editor.sidebar.panels.sitePanel.cameraSnapshot', message: 'Camera snapshot' })}
            >
              <Camera className="h-4 w-4" />
              {building.camera && (
                <span className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-primary" />
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-auto p-1"
            onClick={(e) => e.stopPropagation()}
            side="right"
          >
            <div className="flex flex-col gap-0.5">
              {building.camera && (
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
                  onClick={(e) => {
                    e.stopPropagation()
                    emitter.emit('camera-controls:view', { nodeId: building.id })
                    setBuildingCameraOpen(null)
                  }}
                >
                  <Camera className="h-3.5 w-3.5" />
                  {i18n._({ id: 'editor.sidebar.panels.sitePanel.viewSnapshot', message: 'View snapshot' })}
                </button>
              )}
              <button
                className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-accent"
                onClick={(e) => {
                  e.stopPropagation()
                  emitter.emit('camera-controls:capture', { nodeId: building.id })
                  setBuildingCameraOpen(null)
                }}
              >
                <Camera className="h-3.5 w-3.5" />
                {building.camera ? i18n._({ id: 'editor.sidebar.panels.sitePanel.updateSnapshot', message: 'Update snapshot' }) : i18n._({ id: 'editor.sidebar.panels.sitePanel.takeSnapshot', message: 'Take snapshot' })}
              </button>
              {building.camera && (
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-popover-foreground text-sm hover:bg-destructive hover:text-destructive-foreground"
                  onClick={(e) => {
                    e.stopPropagation()
                    updateNode(building.id, { camera: undefined })
                    setBuildingCameraOpen(null)
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {i18n._({ id: 'editor.sidebar.panels.sitePanel.clearSnapshot', message: 'Clear snapshot' })}
                </button>
              )}
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {/* Tools and content for the active building */}
      <AnimatePresence initial={false}>
        {isBuildingActive && (
          <motion.div
            animate={{ opacity: 1, flex: '1 1 0%' }}
            className="flex w-full flex-col overflow-hidden"
            exit={{ opacity: 0, flex: '0 0 0px' }}
            initial={{ opacity: 0, flex: 0 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.4 }}
          >
            <div className="flex min-h-0 w-full flex-1 flex-col">
              <div className={cn('flex shrink-0 flex-col', inspection && 'subtle-scrollbar max-h-[75%] overflow-y-auto overflow-x-hidden')}>
                <LevelsSection
                  onDeleteAsset={onDeleteAsset}
                  onUploadAsset={onUploadAsset}
                  projectId={projectId}
                />
                <UnitsSection buildingId={building.id} />
                <RoomsSection initiallyCollapsed={inspection} />
                {inspection && <SystemsSection />}
                <CollectionsSection initiallyCollapsed={inspection} />
              </div>
              <div className="subtle-scrollbar relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
                <MultiSelectionBadge />
                <ContentSection />
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})

export interface SitePanelProps {
  projectId?: string
  onUploadAsset?: (projectId: string, levelId: string, file: File, type: 'scan' | 'guide') => void
  onDeleteAsset?: (projectId: string, url: string) => void
}

const ObjectBrowser = lazy(() => import('./object-browser'))
const SystemExplorer = lazy(() => import('./system-explorer'))

function SystemsSection() {
  const i18n = usePascalI18n()
  const focus = useBimFocus((state) => state.key)
  const [opened, setOpened] = useState(false)
  const expanded = opened || !!focus
  const toggle = () => {
    if (focus) focusSystem(null)
    setOpened(!expanded)
  }
  return (
    <div data-systems-branch="" className="shrink-0">
      <TreeNodeWrapper
        depth={1}
        expanded={expanded}
        hasChildren
        icon={<Group className="h-3.5 w-3.5" />}
        label={
          <button type="button" data-system-toggle="" aria-expanded={expanded}>
            {i18n._({ id: 'editor.systems.title', message: 'Systems' })}
          </button>
        }
        onClick={toggle}
        onToggle={toggle}
      >
        <Suspense fallback={<Loader2 className="m-3 size-4 animate-spin" />}>
          <SystemExplorer />
        </Suspense>
      </TreeNodeWrapper>
    </div>
  )
}

export function SitePanel({ projectId, onUploadAsset, onDeleteAsset }: SitePanelProps = {}) {
  const i18n = usePascalI18n()
  const updateNode = useScene((state) => state.updateNode)
  const selectedBuildingId = useViewer((state) => state.selection.buildingId)
  const hasSelectedNodes = useViewer((state) => state.selection.selectedIds.length > 0)
  const setSelection = useViewer((state) => state.setSelection)
  const phase = useEditor((state) => state.phase)
  const setPhase = useEditor((state) => state.setPhase)

  const [siteCameraOpen, setSiteCameraOpen] = useState(false)
  const [buildingCameraOpen, setBuildingCameraOpen] = useState<string | null>(null)

  const siteNode = useSiteNode()
  const inspection = !!inspectionInfo(siteNode)
  const drafts = useMemo(() => new Map<string, EditDraft>(), [projectId, siteNode?.id])
  const [searchSite, setSearchSite] = useState<string>()
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const searching = !!siteNode && searchSite === siteNode.id
  const searchLabel = searching
    ? i18n._({ id: 'editor.objects.closeSearch', message: 'Close search' })
    : i18n._({ id: 'editor.objects.openSearch', message: 'Search objects' })
  const buildings = useSceneNodeSelector(
    useShallow((nodes) => {
      if (!siteNode) return []
      return siteNode.children
        .map((childId) => nodes[childId as AnyNodeId] as BuildingNode | undefined)
        .filter((node): node is BuildingNode => node?.type === 'building')
    }),
  )

  return (
    <ObjectDrafts.Provider value={drafts}>
      <LayoutGroup>
      <div
        className="flex h-full flex-col"
        data-surface="site-panel"
        onKeyDown={(event) => {
          if (!searching || event.key !== 'Escape') return
          event.stopPropagation()
          setSearchSite(undefined)
          searchTrigger.current?.focus()
        }}
        onClickCapture={(event) => {
          if (!inspection || !useBimFocus.getState().key) return
          if ((event.target as HTMLElement).closest('[data-systems-branch], [data-scene-objects], [data-level-row], button, input')) return
          focusSystem(null)
        }}
      >
        {/* Site Header */}
        {siteNode && (
          <motion.div
            data-site-header=""
            className={cn(
              'flex shrink-0 cursor-pointer items-center justify-between border-border/50 border-b px-3 py-3 transition-colors',
              phase === 'site'
                ? 'bg-raised text-foreground'
                : 'text-muted-foreground hover:bg-raised/60 hover:text-foreground',
            )}
            layout="position"
            onClick={() => {
              setSearchSite(undefined)
              setPhase('site')
              // Also SELECT the site node so the registry inspector mounts the
              // site kind's panel (address / parcel / setbacks / front edge).
              // The site kind opts out of 3D click selection, so this header is
              // its only selection entry point. (WS1)
              setSelection({ selectedIds: [siteNode.id as AnyNodeId], zoneId: null })
            }}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <img
                alt={i18n._({ id: 'editor.sidebar.panels.sitePanel.site', message: 'Site' })}
                className={cn(
                  'h-5 w-5 object-contain transition-all',
                  phase !== 'site' && 'opacity-60 grayscale',
                )}
                src="/icons/site-flag.webp"
              />
              <span className="truncate font-medium text-sm" title={siteNode.name}>{siteNode.name || i18n._({ id: 'editor.sidebar.panels.sitePanel.site', message: 'Site' })}</span>
            </div>
            <button
              ref={searchTrigger}
              aria-label={searchLabel}
              title={searchLabel}
              aria-expanded={searching}
              type="button"
              className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={(event) => {
                event.stopPropagation()
                setSearchSite(searching ? undefined : siteNode.id)
              }}
            >
              {searching ? <X size={16} /> : <Search size={16} />}
            </button>
            <CameraPopover
              buttonClassName={cn(
                'transition-colors',
                phase === 'site' ? 'hover:bg-black/5 dark:hover:bg-white/10' : 'hover:bg-accent',
              )}
              hasCamera={!!siteNode.camera}
              nodeId={siteNode.id as AnyNodeId}
              onOpenChange={setSiteCameraOpen}
              open={siteCameraOpen}
            />
          </motion.div>
        )}

        {searching && (
          <Suspense fallback={<Loader2 className="m-3 size-4 animate-spin" />}>
            <ObjectBrowser key={siteNode.id} inspection={inspection} />
          </Suspense>
        )}
        <motion.div
          className={cn('flex min-h-0 flex-1 flex-col', phase === 'site' && 'overflow-y-auto', searching && 'hidden')}
          layout
        >
          {/* When phase is site, show property line immediately under site header */}
          <AnimatePresence initial={false}>
            {phase === 'site' && (
              <motion.div
                animate={{ height: 'auto', opacity: 1 }}
                className="shrink-0 overflow-hidden"
                exit={{ height: 0, opacity: 0 }}
                initial={{ height: 0, opacity: 0 }}
                layout="position"
                transition={{ type: 'spring', bounce: 0, duration: 0.4 }}
              >
                <PropertyLineSection />
                {/* Selected nodes already have an inspector in PanelManager;
                    the contextual Site panel must not cover it. */}
                {!hasSelectedNodes && (
                  <Suspense fallback={null}>
                    <SiteKindPanel />
                  </Suspense>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          <SiteElementsSection />

          {/* Buildings List */}
          {buildings.length === 0 ? (
            <motion.div className="px-3 py-4 text-muted-foreground text-sm" layout="position">
              {i18n._({ id: 'editor.sidebar.panels.sitePanel.noBuildingsYet', message: 'No buildings yet' })}
            </motion.div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              {buildings.map((building) => {
                const isBuildingActive =
                  phase === 'building' &&
                  selectedBuildingId === building.id

                return (
                  <BuildingItem
                    building={building}
                    buildingCameraOpen={buildingCameraOpen}
                    isBuildingActive={isBuildingActive}
                    key={building.id}
                    onDeleteAsset={onDeleteAsset}
                    onUploadAsset={onUploadAsset}
                    projectId={projectId}
                    setBuildingCameraOpen={setBuildingCameraOpen}
                  />
                )
              })}
            </div>
          )}
        </motion.div>
      </div>
      </LayoutGroup>
    </ObjectDrafts.Provider>
  )
}
