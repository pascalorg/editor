'use client'

import {
  type AnyNode,
  getScaledDimensions,
  type ItemNode,
  scriptImages,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  ActionButton,
  ActionGroup,
  duplicateNodeAndPickUp,
  PanelSection,
  PanelWrapper,
  SliderControl,
  triggerSFX,
  useEditor,
  usePlacementNotice,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Copy, Link, Link2Off, Move, Trash2 } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { AuthoredParams } from './authored-params'
import {
  computeScaleForDimension,
  type DimensionAxis,
  editableDimensionAxes,
  MAX_ITEM_SCALE,
  MIN_ITEM_SCALE,
  sameScale,
  type Vec3Tuple,
} from './dimensions'

/**
 * Stage E inspector for item. 1:1 port of the legacy
 * `editor/components/ui/panels/item-panel.tsx`, relocated into the
 * kind's folder so `parametrics.customPanel` mounts it through the
 * registry inspector.
 *
 * Slider-drag fix recipe applied: scale / position / rotation slider
 * `onChange` callbacks read from a `useRef(node)` instead of the
 * closure-captured node, which would re-render every panel-driven
 * update mid-drag and exceed React's update-depth budget on big scenes
 * (see the wiki / plan recipe).
 */
export default function ItemPanel() {
  const i18n = usePascalI18n()
  const selectedId = useViewer((s) => s.selection.selectedIds[0])
  const setSelection = useViewer((s) => s.setSelection)
  const deleteNode = useScene((s) => s.deleteNode)
  const setMovingNode = useEditor((s) => s.setMovingNode)

  const node = useScene((s) =>
    selectedId ? (s.nodes[selectedId as AnyNode['id']] as ItemNode | undefined) : undefined,
  )

  const fitWarning = usePlacementNotice(selectedId)
  const [uniformScale, setUniformScale] = useState(true)
  const nodeRef = useRef(node)
  nodeRef.current = node
  // The item a gesture started on: a selection change mid-gesture remounts the dimension
  // sliders (keyed by item), whose cancel then restores this item, not the newly selected one.
  const dragStateRef = useRef<{
    itemId: ItemNode['id']
    origin: Vec3Tuple
    changed: boolean
  } | null>(null)

  const handleUpdate = useCallback(
    (updates: Partial<ItemNode>) => {
      if (!selectedId) return
      const n = nodeRef.current
      if (!n) return
      useScene.getState().updateNode(selectedId as AnyNode['id'], updates)

      // When an item is mounted on a wall, dirty the wall so the next
      // frame regenerates its cutout geometry around the moved item.
      if (n.asset.attachTo === 'wall' && n.parentId) {
        requestAnimationFrame(() => {
          useScene.getState().markDirty(n.parentId as AnyNode['id'])
        })
      }
    },
    [selectedId],
  )

  const handleDimensionDragStart = useCallback(() => {
    const n = nodeRef.current
    if (!n) return
    dragStateRef.current = {
      itemId: n.id,
      origin: [n.scale[0], n.scale[1], n.scale[2]],
      changed: false,
    }
  }, [])

  const restoreDragOrigin = useCallback((drag: { itemId: ItemNode['id']; origin: Vec3Tuple }) => {
    const wasTracking = useScene.temporal.getState().isTracking
    if (wasTracking) useScene.temporal.getState().pause()
    const item = useScene.getState().nodes[drag.itemId] as ItemNode | undefined
    if (item) {
      useScene.getState().updateNode(drag.itemId, { scale: drag.origin })
      if (item.asset.attachTo === 'wall' && item.parentId) {
        requestAnimationFrame(() => useScene.getState().markDirty(item.parentId as AnyNode['id']))
      }
    }
    if (wasTracking) useScene.temporal.getState().resume()
  }, [])

  const handleDimensionChange = useCallback(
    (axis: DimensionAxis, requestedDimension: number) => {
      const n = nodeRef.current
      if (!n) return
      const drag = dragStateRef.current
      const baseScale = drag ? drag.origin : n.scale
      const nextScale = computeScaleForDimension(
        n.asset.dimensions,
        baseScale,
        axis,
        requestedDimension,
        uniformScale,
      )
      if (!nextScale || sameScale(nextScale, n.scale)) return
      if (drag) drag.changed = true
      handleUpdate({ scale: nextScale })
    },
    [handleUpdate, uniformScale],
  )

  const handleDimensionCommit = useCallback(
    (axis: DimensionAxis, finalDimension: number) => {
      // Only finalize an active dimension drag once SliderControl has resumed
      // temporal tracking (on pointerup).
      if (!useScene.temporal.getState().isTracking) return
      const drag = dragStateRef.current
      dragStateRef.current = null
      if (!drag?.changed) return
      const n = nodeRef.current
      if (!n) return
      const { origin } = drag
      const nextScale = computeScaleForDimension(
        n.asset.dimensions,
        origin,
        axis,
        finalDimension,
        uniformScale,
      )
      // Restore the exact pre-drag scale while history tracking is paused so
      // the final write records a single undo entry back to `origin`.
      restoreDragOrigin(drag)
      if (!nextScale || sameScale(nextScale, origin)) return
      handleUpdate({ scale: nextScale })
    },
    [handleUpdate, restoreDragOrigin, uniformScale],
  )

  const handleDimensionCancel = useCallback(() => {
    const drag = dragStateRef.current
    dragStateRef.current = null
    if (drag?.changed) restoreDragOrigin(drag)
  }, [restoreDragOrigin])

  const handleClose = useCallback(() => {
    setSelection({ selectedIds: [] })
  }, [setSelection])

  const handleMove = useCallback(() => {
    if (node) {
      triggerSFX('sfx:item-pick')
      setMovingNode(node)
      setSelection({ selectedIds: [] })
    }
  }, [node, setMovingNode, setSelection])

  const handleDuplicate = useCallback(() => {
    if (node) duplicateNodeAndPickUp(node)
  }, [node])

  const handleDelete = useCallback(() => {
    if (!selectedId) return
    triggerSFX('sfx:item-delete')
    deleteNode(selectedId as AnyNode['id'])
    setSelection({ selectedIds: [] })
  }, [selectedId, deleteNode, setSelection])

  if (!(node && node.type === 'item' && selectedId)) return null

  return (
    <PanelWrapper
      icon={scriptImages(node)?.thumbnail ?? (node.asset.thumbnail || '/icons/item.webp')}
      onClose={handleClose}
      title={node.name || node.asset.name}
      width={300}
    >
      {fitWarning && (
        <div className="mx-1 mb-1 flex gap-2 rounded-lg bg-amber-400/10 px-3 py-2 text-xs">
          <span className="font-semibold text-amber-700 dark:text-amber-400">!</span>
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">{fitWarning.line}</span>
            {fitWarning.detail && (
              <span className="text-muted-foreground">{fitWarning.detail}</span>
            )}
          </div>
        </div>
      )}
      <AuthoredParams node={node} />

      <PanelSection title={i18n._({ id: 'node.item.panel.position', message: 'Position' })}>
        <SliderControl
          label={
            <>
              X
              <sub className="ml-[1px] text-[11px] opacity-70">
                {i18n._({ id: 'node.item.panel.pos', message: 'pos' })}
              </sub>
            </>
          }
          max={node.position[0] + 2}
          min={node.position[0] - 2}
          onChange={(value) =>
            handleUpdate({ position: [value, node.position[1], node.position[2]] })
          }
          precision={2}
          step={0.01}
          unit="m"
          value={node.position[0]}
        />
        <SliderControl
          label={
            <>
              Y
              <sub className="ml-[1px] text-[11px] opacity-70">
                {i18n._({ id: 'node.item.panel.pos', message: 'pos' })}
              </sub>
            </>
          }
          max={node.position[1] + 2}
          min={node.position[1] - 2}
          onChange={(value) =>
            handleUpdate({ position: [node.position[0], value, node.position[2]] })
          }
          precision={2}
          step={0.01}
          unit="m"
          value={node.position[1]}
        />
        <SliderControl
          label={
            <>
              Z
              <sub className="ml-[1px] text-[11px] opacity-70">
                {i18n._({ id: 'node.item.panel.pos', message: 'pos' })}
              </sub>
            </>
          }
          max={node.position[2] + 2}
          min={node.position[2] - 2}
          onChange={(value) =>
            handleUpdate({ position: [node.position[0], node.position[1], value] })
          }
          precision={2}
          step={0.01}
          unit="m"
          value={node.position[2]}
        />
      </PanelSection>

      <PanelSection title={i18n._({ id: 'node.item.panel.rotation', message: 'Rotation' })}>
        <TiltSlider axis={0} label="X" node={node} onUpdate={handleUpdate} />
        <SliderControl
          label={
            <>
              Y
              <sub className="ml-[1px] text-[11px] opacity-70">
                {i18n._({ id: 'node.item.panel.rot', message: 'rot' })}
              </sub>
            </>
          }
          max={Math.round((node.rotation[1] * 180) / Math.PI) + 45}
          min={Math.round((node.rotation[1] * 180) / Math.PI) - 45}
          onChange={(degrees) => {
            const radians = (degrees * Math.PI) / 180
            handleUpdate({ rotation: [node.rotation[0], radians, node.rotation[2]] })
          }}
          precision={0}
          step={1}
          unit="°"
          value={Math.round((node.rotation[1] * 180) / Math.PI)}
        />
        <TiltSlider axis={2} label="Z" node={node} onUpdate={handleUpdate} />
        <div className="flex gap-1.5 px-1 pt-2 pb-1">
          <ActionButton
            label="-45°"
            onClick={() => {
              triggerSFX('sfx:item-rotate')
              const currentDegrees = (node.rotation[1] * 180) / Math.PI
              const radians = ((currentDegrees - 45) * Math.PI) / 180
              handleUpdate({ rotation: [node.rotation[0], radians, node.rotation[2]] })
            }}
          />
          <ActionButton
            label="+45°"
            onClick={() => {
              triggerSFX('sfx:item-rotate')
              const currentDegrees = (node.rotation[1] * 180) / Math.PI
              const radians = ((currentDegrees + 45) * Math.PI) / 180
              handleUpdate({ rotation: [node.rotation[0], radians, node.rotation[2]] })
            }}
          />
        </div>
      </PanelSection>

      <PanelSection title={i18n._({ id: 'node.item.panel.scale', message: 'Scale' })}>
        <div className="flex items-center justify-between px-2 pb-2">
          <span className="font-medium text-[10px] text-muted-foreground/80 uppercase tracking-wider">
            {i18n._({ id: 'node.item.panel.uniformScale', message: 'Uniform Scale' })}
          </span>
          <button
            aria-label={i18n._({ id: 'node.item.panel.uniformScale', message: 'Uniform Scale' })}
            aria-pressed={uniformScale}
            className={
              uniformScale
                ? 'flex h-6 w-6 items-center justify-center rounded-md bg-black/8 dark:bg-[#3e3e3e] text-muted-foreground transition-colors hover:text-foreground'
                : 'flex h-6 w-6 items-center justify-center rounded-md bg-black/4 dark:bg-[#2C2C2E] text-muted-foreground transition-colors hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground'
            }
            onClick={() => setUniformScale((v) => !v)}
            type="button"
          >
            {uniformScale ? <Link className="h-3.5 w-3.5" /> : <Link2Off className="h-3.5 w-3.5" />}
          </button>
        </div>

        {uniformScale ? (
          <SliderControl
            label={
              <>
                {i18n._({ id: 'node.item.panel.xyz', message: 'XYZ' })}
                <sub className="ml-[1px] text-[11px] opacity-70">
                  {i18n._({ id: 'node.item.panel.scale2', message: 'scale' })}
                </sub>
              </>
            }
            max={MAX_ITEM_SCALE}
            min={MIN_ITEM_SCALE}
            onChange={(value) => {
              const v = Math.max(MIN_ITEM_SCALE, value)
              handleUpdate({ scale: [v, v, v] })
            }}
            precision={2}
            step={0.1}
            value={Math.round(node.scale[0] * 100) / 100}
          />
        ) : (
          <>
            <SliderControl
              label={
                <>
                  X
                  <sub className="ml-[1px] text-[11px] opacity-70">
                    {i18n._({ id: 'node.item.panel.scale2', message: 'scale' })}
                  </sub>
                </>
              }
              max={MAX_ITEM_SCALE}
              min={MIN_ITEM_SCALE}
              onChange={(value) =>
                handleUpdate({
                  scale: [Math.max(MIN_ITEM_SCALE, value), node.scale[1], node.scale[2]],
                })
              }
              precision={2}
              step={0.1}
              value={Math.round(node.scale[0] * 100) / 100}
            />
            <SliderControl
              label={
                <>
                  Y
                  <sub className="ml-[1px] text-[11px] opacity-70">
                    {i18n._({ id: 'node.item.panel.scale2', message: 'scale' })}
                  </sub>
                </>
              }
              max={MAX_ITEM_SCALE}
              min={MIN_ITEM_SCALE}
              onChange={(value) =>
                handleUpdate({
                  scale: [node.scale[0], Math.max(MIN_ITEM_SCALE, value), node.scale[2]],
                })
              }
              precision={2}
              step={0.1}
              value={Math.round(node.scale[1] * 100) / 100}
            />
            <SliderControl
              label={
                <>
                  Z
                  <sub className="ml-[1px] text-[11px] opacity-70">
                    {i18n._({ id: 'node.item.panel.scale2', message: 'scale' })}
                  </sub>
                </>
              }
              max={MAX_ITEM_SCALE}
              min={MIN_ITEM_SCALE}
              onChange={(value) =>
                handleUpdate({
                  scale: [node.scale[0], node.scale[1], Math.max(MIN_ITEM_SCALE, value)],
                })
              }
              precision={2}
              step={0.1}
              value={Math.round(node.scale[2] * 100) / 100}
            />
          </>
        )}
      </PanelSection>

      {(() => {
        const editableAxes = editableDimensionAxes(node.asset.dimensions)
        if (editableAxes.length === 0) return null
        const scaled = getScaledDimensions(node)
        const axisLabels: Record<DimensionAxis, string> = {
          0: i18n._({ id: 'node.item.panel.width', message: 'Width' }),
          1: i18n._({ id: 'node.item.panel.height', message: 'Height' }),
          2: i18n._({ id: 'node.item.panel.depth', message: 'Depth' }),
        }
        return (
          <PanelSection title={i18n._({ id: 'node.item.panel.dimensions', message: 'Dimensions' })}>
            <div className="flex items-center justify-between px-2 pb-2">
              <span className="font-medium text-[10px] text-muted-foreground/80 uppercase tracking-wider">
                {i18n._({ id: 'node.item.panel.lockAspectRatio', message: 'Lock Aspect Ratio' })}
              </span>
              <button
                aria-label={i18n._({
                  id: 'node.item.panel.lockAspectRatio',
                  message: 'Lock Aspect Ratio',
                })}
                aria-pressed={uniformScale}
                className={
                  uniformScale
                    ? 'flex h-6 w-6 items-center justify-center rounded-md bg-black/8 dark:bg-[#3e3e3e] text-muted-foreground transition-colors hover:text-foreground'
                    : 'flex h-6 w-6 items-center justify-center rounded-md bg-black/4 dark:bg-[#2C2C2E] text-muted-foreground transition-colors hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground'
                }
                onClick={() => setUniformScale((v) => !v)}
                type="button"
              >
                {uniformScale ? (
                  <Link className="h-3.5 w-3.5" />
                ) : (
                  <Link2Off className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
            {editableAxes.map((axis) => (
              <SliderControl
                key={`${node.id}:${axis}`}
                label={axisLabels[axis]}
                max={node.asset.dimensions[axis] * MAX_ITEM_SCALE}
                min={node.asset.dimensions[axis] * MIN_ITEM_SCALE}
                onCancel={handleDimensionCancel}
                onChange={(value) => handleDimensionChange(axis, value)}
                onCommit={(value) => handleDimensionCommit(axis, value)}
                onDragStart={handleDimensionDragStart}
                precision={2}
                restoreOnCommit={false}
                step={0.01}
                unit="m"
                value={Math.abs(scaled[axis])}
              />
            ))}
          </PanelSection>
        )
      })()}

      <PanelSection title={i18n._({ id: 'node.item.panel.actions', message: 'Actions' })}>
        <ActionGroup>
          <ActionButton
            icon={<Move className="h-3.5 w-3.5" />}
            label={i18n._({ id: 'node.item.panel.move', message: 'Move' })}
            onClick={handleMove}
          />
          <ActionButton
            icon={<Copy className="h-3.5 w-3.5" />}
            label={i18n._({ id: 'node.item.panel.duplicate', message: 'Duplicate' })}
            onClick={handleDuplicate}
          />
          <ActionButton
            className="hover:bg-red-500/20"
            icon={<Trash2 className="h-3.5 w-3.5 text-red-600 dark:text-red-400" />}
            label={i18n._({ id: 'node.item.panel.delete', message: 'Delete' })}
            onClick={handleDelete}
          />
        </ActionGroup>
      </PanelSection>
    </PanelWrapper>
  )
}

/** Tilt about X or Z: aiming a spotlight, leaning a frame. Y stays the main turn above. */
function TiltSlider({
  axis,
  label,
  node,
  onUpdate,
}: {
  axis: 0 | 2
  label: string
  node: ItemNode
  onUpdate: (updates: Partial<ItemNode>) => void
}) {
  const i18n = usePascalI18n()
  return (
    <SliderControl
      label={
        <>
          {label}
          <sub className="ml-[1px] text-[11px] opacity-70">
            {i18n._({ id: 'node.item.panel.rot', message: 'rot' })}
          </sub>
        </>
      }
      max={180}
      min={-180}
      onChange={(degrees) => {
        const rotation = [...node.rotation] as [number, number, number]
        rotation[axis] = (degrees * Math.PI) / 180
        onUpdate({ rotation })
      }}
      precision={0}
      step={1}
      unit="°"
      value={Math.round((node.rotation[axis] * 180) / Math.PI)}
    />
  )
}
