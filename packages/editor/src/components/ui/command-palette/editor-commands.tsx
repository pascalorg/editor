'use client'

import { type AnyNodeId, type LevelNode, type UnitNode, useNodesOfKind, usePascalI18n, useScene, nodesOfKind } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  AppWindow,
  ArrowRight,
  Box,
  Camera,
  Copy,
  DoorOpen,
  Eye,
  EyeOff,
  FileJson,
  Gauge,
  Grid3X3,
  Group,
  Hexagon,
  Layers,
  Lightbulb,
  LightbulbOff,
  Maximize2,
  Mountain,
  Package,
  PaintBucket,
  PencilLine,
  Plus,
  Redo2,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Video,
} from 'lucide-react'
import { useEffect } from 'react'
import { deleteSelection } from '../../editor/group-actions'
import { runHistoryShortcut } from '../../../hooks/use-keyboard'
import { isSceneIncomplete } from '../../../hooks/use-scene-arriving'
import { addStoreyOnTop } from '../../../lib/add-storey'
import { offerExteriorWallCopy } from '../level-wall-copy-prompt'
import { getHistoryCommandState } from '../../../lib/history'
import { setHouseLights } from '../../../lib/house-lights'
import { deleteLevelWithFallbackSelection } from '../../../lib/level-selection'
import { getSavedSceneDocument } from '../../../lib/scene'
import { createUnitInBuilding, enterUnitFocus, leaveUnitFocus } from '../../../lib/units'
import { useCommandRegistry } from '../../../store/use-command-registry'
import type { StructureTool } from '../../../store/use-editor'
import useEditor from '../../../store/use-editor'
import { useModelDownload } from '../../../store/use-model-download'
import { OpeningCommands } from '../opening-data/actions'
import { glbDownloadCommand } from './glb-download-command'
import { useCommandPalette } from './index'

