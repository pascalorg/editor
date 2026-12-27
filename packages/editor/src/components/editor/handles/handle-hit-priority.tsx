'use client'

import { useThree } from '@react-three/fiber'
import { useEffect } from 'react'
import {
  type Camera,
  type Intersection,
  type Mesh,
  type Object3D,
  type Vector2,
  Vector3,
} from 'three'
import {
  EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY,
  EDITOR_POINT_HIT_AREA_USER_DATA_KEY,
} from '../../../lib/direct-manipulation'

const isHandleHit = (hit: { object: Object3D }) =>
  hit.object.userData?.[EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY] === true
const isPointHit = (hit: { object: Object3D }) =>
  hit.object.userData?.[EDITOR_POINT_HIT_AREA_USER_DATA_KEY] === true

const _centre = new Vector3()
/** How far the pointer is from the middle of a hit area on the screen, in pixels. */
function awayFromCentre(
  { object }: { object: Object3D },
  { camera, pointer, size }: PointerView,
): number {
  const { geometry } = object as Mesh
  if (!geometry) _centre.set(0, 0, 0)
  else {
    if (!geometry.boundingSphere) geometry.computeBoundingSphere()
    _centre.copy(geometry.boundingSphere!.center)
  }
  _centre.applyMatrix4(object.matrixWorld).project(camera)
  return Math.hypot(
    ((_centre.x - pointer.x) * size.width) / 2,
    ((_centre.y - pointer.y) * size.height) / 2,
  )
}
type PointerView = { camera: Camera; pointer: Vector2; size: { width: number; height: number } }

/**
 * Editor handles first, everything else after in distance order. Handles
 * draw on top of walls and a handle anywhere along the ray already owns the
 * press; ordering them first gives them the hover too. Distance order alone
 * lets a wall in front win the hover for good: once its enter stops
 * propagation, R3F keeps stopping every later move at it, so a handle behind
 * it never hears its enter however the pointer reaches it.
 *
 * Of handles that overlap on the screen, the one whose middle is nearest to
 * the pointer goes first: which of them lies in front says nothing to a person.
 * A point goes before any arrow: no spacing can part the two where one stands
 * over the other, as a height arrow over a corner seen from above.
 */
export function prioritizeEditorHandleHits<T extends { object: Object3D }>(
  hits: T[],
  view?: PointerView,
): T[] {
  if (!hits.some(isHandleHit)) return hits
  const handles = hits.filter(isHandleHit)
  if (view && handles.length > 1) {
    const away = new Map(handles.map((hit) => [hit, awayFromCentre(hit, view)]))
    handles.sort((a, b) => away.get(a)! - away.get(b)!)
  }
  return [
    ...handles.filter(isPointHit),
    ...handles.filter((hit) => !isPointHit(hit)),
    ...hits.filter((hit) => !isHandleHit(hit)),
  ]
}

/** Installs `prioritizeEditorHandleHits` as the canvas's pointer-event filter while mounted. */
export function EditorHandleHitPriority() {
  const get = useThree((state) => state.get)
  const setEvents = useThree((state) => state.setEvents)
  useEffect(() => {
    const previous = get().events.filter
    setEvents({
      filter: (hits: Intersection[], state) =>
        prioritizeEditorHandleHits(previous ? previous(hits, state) : hits, state),
    })
    return () => setEvents({ filter: previous })
  }, [get, setEvents])
  return null
}
