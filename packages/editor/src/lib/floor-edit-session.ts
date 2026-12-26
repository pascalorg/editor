import {
  type AnyNode,
  area,
  emitter,
  type FloorOpeningNode,
  intersection,
  nodeAt,
  openingOwner,
  openingsForSurface,
  removeFloorOpening,
  structureChangeBatch,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { create } from 'zustand'
import { markToolCancelConsumed } from '../hooks/use-keyboard'
import useEditor from '../store/use-editor'
import { cancelOpeningDraft } from './floor-opening-draft'
import { beginGesture, type GestureHandle } from './gesture-lifecycle'
import { selectRoom } from './room-selection-commands'
import { completeElementAction } from './room-zone-routing'
import { roomsOn } from './rooms'

// "Edit floor": the room's floor openings, outlined in 3D and on the plan,
// each a click away, with "Cut opening" to draw another. It
// is a standing mode rather than an interaction scope, so the scene stays
// clickable; it ends with Done or Escape (back to the room), when the room is
// deselected, or when another room or a tool is picked.

export type FloorEditSession = { zoneId: string; levelId: string }

export const useFloorEditSession = create<{ session: FloorEditSession | null }>(() => ({
  session: null,
}))

type Nodes = Readonly<Record<string, AnyNode>>

/**
 * The openings through one surface of a room: those whose cut reaches that
 * surface on the room's level (a floor opening here, a ceiling opening from
 * the storey below) and overlap the room's outline.
 */
export function roomSurfaceOpenings(
  nodes: Nodes,
  zoneId: string,
  surface: 'floor' | 'ceiling',
): FloorOpeningNode[] {
  const zone = nodeAt(nodes, zoneId, 'zone')
  if (!zone?.parentId) return []
  const outline = { outer: zone.polygon, holes: zone.holes ?? [] }
  const mezzanine = zone.floor?.support === 'open'
  return openingsForSurface(nodes, zone.parentId, surface, undefined, outline).filter((opening) =>
    mezzanine
      ? opening.hostZoneId === zoneId
      : !opening.hostZoneId && area(intersection(opening.polygon, outline)) > 1e-6,
  )
}

export function selectFloorOpening(opening: FloorOpeningNode) {
  if (opening.source !== 'room') {
    useViewer.getState().setSelection({ selectedIds: [opening.id] })
    return
  }
  const nodes: Nodes = useScene.getState().nodes
  const room = nodes[opening.ownerId ?? '']
  if (room?.type === 'zone' && room.parentId)
    selectRoom({ levelId: room.parentId, zoneId: room.id })
}

let edit: GestureHandle | null = null

export function startFloorEdit(zoneId: string): boolean {
  const zone = nodeAt(useScene.getState().nodes, zoneId, 'zone')
  if (!zone?.parentId) return false
  endFloorEdit()
  useFloorEditSession.setState({ session: { zoneId, levelId: zone.parentId } })
  emitter.on('tool:cancel', onToolCancel)
  edit = beginGesture({
    kind: 'floor-edit',
    standing: zoneId,
    keepSelection: true,
    // An opening of the room can be selected without the room.
    stale: () => useEditor.getState().room?.zoneId !== zoneId && !openingSelectedIn(zoneId),
    onCancel: endFloorEdit,
  })
  return true
}

export function endFloorEdit() {
  edit?.end()
  edit = null
  emitter.off('tool:cancel', onToolCancel)
  if (useFloorEditSession.getState().session) useFloorEditSession.setState({ session: null })
}

/** Done / Escape: ends the session on the room it edited. */
export function finishFloorEdit() {
  const session = useFloorEditSession.getState().session
  if (!session) return false
  endFloorEdit()
  completeElementAction({ room: session, point: null })
  return true
}

function onToolCancel(cancel?: { history?: boolean }) {
  // Nothing is in flight between openings: undo and redo go to the scene, only Escape ends it.
  if (cancel?.history || useViewer.getState().selection.selectedIds.length) return
  if (finishFloorEdit()) markToolCancelConsumed()
}

function openingSelectedIn(zoneId: string) {
  const nodes = useScene.getState().nodes as Nodes
  const [id] = useViewer.getState().selection.selectedIds
  return !!id && roomSurfaceOpenings(nodes, zoneId, 'floor').some((opening) => opening.id === id)
}

/** The room an opening belongs to: the selected room, else the room it overlaps most. */
export function openingRoom(nodes: Nodes, opening: FloorOpeningNode): string | null {
  if (opening.hostZoneId) return opening.hostZoneId
  const selected = useEditor.getState().room
  if (selected && selected.levelId === opening.parentId) return selected.zoneId
  let best: { id: string; overlap: number } | null = null
  for (const node of roomsOn(nodes, opening.parentId)) {
    const overlap = area(
      intersection(opening.polygon, { outer: node.polygon, holes: node.holes ?? [] }),
    )
    if (overlap > (best?.overlap ?? 1e-6)) best = { id: node.id, overlap }
  }
  return best?.id ?? null
}

/** Deletes an opening, or closes that of a stair or lift, and lands on its room: one undo step. */
export function deleteFloorOpening(openingId: string) {
  const nodes = useScene.getState().nodes as Nodes
  const opening = nodes[openingId]
  if (opening?.type !== 'floor-opening' || useScene.getState().readOnly) return false
  const zoneId = openingRoom(nodes, opening)
  cancelOpeningDraft()
  const plan = removeFloorOpening(nodes, openingId)
  useScene.getState().applyNodeChanges(structureChangeBatch(plan.changes))
  // The opening of a stair or a lift is turned on again where it was turned off: in its panel.
  const owner = openingOwner(opening, (id) => nodes[id])
  useViewer.getState().setSelection({ selectedIds: owner ? [owner.id] : [] })
  if (!owner && zoneId && opening.parentId)
    completeElementAction({ room: { levelId: opening.parentId, zoneId }, point: null })
  return true
}

/** Done in the opening's panel: back to its room. */
export function finishFloorOpening(openingId: string) {
  const nodes = useScene.getState().nodes as Nodes
  const opening = nodes[openingId]
  if (opening?.type !== 'floor-opening') return false
  const zoneId = openingRoom(nodes, opening)
  useViewer.getState().setSelection({ selectedIds: [] })
  if (zoneId && opening.parentId)
    completeElementAction({ room: { levelId: opening.parentId, zoneId }, point: null })
  return true
}