export function EditorCommands() {
  const i18n = usePascalI18n()
  const register = useCommandRegistry((s) => s.register)
  const { navigateTo, setInputValue, setOpen } = useCommandPalette()

  const armToolMode = useEditor((s) => s.armToolMode)
  const armMaterialPaint = useEditor((s) => s.armMaterialPaint)
  const isPreviewMode = useEditor((s) => s.isPreviewMode)
  const setPreviewMode = useEditor((s) => s.setPreviewMode)

  const exportScene = useViewer((s) => s.exportScene)
  const downloadingGlb = useModelDownload((s) => s.downloadingGlb)
  const focusableUnits = useNodesOfKind('unit') as readonly UnitNode[]

  // Re-register when a GLB download starts or ends so an open palette updates.
  useEffect(() => {
    void downloadingGlb
    const run = (fn: () => void) => {
      fn()
      setOpen(false)
    }
    const activateTool = (tool: StructureTool) => {
      run(() => armToolMode({ mode: 'build', tool }))
    }

    return register([
      // ── Scene ────────────────────────────────────────────────────────────
      {
        id: 'editor.tool.wall',
        label: 'Wall Tool',
        group: 'Scene',
        icon: <Square className="h-4 w-4" />,
        keywords: ['draw', 'build', 'structure'],
        execute: () => activateTool('wall'),
      },
      {
        id: 'editor.tool.slab',
        label: 'Slab Tool',
        group: 'Scene',
        icon: <Layers className="h-4 w-4" />,
        keywords: ['floor', 'build'],
        execute: () => activateTool('slab'),
      },
      {
        id: 'editor.tool.ceiling',
        label: 'Ceiling Tool',
        group: 'Scene',
        icon: <Grid3X3 className="h-4 w-4" />,
        keywords: ['top', 'build'],
        execute: () => activateTool('ceiling'),
      },
      {
        id: 'editor.tool.door',
        label: 'Door Tool',
        group: 'Scene',
        icon: <DoorOpen className="h-4 w-4" />,
        keywords: ['opening', 'entrance'],
        execute: () => activateTool('door'),
      },
      {
        id: 'editor.tool.window',
        label: 'Window Tool',
        group: 'Scene',
        icon: <AppWindow className="h-4 w-4" />,
        keywords: ['opening', 'glass'],
        execute: () => activateTool('window'),
      },
      {
        id: 'editor.tool.item',
        label: 'Item Tool',
        group: 'Scene',
        icon: <Package className="h-4 w-4" />,
        keywords: ['furniture', 'object', 'asset', 'furnish'],
        execute: () => activateTool('item'),
      },
      {
        id: 'editor.tool.stair',
        label: 'Stair Tool',
        group: 'Scene',
        icon: <ArrowRight className="h-4 w-4" />,
        keywords: ['stairs', 'staircase', 'flight', 'landing', 'steps'],
        execute: () => activateTool('stair'),
      },
      {
        id: 'editor.tool.zone',
        label: 'Zone Tool',
        group: 'Scene',
        icon: <Hexagon className="h-4 w-4" />,
        keywords: ['area', 'room', 'space'],
        execute: () => activateTool('zone'),
      },
      {
        id: 'editor.delete-selection',
        label: 'Delete Selection',
        group: 'Scene',
        icon: <Trash2 className="h-4 w-4" />,
        keywords: ['remove', 'erase'],
        shortcut: ['⌫'],
        when: () => useViewer.getState().selection.selectedIds.length > 0,
        execute: () =>
          run(() => {
            deleteSelection()
          }),
      },
      {
        id: 'editor.mode.material-paint',
        label: 'Material Paint',
        group: 'Scene',
        icon: <PaintBucket className="h-4 w-4" />,
        keywords: ['paint', 'material', 'texture', 'bucket', 'surface'],
        shortcut: ['P'],
        execute: () =>
          run(() => armMaterialPaint()),
      },
      {
        id: 'editor.mode.terrain-sculpt',
        label: 'Sculpt Terrain',
        group: 'Scene',
        icon: <Mountain className="h-4 w-4" />,
        keywords: ['terrain', 'ground', 'elevation', 'sculpt', 'hill', 'slope', 'grade', 'dig'],
        shortcut: ['G'],
        // The ToolMode transition moves to the site phase itself.
        execute: () => run(() => armToolMode({ mode: 'terrain-sculpt' })),
      },

      // ── Levels ───────────────────────────────────────────────────────────
      {
        id: 'editor.level.goto',
        label: 'Go to Level',
        group: 'Levels',
        icon: <ArrowRight className="h-4 w-4" />,
        keywords: ['level', 'floor', 'go', 'navigate', 'switch', 'select'],
        navigate: true,
        when: () => useScene.document.hasKind('level'),
        execute: () => navigateTo('goto-level'),
      },
      {
        id: 'editor.level.add',
        label: 'Add Level',
        group: 'Levels',
        icon: <Plus className="h-4 w-4" />,
        keywords: ['level', 'floor', 'add', 'create', 'new'],
        execute: () =>
          run(() => {
            const { nodes } = useScene.getState()
            const building = nodesOfKind(nodes, 'building')[0]
            if (!building) return
            const newLevel = addStoreyOnTop(building.id)
            if (!newLevel) return
            useViewer.getState().setSelection({ levelId: newLevel.id })
            offerExteriorWallCopy(newLevel.id)
          }),
      },
      {
        id: 'editor.level.rename',
        label: 'Rename Level',
        group: 'Levels',
        icon: <PencilLine className="h-4 w-4" />,
        keywords: ['level', 'floor', 'rename', 'name'],
        navigate: true,
        when: () => !!useViewer.getState().selection.levelId,
        execute: () => {
          const activeLevelId = useViewer.getState().selection.levelId
          if (!activeLevelId) return
          const level = useScene.getState().nodes[activeLevelId as AnyNodeId] as LevelNode
          setInputValue(level?.name ?? '')
          navigateTo('rename-level')
        },
      },
      {
        id: 'editor.level.delete',
        label: 'Delete Level',
        group: 'Levels',
        icon: <Trash2 className="h-4 w-4" />,
        keywords: ['level', 'floor', 'delete', 'remove'],
        when: () => {
          const levelId = useViewer.getState().selection.levelId
          if (!levelId) return false
          const node = useScene.getState().nodes[levelId as AnyNodeId]
          return node?.type === 'level' && node.level !== 0
        },
        execute: () =>
          run(() => {
            const activeLevelId = useViewer.getState().selection.levelId
            if (!activeLevelId) return
            deleteLevelWithFallbackSelection(activeLevelId as AnyNodeId)
          }),
      },

      // ── Units ────────────────────────────────────────────────────────────
      {
        id: 'editor.unit.new',
        label: 'New unit',
        group: 'Units',
        icon: <Group className="h-4 w-4" />,
        keywords: ['unit', 'apartment', 'hotel', 'room', 'add', 'create', 'new'],
        when: () => useScene.document.hasKind('building'),
        execute: () =>
          run(() => {
            const { nodes } = useScene.getState()
            const selectedBuildingId = useViewer.getState().selection.buildingId
            const building =
              (selectedBuildingId ? nodes[selectedBuildingId] : undefined) ??
              nodesOfKind(nodes, 'building')[0]
            if (building?.type !== 'building') return
            createUnitInBuilding(building.id)
          }),
      },
      ...focusableUnits.map((unit) => ({
        id: `editor.unit.focus.${unit.id}`,
        label: `Focus unit: ${unit.name || 'Unit'}`,
        group: 'Units',
        icon: <Group className="h-4 w-4" />,
        keywords: ['unit', 'focus', 'apartment', unit.name || 'Unit'],
        when: () => useViewer.getState().focusedUnitId !== unit.id,
        execute: () => run(() => enterUnitFocus(unit.id)),
      })),
      {
        id: 'editor.unit.exit-focus',
        label: 'Exit unit focus',
        group: 'Units',
        icon: <Group className="h-4 w-4" />,
        keywords: ['unit', 'focus', 'exit', 'leave', 'apartment'],
        when: () => !!useViewer.getState().focusedUnitId,
        execute: () => run(() => leaveUnitFocus()),
      },

      // ── Viewer Controls ──────────────────────────────────────────────────
      {
        id: 'editor.viewer.wall-mode',
        label: 'Wall Mode',
        group: 'Viewer controls',
        icon: <Layers className="h-4 w-4" />,
        keywords: ['wall', 'cutaway', 'up', 'down', 'translucent', 'view'],
        badge: () => {
          const mode = useViewer.getState().wallMode
          return { cutaway: 'Cutaway', up: 'Up', down: 'Down', translucent: 'Translucent' }[mode]
        },
        navigate: true,
        execute: () => navigateTo('wall-mode'),
      },
      {
        id: 'editor.viewer.camera-mode',
        label: () => {
          const mode = useViewer.getState().cameraMode
          return `Camera: Switch to ${mode === 'perspective' ? 'Orthographic' : 'Perspective'}`
        },
        group: 'Viewer controls',
        icon: <Video className="h-4 w-4" />,
        keywords: ['camera', 'ortho', 'perspective', '2d', '3d', 'view'],
        execute: () =>
          run(() => {
            const { cameraMode, setCameraMode } = useViewer.getState()
            setCameraMode(cameraMode === 'perspective' ? 'orthographic' : 'perspective')
          }),
      },
      {
        id: 'editor.viewer.quality-auto',
        label: i18n._({ id: 'editor.commands.qualityAuto', message: 'Quality: Auto' }),
        group: 'Viewer controls',
        icon: <Gauge className="h-4 w-4" />,
        keywords: ['quality', 'auto', 'device', 'render'],
        execute: () => run(() => useViewer.getState().setRenderQuality('auto')),
      },
      {
        id: 'editor.viewer.quality-low',
        label: i18n._({ id: 'editor.commands.qualityLow', message: 'Quality: Low' }),
        group: 'Viewer controls',
        icon: <Gauge className="h-4 w-4" />,
        keywords: ['quality', 'low', 'fast', 'performance', 'solid', 'render'],
        execute: () => run(() => useViewer.getState().setRenderQuality('low')),
      },
      {
        id: 'editor.viewer.quality-medium',
        label: i18n._({ id: 'editor.commands.qualityMedium', message: 'Quality: Medium' }),
        group: 'Viewer controls',
        icon: <Gauge className="h-4 w-4" />,
        keywords: ['quality', 'medium', 'render'],
        execute: () => run(() => useViewer.getState().setRenderQuality('medium')),
      },
      {
        id: 'editor.viewer.quality-high',
        label: i18n._({ id: 'editor.commands.qualityHigh', message: 'Quality: High' }),
        group: 'Viewer controls',
        icon: <Sparkles className="h-4 w-4" />,
        keywords: ['quality', 'high', 'rendered', 'render'],
        execute: () => run(() => useViewer.getState().setRenderQuality('high')),
      },
      {
        id: 'editor.viewer.quality-ultra',
        label: i18n._({ id: 'editor.commands.qualityUltra', message: 'Quality: Ultra' }),
        group: 'Viewer controls',
        icon: <Sparkles className="h-4 w-4" />,
        keywords: ['quality', 'ultra', 'water', 'reflections', 'render'],
        execute: () => run(() => useViewer.getState().setRenderQuality('ultra')),
      },
      {
        id: 'editor.viewer.lights-on',
        label: i18n._({ id: 'editor.commands.allLightsOn', message: 'Turn all lights on' }),
        group: 'Viewer controls',
        icon: <Lightbulb className="h-4 w-4" />,
        keywords: ['lights', 'lamps', 'night', 'switch', 'on', 'garden', 'street'],
        execute: () => run(() => setHouseLights(true)),
      },
      {
        id: 'editor.viewer.lights-off',
        label: i18n._({ id: 'editor.commands.allLightsOff', message: 'Turn all lights off' }),
        group: 'Viewer controls',
        icon: <LightbulbOff className="h-4 w-4" />,
        keywords: ['lights', 'lamps', 'day', 'switch', 'off', 'garden', 'street'],
        execute: () => run(() => setHouseLights(false)),
      },
      {
        id: 'editor.viewer.camera-snapshot',
        label: 'Take Snapshot',
        group: 'Viewer controls',
        icon: <Camera className="h-4 w-4" />,
        keywords: ['camera', 'snapshot', 'capture', 'save', 'view', 'bookmark'],
        execute: () => {
          setOpen(false)
          useEditor.getState().setCaptureMode(true)
        },
      },

      // ── View ─────────────────────────────────────────────────────────────
      {
        id: 'editor.view.preview',
        label: () => (isPreviewMode ? 'Exit Preview' : 'Enter Preview'),
        group: 'View',
        icon: isPreviewMode ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />,
        keywords: ['preview', 'view', 'read-only', 'present'],
        execute: () => run(() => setPreviewMode(!isPreviewMode)),
      },
      {
        id: 'editor.view.fullscreen',
        label: 'Toggle Fullscreen',
        group: 'View',
        icon: <Maximize2 className="h-4 w-4" />,
        keywords: ['fullscreen', 'maximize', 'expand', 'window'],
        execute: () =>
          run(() => {
            if (document.fullscreenElement) document.exitFullscreen()
            else document.documentElement.requestFullscreen()
          }),
      },

      // ── History ──────────────────────────────────────────────────────────
      {
        id: 'editor.history.undo',
        label: 'Undo',
        group: 'History',
        icon: <Undo2 className="h-4 w-4" />,
        keywords: ['undo', 'revert', 'back'],
        when: () => getHistoryCommandState().canUndo,
        execute: () => run(() => runHistoryShortcut('undo')),
      },
      {
        id: 'editor.history.redo',
        label: 'Redo',
        group: 'History',
        icon: <Redo2 className="h-4 w-4" />,
        keywords: ['redo', 'forward', 'repeat'],
        when: () => getHistoryCommandState().canRedo,
        execute: () => run(() => runHistoryShortcut('redo')),
      },

      // ── Export & Share ───────────────────────────────────────────────────
      {
        id: 'editor.export.json',
        label: 'Export Scene (JSON)',
        group: 'Export and share',
        icon: <FileJson className="h-4 w-4" />,
        keywords: ['export', 'download', 'json', 'save', 'data'],
        when: () => !isSceneIncomplete(),
        execute: () =>
          run(() => {
            const { nodes, rootNodeIds, familyVersions, quarantine } = getSavedSceneDocument()
            const blob = new Blob([JSON.stringify({ nodes, rootNodeIds, ...(familyVersions ? { familyVersions } : {}), ...(quarantine ? { quarantine } : {}) }, null, 2)], {
              type: 'application/json',
            })
            const url = URL.createObjectURL(blob)
            Object.assign(document.createElement('a'), {
              href: url,
              download: `scene_${new Date().toISOString().split('T')[0]}.json`,
            }).click()
            URL.revokeObjectURL(url)
          }),
      },
      ...(exportScene
        ? [
            {
              id: 'editor.export.glb',
              ...glbDownloadCommand(exportScene, {
                ready: i18n._({
                  id: 'editor.commandPalette.exportGlb',
                  message: 'Export 3D Model (GLB)',
                }),
                busy: i18n._({
                  id: 'editor.commandPalette.exportGlbBusy',
                  message: 'Exporting 3D Model (GLB)…',
                }),
              }),
              group: 'Export and share',
              icon: <Box className="h-4 w-4" />,
              when: () => !isSceneIncomplete(),
              keywords: ['export', 'glb', 'gltf', '3d', 'model', 'download'],
            },
          ]
        : []),
      {
        id: 'editor.export.share-link',
        label: 'Copy Share Link',
        group: 'Export and share',
        icon: <Copy className="h-4 w-4" />,
        keywords: ['share', 'copy', 'url', 'link'],
        execute: () => run(() => navigator.clipboard.writeText(window.location.href)),
      },
      {
        id: 'editor.export.screenshot',
        label: 'Take Screenshot',
        group: 'Export and share',
        icon: <Camera className="h-4 w-4" />,
        keywords: ['screenshot', 'capture', 'image', 'photo', 'png'],
        execute: () =>
          run(() => {
            const canvas = document.querySelector('canvas')
            if (!canvas) return
            Object.assign(document.createElement('a'), {
              href: canvas.toDataURL('image/png'),
              download: `screenshot_${new Date().toISOString().split('T')[0]}.png`,
            }).click()
          }),
      },
    ])
  }, [
    register,
    navigateTo,
    setInputValue,
    setOpen,
    armToolMode,
    armMaterialPaint,
    isPreviewMode,
    setPreviewMode,
    exportScene,
    downloadingGlb,
    focusableUnits,
    i18n,
  ])

  return <OpeningCommands />
}
