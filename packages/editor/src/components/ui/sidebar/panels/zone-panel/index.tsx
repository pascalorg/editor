import {
  type AnyNodeId,
  emitter,
  useScene,
  type ZoneNode, usePascalI18n,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Camera, Hexagon, Save, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { deleteByHand } from './../../../../../lib/edit-consent'
import { sfxEmitter } from './../../../../../lib/sfx-bus'
import { collectZoneContentIds } from '@pascal-app/viewer/ui'
import { ColorDot } from './../../../../../components/ui/primitives/color-dot'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@pascal-app/viewer/ui'
import { cn } from './../../../../../lib/utils'
import useEditor from './../../../../../store/use-editor'
import { ActionButton } from '../../../controls/action-button'
import { PanelSection } from '../../../controls/panel-section'
import { displayRoomName } from '@pascal-app/viewer/ui'

function ZoneItem({ zone }: { zone: ZoneNode }) {
  const i18n = usePascalI18n()
  const [cameraPopoverOpen, setCameraPopoverOpen] = useState(false)
  const deleteNode = useScene((state) => state.deleteNode)
  const updateNode = useScene((state) => state.updateNode)
  const selectedZoneId = useViewer((state) => state.selection.zoneId)
  const setSelection = useViewer((state) => state.setSelection)

  const isSelected = selectedZoneId === zone.id

  const handleClick = () => {
    setSelection({ zoneId: zone.id })
  }

  const handleDelete = (e: React.MouseEvent) => {
    e.stopPropagation()
    sfxEmitter.emit('sfx:structure-delete')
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
        'group/row mx-1 mb-0.5 flex h-8 cursor-pointer select-none items-center rounded-lg border px-2 text-sm transition-all duration-200',
        isSelected
          ? 'border-neutral-200/60 bg-white text-foreground shadow-elevation-0 ring-1 ring-white/50 ring-inset dark:border-border/50 dark:bg-accent/50 dark:ring-white/10'
          : 'border-transparent text-muted-foreground hover:border-neutral-200/50 hover:bg-white/40 hover:text-foreground dark:hover:border-border/40 dark:hover:bg-accent/30',
      )}
      onClick={handleClick}
    >
      <span className="mr-2">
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
      <Hexagon className="mr-1.5 h-3.5 w-3.5 shrink-0" />
      <span className="flex-1 truncate">{displayRoomName(zone.name ?? '', i18n)}</span>
      {/* Camera snapshot button */}
      <Popover onOpenChange={setCameraPopoverOpen} open={cameraPopoverOpen}>
        <PopoverTrigger asChild>
          <button
            className="relative flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-black/5 hover:text-foreground group-hover/row:opacity-100 dark:hover:bg-white/10"
            onClick={(e) => e.stopPropagation()}
            title={i18n._({ id: 'editor.sidebar.panels.zonePanel.cameraSnapshot', message: 'Camera snapshot' })}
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
                {i18n._({ id: 'editor.sidebar.panels.zonePanel.viewSnapshot', message: 'View snapshot' })}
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
              {zone.camera ? i18n._({ id: 'editor.sidebar.panels.zonePanel.updateSnapshot', message: 'Update snapshot' }) : i18n._({ id: 'editor.sidebar.panels.zonePanel.takeSnapshot', message: 'Take snapshot' })}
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
                {i18n._({ id: 'editor.sidebar.panels.zonePanel.clearSnapshot', message: 'Clear snapshot' })}
              </button>
            )}
          </div>
        </PopoverContent>
      </Popover>
      <button
        className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-black/5 hover:text-foreground group-hover/row:opacity-100 dark:hover:bg-white/10"
        onClick={handleDelete}
      >
        <Trash2 className="h-3 w-3" />
      </button>
    </div>
  )
}

export function ZonePanel() {
  const i18n = usePascalI18n()
  const nodes = useScene((state) => state.nodes)
  const currentLevelId = useViewer((state) => state.selection.levelId)
  const selectedZoneId = useViewer((state) => state.selection.zoneId)
  const setSelection = useViewer((state) => state.setSelection)
  const setMode = useEditor((state) => state.setMode)
  const setTool = useEditor((state) => state.setTool)

  // Filter nodes to get zones for the current level
  const levelZones = Object.values(nodes).filter(
    (node): node is ZoneNode => node.type === 'zone' && node.parentId === currentLevelId,
  )
  const selectedZone = levelZones.find((zone) => zone.id === selectedZoneId)

  const handleAddZone = () => {
    if (currentLevelId) {
      setMode('build')
      setTool('zone')
    }
  }

  const deleteSelectedZone = (withContent: boolean) => {
    if (!selectedZone) return
    const scene = useScene.getState()
    const ids = withContent
      ? [selectedZone.id as AnyNodeId, ...collectZoneContentIds(scene.nodes, selectedZone)]
      : [selectedZone.id as AnyNodeId]
    sfxEmitter.emit('sfx:structure-delete')
    deleteByHand(Array.from(new Set(ids)))
    setSelection({ selectedIds: [], zoneId: null })
  }

  if (!currentLevelId) {
    return (
      <div className="px-3 py-4 text-muted-foreground text-sm">
        {i18n._({ id: 'editor.sidebar.panels.zonePanel.selectALevelToViewAnd', message: 'Select a level to view and create zones' })}
      </div>
    )
  }

  return (
    <div className="py-1">
      {levelZones.length === 0 ? (
        <div className="px-3 py-4 text-muted-foreground text-sm">
          {i18n._({ id: 'editor.sidebar.panels.zonePanel.noZonesOnThisLevel', message: 'No zones on this level.' })}{' '}
          <button className="cursor-pointer text-primary hover:underline" onClick={handleAddZone}>
            {i18n._({ id: 'editor.sidebar.panels.zonePanel.addOne', message: 'Add one' })}
          </button>
        </div>
      ) : (
        levelZones.map((zone) => <ZoneItem key={zone.id} zone={zone} />)
      )}
      {selectedZone ? (
        <PanelSection className="mt-2 border-t" title={i18n._({ id: 'editor.sidebar.panels.zonePanel.actions', message: 'Actions' })}>
          <ActionButton
            className="w-full flex-none"
            icon={<Save className="h-4 w-4" />}
            label={i18n._({ id: 'editor.sidebar.panels.zonePanel.saveToCatalog', message: 'Save to catalog' })}
            onClick={() => emitter.emit('room-preset:create', { zoneId: selectedZone.id })}
            type="button"
          />
          <ActionButton
            className="w-full flex-none"
            icon={<Trash2 className="h-4 w-4 text-red-600 dark:text-red-400" />}
            label={i18n._({ id: 'editor.sidebar.panels.zonePanel.delete', message: 'Delete' })}
            onClick={() => deleteSelectedZone(false)}
            type="button"
          />
          <ActionButton
            className="w-full flex-none"
            icon={<Trash2 className="h-4 w-4 text-red-600 dark:text-red-400" />}
            label={i18n._({ id: 'editor.sidebar.panels.zonePanel.deleteWithContents', message: 'Delete with contents' })}
            onClick={() => deleteSelectedZone(true)}
            type="button"
          />
        </PanelSection>
      ) : null}
    </div>
  )
}
