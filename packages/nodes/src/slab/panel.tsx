'use client'

import {
  type AnyNode,
  formatAreaLabel,
  formatFixed,
  formatLength,
  getAreaUnitLabel,
  getSlabSlopePlane,
  hasSlabSlope,
  isDerivedNode,
  MAX_SLAB_SLOPE_DEGREES,
  MIN_SLAB_THICKNESS,
  normalizeSlabSlopeDirection,
  type SlabNode,
  squareMetersToAreaUnit,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { setSlabSurfaceScript } from '@pascal-app/core/agent-operations'
import {
  ActionButton,
  ActionGroup,
  FloorFoundationPanel,
  holeEditScope,
  PanelSection,
  PanelWrapper,
  ScriptedFinishRow,
  SegmentedControl,
  ShapeChoice,
  SliderControl,
  startOpeningDraft,
  triggerSFX,
  useEditingHole,
  useEditor,
  useInteractionScope,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Edit, Move, Plus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef } from 'react'
import {
  applySlabAnchorElevationChange,
  applySlabElevationPreset,
  applySlabRecessDepthChange,
  applySlabThicknessChange,
  applySlabTopChange,
  clampSlabElevation,
  getSlabAnchorElevation,
  getSlabBaseElevation,
  getSlabRecessDepth,
  resolveSlabSlopeDirectionUpdate,
  resolveSlabSlopePitchUpdate,
} from './elevation-limit'

/**
 * Phase 5 Stage E — slab inspector (kind-owned).
 *
 * 1:1 port of the legacy `SlabPanel`. Mounted via
 * `parametrics.customPanel` because the slab editor has shape-specific
 * concerns (elevation presets, area display, holes list with auto-
 * vs-manual provenance) that don't fit the auto-derived
 * `<ParametricInspector>` field model yet. When the inspector grows
 * `list` / `computed` / `action` field kinds, this panel collapses
 * into `parametrics.groups`.
 */
export function SlabPanel() {
  const i18n = usePascalI18n()
  const selectedId = useViewer((s) => s.selection.selectedIds[0])
  const unit = useViewer((s) => s.unit)
  const setSelection = useViewer((s) => s.setSelection)
  const editingHole = useEditingHole()
  const setMovingNode = useEditor((s) => s.setMovingNode)
  const room = useEditor((s) => s.room)

  const node = useScene((s) =>
    selectedId ? (s.nodes[selectedId as AnyNode['id']] as SlabNode | undefined) : undefined,
  )

  useEffect(() => {
    if (!node?.plateRole || node.plateRole === 'base' || !node.parentId || !node.zoneIds?.[0])
      return
    useViewer.getState().setSelection({ selectedIds: [] })
    useEditor.getState().selectRoom({ levelId: node.parentId, zoneId: node.zoneIds[0] })
  }, [node])

  // Stable handler refs so slider drags don't trigger a Maximum update depth
  // cascade; see "Custom panels" in wiki/architecture/node-definitions.md.
  const nodeRef = useRef(node)
  nodeRef.current = node

  const handleUpdate = useCallback(
    (updates: Partial<SlabNode>) => {
      if (!selectedId) return
      useScene.getState().updateNode(selectedId as AnyNode['id'], updates)
    },
    [selectedId],
  )

  const handleElevationChange = useCallback(
    (proposed: number) => {
      const current = nodeRef.current
      if (!current) return
      const { elevation } = clampSlabElevation(useScene.getState().nodes, current, proposed)
      handleUpdate(applySlabTopChange(current, elevation))
    },
    [handleUpdate],
  )

  const handleThicknessChange = useCallback(
    (proposed: number) => {
      const current = nodeRef.current
      if (!current) return
      const base = getSlabBaseElevation(current)
      const requested = applySlabThicknessChange(current, proposed)
      const clamped = clampSlabElevation(useScene.getState().nodes, current, requested.elevation)
      handleUpdate(
        applySlabThicknessChange(current, Math.max(MIN_SLAB_THICKNESS, clamped.elevation - base)),
      )
    },
    [handleUpdate],
  )

  const handleAnchorChange = useCallback(
    (proposed: number) => {
      const current = nodeRef.current
      if (!current) return
      const patch = applySlabAnchorElevationChange(current, proposed)
      const requestedTop = patch.elevation ?? current.elevation
      const { elevation } = clampSlabElevation(useScene.getState().nodes, current, requestedTop)
      if (current.recessed) {
        const delta = elevation - requestedTop
        handleUpdate({
          ...patch,
          elevation,
          recessedRimElevation: (patch.recessedRimElevation ?? proposed) + delta,
        })
        return
      }
      handleUpdate(applySlabAnchorElevationChange(current, elevation - current.thickness))
    },
    [handleUpdate],
  )

  const handleRecessDepthChange = useCallback(
    (proposed: number) => {
      const current = nodeRef.current
      if (!current?.recessed) return
      handleUpdate(applySlabRecessDepthChange(current, proposed))
    },
    [handleUpdate],
  )

  const handleElevationPreset = useCallback(
    (signedDepth: number) => {
      const current = nodeRef.current
      if (!current) return
      const anchor = getSlabAnchorElevation(current)
      const requested = applySlabElevationPreset(current, signedDepth)
      if (requested.recessed) {
        handleUpdate(requested)
        return
      }
      const requestedTop = requested.elevation ?? current.elevation
      const { elevation } = clampSlabElevation(useScene.getState().nodes, current, requestedTop)
      const thickness = Math.max(MIN_SLAB_THICKNESS, elevation - anchor)
      handleUpdate({ ...requested, elevation: anchor + thickness, thickness })
    },
    [handleUpdate],
  )

  const handleTerrainModeChange = useCallback(
    (mode: 'fixed' | 'terrain') => {
      handleUpdate({ fillToTerrain: mode === 'terrain' ? true : undefined })
    },
    [handleUpdate],
  )

  const handleSlopePitchChange = useCallback(
    (proposed: number) => {
      const current = nodeRef.current
      if (
        !current ||
        current.recessed ||
        current.plateRole ||
        current.autoFromWalls ||
        current.boundary === 'auto'
      )
        return
      const nextSlope = resolveSlabSlopePitchUpdate(useScene.getState().nodes, current, proposed)
      handleUpdate({ slope: nextSlope })
    },
    [handleUpdate],
  )

  const handleSlopeDirectionChange = useCallback(
    (proposed: number) => {
      const current = nodeRef.current
      if (!current || current.recessed || !hasSlabSlope(current)) return
      const nextSlope = resolveSlabSlopeDirectionUpdate(
        useScene.getState().nodes,
        current,
        proposed,
      )
      if (nextSlope !== current.slope) {
        handleUpdate({ slope: nextSlope })
      }
    },
    [handleUpdate],
  )

  const handleRotateSlopeDirection = useCallback(
    (deltaDegrees: number) => {
      const current = nodeRef.current
      if (!current || current.recessed || !hasSlabSlope(current)) return
      const nextSlope = resolveSlabSlopeDirectionUpdate(
        useScene.getState().nodes,
        current,
        (current.slope?.direction ?? 0) + deltaDegrees,
        deltaDegrees,
      )
      if (nextSlope !== current.slope) {
        handleUpdate({ slope: nextSlope })
      }
    },
    [handleUpdate],
  )

  const handleClose = useCallback(() => {
    setSelection({ selectedIds: [] })
    useInteractionScope
      .getState()
      .endIf((scope) => scope.kind === 'reshaping' && scope.reshape === 'hole')
  }, [setSelection])

  useEffect(() => {
    if (!node) {
      useInteractionScope
        .getState()
        .endIf((scope) => scope.kind === 'reshaping' && scope.reshape === 'hole')
    }
  }, [node])

  useEffect(() => {
    return () => {
      useInteractionScope
        .getState()
        .endIf((scope) => scope.kind === 'reshaping' && scope.reshape === 'hole')
    }
  }, [])

  const handleAddHole = useCallback(() => {
    if (!(node && selectedId)) return

    const polygon = node.polygon
    let cx = 0
    let cz = 0
    for (const [x, z] of polygon) {
      cx += x
      cz += z
    }
    cx /= polygon.length
    cz /= polygon.length

    const holeSize = 0.5
    const newHole: Array<[number, number]> = [
      [cx - holeSize, cz - holeSize],
      [cx + holeSize, cz - holeSize],
      [cx + holeSize, cz + holeSize],
      [cx - holeSize, cz + holeSize],
    ]
    const currentHoles = node?.holes || []
    const currentMetadata = currentHoles.map(
      (_, index) => node?.holeMetadata?.[index] ?? { source: 'manual' as const },
    )
    handleUpdate({
      holes: [...currentHoles, newHole],
      holeMetadata: [...currentMetadata, { source: 'manual' }],
    })
    useInteractionScope
      .getState()
      .begin(holeEditScope({ nodeId: selectedId, holeIndex: currentHoles.length }))
  }, [node, selectedId, handleUpdate])

  const handleEditHole = useCallback(
    (index: number) => {
      if (!selectedId) return
      useInteractionScope.getState().begin(holeEditScope({ nodeId: selectedId, holeIndex: index }))
    },
    [selectedId],
  )

  const handleDeleteHole = useCallback(
    (index: number) => {
      if (!selectedId) return
      const currentHoles = node?.holes || []
      if ((node?.holeMetadata?.[index]?.source ?? 'manual') !== 'manual') return
      const newHoles = currentHoles.filter((_, i) => i !== index)
      const currentMetadata = currentHoles.map(
        (_, metadataIndex) => node?.holeMetadata?.[metadataIndex] ?? { source: 'manual' as const },
      )
      const newMetadata = currentMetadata.filter((_, i) => i !== index)
      handleUpdate({ holes: newHoles, holeMetadata: newMetadata })
      if (editingHole?.nodeId === selectedId && editingHole?.holeIndex === index) {
        useInteractionScope
          .getState()
          .endIf((scope) => scope.kind === 'reshaping' && scope.reshape === 'hole')
      }
    },
    [selectedId, node?.holes, node?.holeMetadata, handleUpdate, editingHole],
  )

  const handleMove = useCallback(() => {
    if (!node) return
    triggerSFX('sfx:item-pick')
    setMovingNode(node)
    setSelection({ selectedIds: [] })
  }, [node, setMovingNode, setSelection])

  if (!(node && node.type === 'slab' && selectedId)) return null

  if (node.plateRole === 'base') return <FloorFoundationPanel node={node} onClose={handleClose} />
  const derived = isDerivedNode(node)
  const openingZoneId =
    room && node.zoneIds?.includes(room.zoneId) ? room.zoneId : node.zoneIds?.[0]

  const calculateArea = (polygon: Array<[number, number]>): number => {
    if (polygon.length < 3) return 0
    let area = 0
    const n = polygon.length
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      const current = polygon[i]
      const next = polygon[j]
      if (!(current && next)) continue
      area += current[0] * next[1]
      area -= next[0] * current[1]
    }
    return Math.abs(area) / 2
  }

  const area = calculateArea(node.polygon)
  const canSlope = !node.plateRole && !node.recessed && !derived
  const slopePlane = getSlabSlopePlane(node)
  const slopePitch = slopePlane.sloped ? (node.slope?.pitch ?? 0) : 0
  const slopeDirection = normalizeSlabSlopeDirection(node.slope?.direction ?? 0)
  const gradeToDegrees = (grade: number) => (Math.atan(grade) * 180) / Math.PI
  const slopePresets = [
    {
      label: i18n._({ id: 'node.slab.panel.slopeFlat', message: 'Flat (0°)' }),
      pitch: 0,
    },
    {
      label: i18n._({ id: 'node.slab.panel.slopeDrainage', message: 'Drainage (2%)' }),
      pitch: gradeToDegrees(0.02),
    },
    {
      label: i18n._({ id: 'node.slab.panel.slopeAdaRamp', message: 'Ramp 1:12' }),
      pitch: gradeToDegrees(1 / 12),
    },
    {
      label: i18n._({ id: 'node.slab.panel.slopeDriveway', message: 'Driveway (12%)' }),
      pitch: gradeToDegrees(0.12),
    },
  ]

  // Clean preset values per display system; imperial stores exact meters
  // for whole-inch offsets.
  const elevationPresets =
    unit === 'imperial'
      ? [
          {
            label: i18n._({ id: 'node.slab.panel.sunken6', message: 'Sunken (6")' }),
            elevation: -0.1524,
          },
          {
            label: i18n._({ id: 'node.slab.panel.thin1', message: 'Thin (1")' }),
            elevation: 0.0254,
          },
          {
            label: i18n._({ id: 'node.slab.panel.standard2', message: 'Standard (2")' }),
            elevation: 0.0508,
          },
          {
            label: i18n._({ id: 'node.slab.panel.thick6', message: 'Thick (6")' }),
            elevation: 0.1524,
          },
        ]
      : [
          {
            label: i18n._({ id: 'node.slab.panel.sunken15cm', message: 'Sunken (15cm)' }),
            elevation: -0.15,
          },
          {
            label: i18n._({ id: 'node.slab.panel.thin2cm', message: 'Thin (2cm)' }),
            elevation: 0.02,
          },
          {
            label: i18n._({ id: 'node.slab.panel.standard5cm', message: 'Standard (5cm)' }),
            elevation: 0.05,
          },
          {
            label: i18n._({ id: 'node.slab.panel.thick15cm', message: 'Thick (15cm)' }),
            elevation: 0.15,
          },
        ]

  return (
    <PanelWrapper
      icon="/icons/floor.webp"
      onClose={handleClose}
      title={node.name || i18n._({ id: 'node.slab.panel.slab', message: 'Slab' })}
      width={320}
    >
      <PanelSection title={i18n._({ id: 'node.slab.panel.elevation', message: 'Elevation' })}>
        {/* Range mirrors the 20 m storey cap; `clampSlabElevation` in the
            write path stays the real bound against the level. */}
        <SliderControl
          label={
            node.recessed
              ? i18n._({ id: 'node.slab.panel.floor', message: 'Floor' })
              : i18n._({ id: 'node.slab.panel.surface', message: 'Surface' })
          }
          max={20}
          min={-3}
          onChange={handleElevationChange}
          precision={3}
          step={0.01}
          unit="m"
          value={node.elevation ?? 0.05}
        />

        <SliderControl
          label={
            node.recessed
              ? i18n._({ id: 'node.slab.panel.rim', message: 'Rim' })
              : i18n._({ id: 'node.slab.panel.base', message: 'Base' })
          }
          max={20}
          min={-3}
          onChange={handleAnchorChange}
          precision={3}
          step={0.01}
          unit="m"
          value={getSlabAnchorElevation(node)}
        />

        {node.recessed ? (
          <SliderControl
            label={i18n._({ id: 'node.slab.panel.depth', message: 'Depth' })}
            max={1000}
            min={MIN_SLAB_THICKNESS}
            onChange={handleRecessDepthChange}
            precision={2}
            step={0.01}
            unit="m"
            value={getSlabRecessDepth(node)}
          />
        ) : (
          <SliderControl
            label={i18n._({ id: 'node.slab.panel.thickness', message: 'Thickness' })}
            max={1000}
            min={MIN_SLAB_THICKNESS}
            onChange={handleThicknessChange}
            precision={2}
            step={0.01}
            unit="m"
            value={node.thickness ?? 0.05}
          />
        )}

        {!node.recessed && (
          <>
            <div className="px-1 font-medium text-[10px] text-muted-foreground/80 uppercase tracking-wider">
              {i18n._({ id: 'node.slab.panel.foundation', message: 'Foundation' })}
            </div>
            <SegmentedControl
              onChange={handleTerrainModeChange}
              options={[
                {
                  label: i18n._({ id: 'node.slab.panel.fixed', message: 'Fixed' }),
                  value: 'fixed',
                },
                {
                  label: i18n._({
                    id: 'node.slab.panel.followsTerrain',
                    message: 'Follows terrain',
                  }),
                  value: 'terrain',
                },
              ]}
              value={node.fillToTerrain ? 'terrain' : 'fixed'}
            />
            {node.fillToTerrain && (
              <div className="px-1 text-[11px] text-muted-foreground">
                {i18n._({
                  id: 'node.slab.panel.extendsThePerimeterDownToTerrain',
                  message:
                    'Extends the perimeter down to terrain. The flat surface, base, and thickness stay unchanged.',
                })}
              </div>
            )}
          </>
        )}

        <div className="mt-2 grid grid-cols-2 gap-1.5 px-1 pb-1">
          {elevationPresets.map((preset) => (
            <ActionButton
              key={preset.label}
              label={preset.label}
              onClick={() => handleElevationPreset(preset.elevation)}
            />
          ))}
        </div>
      </PanelSection>

      {canSlope && (
        <PanelSection title={i18n._({ id: 'node.slab.panel.slope', message: 'Slope' })}>
          <SliderControl
            label={i18n._({ id: 'node.slab.panel.pitch', message: 'Pitch' })}
            max={MAX_SLAB_SLOPE_DEGREES}
            min={0}
            onChange={handleSlopePitchChange}
            precision={1}
            step={0.5}
            unit="°"
            value={slopePitch}
          />

          {slopePitch > 0 && (
            <>
              <SliderControl
                label={i18n._({ id: 'node.slab.panel.direction', message: 'Direction' })}
                max={360}
                min={0}
                onChange={handleSlopeDirectionChange}
                precision={0}
                step={1}
                unit="°"
                value={slopeDirection}
              />

              <div className="mt-1 grid grid-cols-2 gap-1.5 px-1">
                <ActionButton
                  label={i18n._({ id: 'node.slab.panel.rotate90', message: 'Rotate 90°' })}
                  onClick={() => handleRotateSlopeDirection(90)}
                />
                <ActionButton
                  label={i18n._({ id: 'node.slab.panel.flipSlope', message: 'Flip 180°' })}
                  onClick={() => handleRotateSlopeDirection(180)}
                />
              </div>

              <div className="mt-1.5 flex items-center justify-between px-2 py-0.5 text-muted-foreground text-xs">
                <span>{i18n._({ id: 'node.slab.panel.grade', message: 'Grade' })}</span>
                <span className="font-mono text-foreground dark:text-white">
                  {formatFixed(slopePlane.grade * 100, 1)}% · +
                  {formatLength(slopePlane.rise, unit === 'imperial' ? 'ft' : 'm', { max: 2 })}
                </span>
              </div>
            </>
          )}

          <div className="mt-2 grid grid-cols-2 gap-1.5 px-1 pb-1">
            {slopePresets.map((preset) => (
              <ActionButton
                key={preset.label}
                label={preset.label}
                onClick={() => handleSlopePitchChange(preset.pitch)}
              />
            ))}
          </div>
        </PanelSection>
      )}

      <PanelSection title={i18n._({ id: 'node.slab.panel.info', message: 'Info' })}>
        <div className="flex items-center justify-between px-2 py-1 text-muted-foreground text-sm">
          <span>{i18n._({ id: 'node.slab.panel.area', message: 'Area' })}</span>
          <span className="font-mono text-foreground dark:text-white">
            {formatAreaLabel(area, unit, 2)}
          </span>
        </div>
      </PanelSection>

      <PanelSection title={i18n._({ id: 'node.slab.panel.holes', message: 'Holes' })}>
        {node.holes && node.holes.length > 0 ? (
          <div className="flex flex-col gap-1 pb-2">
            {node.holes.map((hole, index) => {
              const holeArea = calculateArea(hole)
              const isEditing =
                editingHole?.nodeId === selectedId && editingHole?.holeIndex === index
              const source = node.holeMetadata?.[index]?.source ?? 'manual'
              // A derived plate's holes are owned by its rooms and openings: an
              // opening's hole opens that opening, the rest are read-only.
              const openingId = derived ? node.holeMetadata?.[index]?.openingId : undefined
              const isAutoHole = source !== 'manual' || derived
              const autoLabel =
                source === 'elevator'
                  ? i18n._({ id: 'node.cutout.autoElevator', message: 'Auto elevator cutout' })
                  : source === 'stair'
                    ? i18n._({ id: 'node.cutout.autoStair', message: 'Auto stair cutout' })
                    : source === 'floor-opening'
                      ? i18n._({ id: 'node.cutout.opening', message: 'Opening' })
                      : i18n._({ id: 'node.cutout.room', message: 'Room cutout' })
              return (
                <div
                  className={`flex items-center justify-between rounded-lg border p-2 transition-colors ${
                    isEditing
                      ? 'border-primary/50 bg-primary/10'
                      : 'border-transparent hover:bg-accent/30'
                  }`}
                  key={index}
                >
                  <div className="min-w-0 flex-1">
                    <p
                      className={`font-medium text-xs ${isEditing ? 'text-primary' : 'text-foreground dark:text-white'}`}
                    >
                      {isEditing
                        ? i18n._({
                            id: 'node.holeEditing',
                            message: 'Hole {number} (Editing)',
                            values: { number: index + 1 },
                          })
                        : i18n._({
                            id: 'node.holeNumber',
                            message: 'Hole {number}',
                            values: { number: index + 1 },
                          })}
                    </p>
                    <p className="text-[10px] text-muted-foreground">
                      {i18n._({
                        id: 'node.holeSummary',
                        message:
                          '{area} {unit} · {count, plural, one {{points} pt} other {{points} pts}} · {source}',
                        values: {
                          area: formatFixed(
                            squareMetersToAreaUnit(holeArea, unit),
                            2,
                            i18n.getLocale(),
                          ),
                          unit: getAreaUnitLabel(unit),
                          count: hole.length,
                          points: String(hole.length),
                          source: isAutoHole
                            ? autoLabel
                            : i18n._({ id: 'node.hole.manual', message: 'Manual' }),
                        },
                      })}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    {isEditing ? (
                      <ActionButton
                        className="h-7 bg-primary text-primary-foreground hover:bg-primary/90"
                        label={i18n._({ id: 'node.slab.panel.done', message: 'Done' })}
                        onClick={() =>
                          useInteractionScope
                            .getState()
                            .endIf(
                              (scope) => scope.kind === 'reshaping' && scope.reshape === 'hole',
                            )
                        }
                      />
                    ) : openingId ? (
                      <button
                        className="flex h-7 w-7 items-center justify-center rounded-md bg-black/4 dark:bg-[#2C2C2E] text-muted-foreground hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground"
                        data-slab-hole-opening={openingId}
                        onClick={() => setSelection({ selectedIds: [openingId as AnyNode['id']] })}
                        type="button"
                      >
                        <Edit className="h-3.5 w-3.5" />
                      </button>
                    ) : isAutoHole ? (
                      <div className="rounded-md bg-black/4 dark:bg-[#2C2C2E] px-2 py-1 text-[10px] text-muted-foreground">
                        {i18n._({ id: 'node.slab.panel.auto', message: 'Auto' })}
                      </div>
                    ) : (
                      <>
                        <button
                          className="flex h-7 w-7 items-center justify-center rounded-md bg-black/4 dark:bg-[#2C2C2E] text-muted-foreground hover:bg-black/8 dark:hover:bg-[#3e3e3e] hover:text-foreground"
                          onClick={() => handleEditHole(index)}
                          type="button"
                        >
                          <Edit className="h-3.5 w-3.5" />
                        </button>
                        <button
                          className="flex h-7 w-7 items-center justify-center rounded-md bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20 hover:text-red-700 dark:hover:text-red-300"
                          onClick={() => handleDeleteHole(index)}
                          type="button"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="px-2 py-3 text-center text-muted-foreground text-xs">
            {i18n._({ id: 'node.slab.panel.noHoles', message: 'No holes' })}
          </div>
        )}

        <div className="px-1 pt-1 pb-1">
          {derived ? (
            // A derived plate's holes follow its rooms and their openings: cut an
            // opening (a hatch in a mezzanine) instead of editing the plate.
            <ShapeChoice
              className="px-1 text-muted-foreground text-xs"
              disabled={!openingZoneId}
              label={
                node.support === 'open'
                  ? i18n._({ id: 'node.slab.panel.cutHatch', message: 'Cut hatch' })
                  : i18n._({ id: 'node.slab.panel.cutOpening', message: 'Cut opening' })
              }
              onPick={(shape) => openingZoneId && startOpeningDraft(openingZoneId, 'floor', shape)}
            />
          ) : (
            <ActionButton
              className="w-full"
              disabled={editingHole?.nodeId === selectedId}
              icon={<Plus className="h-3.5 w-3.5" />}
              label={i18n._({ id: 'node.slab.panel.addHole', message: 'Add Hole' })}
              onClick={handleAddHole}
            />
          )}
        </div>
      </PanelSection>
      <SlabSurfaceScriptRow slabId={node.id} />
      <ActionGroup>
        <ActionButton
          icon={<Move className="h-3.5 w-3.5" />}
          label={i18n._({ id: 'node.slab.panel.move', message: 'Move' })}
          onClick={handleMove}
        />
      </ActionGroup>
    </PanelWrapper>
  )
}

/** The slab's surface a script builds, with its code to read and a way to take it off. */
function SlabSurfaceScriptRow({ slabId }: { slabId: string }) {
  const sha = useScene((scene) => {
    const slab = scene.nodes[slabId as AnyNode['id']]
    return slab?.type === 'slab' ? slab.surfaceScript?.script : undefined
  })
  if (!sha) return null
  return (
    <div className="border-border/50 border-b px-3 pb-3">
      <ScriptedFinishRow
        data-slab-surface-script={slabId}
        remove={() =>
          setSlabSurfaceScript(
            useScene.getState().nodes,
            { slabId, remove: true },
            { activeLevelId: null },
          ).changes
        }
        sha={sha}
      />
    </div>
  )
}

export default SlabPanel
