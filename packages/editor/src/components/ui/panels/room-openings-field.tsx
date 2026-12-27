'use client'

import { type AnyNodeId, area, type FloorOpeningNode, formatAreaLabel, usePascalI18n, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useMemo } from 'react'
import {
  finishFloorEdit,
  roomSurfaceOpenings,
  selectFloorOpening,
  startFloorEdit,
  useFloorEditSession,
} from '../../../lib/floor-edit-session'
import { type OpeningSurface, startOpeningDraft } from '../../../lib/floor-opening-draft'
import { pill } from './room-construction-rows'
import { ShapeChoice } from './shape-choice'

/**
 * A room's openings through its floor (or its ceiling), inside the row's
 * settings. The floor has "Edit floor": a session that outlines the openings
 * and lists them, with "Cut opening" to draw another — Rectangle or Polygon,
 * picked before drawing. The ceiling cuts directly (its own shape editing is
 * "Edit shape").
 */
export function RoomOpeningsField({
  zoneId,
  surface,
}: {
  zoneId: string
  surface: OpeningSurface
}) {
  const i18n = usePascalI18n()
  const nodes = useScene((scene) => scene.nodes)
  const unit = useViewer((s) => s.unit)
  const readOnly = useScene((scene) => scene.readOnly)
  const openings = useMemo(() => {
    const rows = new Map<string, { opening: FloorOpeningNode; size: number }>()
    for (const opening of roomSurfaceOpenings(nodes, zoneId, surface)) {
      const key = opening.source === 'room' ? (opening.ownerId ?? opening.id) : opening.id
      const row = rows.get(key) ?? { opening, size: 0 }
      row.size += area([{ outer: opening.polygon, holes: [] }])
      rows.set(key, row)
    }
    return [...rows.values()]
  }, [nodes, zoneId, surface])
  const openingCount = i18n._({
    id: 'editor.panels.roomOpeningsField.openings',
    // {number} rather than #: counts are written without grouping, as before ("1000 openings").
    message: '{count, plural, =0 {No openings} one {{number} opening} other {{number} openings}}',
    values: { count: openings.length, number: String(openings.length) },
  })
  const editing = useFloorEditSession((s) => surface === 'floor' && s.session?.zoneId === zoneId)
  const cut = (
    <ShapeChoice
      data={`cut-opening-${surface}`}
      disabled={readOnly}
      label={i18n._({ id: 'editor.panels.roomOpeningsField.cutOpening', message: 'Cut opening' })}
      onPick={(shape) => startOpeningDraft(zoneId, surface, shape)}
    />
  )
  if (surface === 'ceiling')
    return (
      <div className="flex flex-col gap-1" data-room-openings={surface}>
        {openings.length > 0 && <span>{openingCount}</span>}
        {cut}
      </div>
    )
  if (!editing)
    return (
      <div className="flex min-h-7 items-center justify-between gap-3" data-room-openings={surface}>
        <span>{openingCount}</span>
        <button
          className={pill}
          data-edit-floor
          onClick={() => startFloorEdit(zoneId)}
          type="button"
        >
          {i18n._({ id: 'editor.panels.roomOpeningsField.editFloor', message: 'Edit floor' })}
        </button>
      </div>
    )
  return (
    <div className="flex flex-col gap-1.5" data-room-openings={surface} data-editing-floor>
      {openings.length === 0 ? (
        <p>{i18n._({ id: 'editor.panels.roomOpeningsField.noOpeningsYetCutOneFor', message: 'No openings yet. Cut one for a stair void or a hatch.' })}</p>
      ) : (
        openings.map(({ opening, size }, index) => (
          <button
            className="flex items-center justify-between rounded-md px-2 py-1 text-left transition-colors hover:bg-accent"
            data-floor-opening-row={opening.id}
            key={opening.id}
            onClick={() => selectFloorOpening(opening)}
            type="button"
          >
            <span className="text-foreground">
              {opening.source === 'room'
                ? i18n._({
                    id: 'editor.panels.roomOpeningsField.roomOpening',
                    message: 'Opening made by {room}',
                    values: {
                      room: nodes[opening.ownerId as AnyNodeId]?.name ||
                        i18n._({ id: 'editor.panels.roomPanel.room', message: 'Room' }),
                    },
                  })
                : opening.source === 'stair'
                  ? i18n._({ id: 'editor.panels.roomOpeningsField.stairOpening', message: 'Stair opening' })
                  : opening.source === 'elevator'
                    ? i18n._({ id: 'editor.panels.roomOpeningsField.elevatorOpening', message: 'Elevator opening' })
                    : i18n._({
                        id: 'editor.panels.roomOpeningsField.openingNumber',
                        message: 'Opening {number}',
                        values: { number: index + 1 },
                      })}
            </span>
            <span className="font-mono tabular-nums">
              {formatAreaLabel(size, unit, 2)}
            </span>
          </button>
        ))
      )}
      {cut}
      <div className="flex items-center justify-end gap-2">
        <button
          className={pill}
          data-finish-floor-edit
          onClick={finishFloorEdit}
          type="button"
        >
          {i18n._({ id: 'editor.panels.roomOpeningsField.done', message: 'Done' })}
        </button>
      </div>
    </div>
  )
}
