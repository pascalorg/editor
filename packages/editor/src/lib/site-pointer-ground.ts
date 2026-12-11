import type { SiteNode } from '@pascal-app/core'
import { type Camera, Raycaster, Vector2 } from 'three'
import { clearGroundGridCursor, publishGroundGridCursor } from './site-ground-grid'
import { terrainPointerPoint } from './site-ground-ray'

type Point = [number, number]
type PointerPosition = { clientX?: number; clientY?: number } | null | undefined
type CanvasBounds = {
  getBoundingClientRect: () => Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>
}
export type SiteGround = { heightAt: (x: number, z: number) => number }

/**
 * The point of the Site ground under the pointer, in Site metres: where the pointer's own ray
 * meets the terrain (or the flat ground), then the top of a slab lying on it.
 *
 * A garden tool must not take this from the editor's grid events. Those are measured on the
 * active floor's plane, which is the ground only when that floor sits on the Site datum: with an
 * upper level active, or a house seated above its garden, the plane hangs metres over the ground
 * and its point lies far behind the one the pointer shows. Null when the ray meets no ground.
 */
export function sitePointerGround(
  pointer: PointerPosition,
  camera: Camera,
  canvas: CanvasBounds,
  site: SiteNode | null,
  ground: SiteGround,
): Point | null {
  const clientX = pointer?.clientX
  const clientY = pointer?.clientY
  if (typeof clientX !== 'number' || typeof clientY !== 'number') return null
  const onTerrain = terrainPointerPoint({ clientX, clientY }, camera, canvas, site)
  if (!onTerrain) return null
  const rect = canvas.getBoundingClientRect()
  const raycaster = new Raycaster()
  raycaster.setFromCamera(
    new Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((clientY - rect.top) / rect.height) * 2,
    ),
    camera,
  )
  const { origin, direction } = raycaster.ray
  if (Math.abs(direction.y) < 1e-9) return onTerrain
  // A slab on the Site stands above the terrain point: follow the same ray back to its top.
  let point = onTerrain
  for (let step = 0; step < 6; step++) {
    const distance = (ground.heightAt(point[0], point[1]) - origin.y) / direction.y
    if (!(distance > 0)) return onTerrain
    const next: Point = [origin.x + direction.x * distance, origin.z + direction.z * distance]
    const moved = Math.hypot(next[0] - point[0], next[1] - point[1])
    point = next
    if (moved < 1e-4) return point
  }
  // No fixed point (the ray passes a slab's edge): the terrain point stands.
  return onTerrain
}

/**
 * Lay the editor's grid on the Site ground at the point a garden tool would land (snapping
 * included), on the Site's axes. Visual only: it never moves the editor's pointer plane. The tool
 * clears it (`clearGroundGridCursor`) when it unmounts.
 */
export function publishSiteGroundGrid(point: Point, ground: SiteGround): void {
  publishGroundGridCursor(point[0], ground.heightAt(point[0], point[1]), point[1])
}

export type SiteGroundPointerEvent = {
  target: EventTarget | null
  clientX: number
  clientY: number
  button?: number
  /** The click count: 2 on the second click of a double-click. */
  detail?: number
  altKey?: boolean
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  /** The pressed buttons (bit 1 right, bit 2 middle): those presses steer the camera. */
  buttons?: number
  isPrimary?: boolean
  preventDefault?: () => void
  stopImmediatePropagation?: () => void
}
type Listener = (event: SiteGroundPointerEvent) => void
export type SiteGroundCanvas = CanvasBounds & {
  addEventListener(type: string, listener: Listener, capture: boolean): void
  removeEventListener(type: string, listener: Listener, capture: boolean): void
}

/** A press that travels further than this is a camera drag, not a click. */
const CLICK_SLOP_PX = 5

/**
 * Garden tool input read straight off the canvas, as Lawn does: each move and click takes the
 * ground under that event's own ray, so nothing depends on the editor's grid plane being hit.
 * A click whose press it took is consumed, placed or not, so the editor's grid and node clicks
 * never act on it.
 * Returns the uninstaller.
 */
export function installSiteGroundInput({
  canvas,
  camera,
  frame,
  owns,
  onMove,
  onClick,
  onDoubleClick,
  onLeave,
}: {
  canvas: SiteGroundCanvas
  camera: Camera | (() => Camera)
  /** The Site and its ground, read at each event (the scene may have changed). */
  frame: () => { site: SiteNode | null; ground: SiteGround }
  owns: (event: SiteGroundPointerEvent) => boolean
  /** Reuse this event’s ground read when projecting or snapping its preview. */
  onMove: (point: Point, event: SiteGroundPointerEvent, ground: SiteGround) => void
  onClick: (point: Point, event: SiteGroundPointerEvent, ground: SiteGround) => void
  /** A tool that finishes on double-click: the double-click's second click is not a placement. */
  onDoubleClick?: (event: SiteGroundPointerEvent) => void
  /**
   * The pointer moved off the ground or stopped being the tool's (a camera drag): the tool drops
   * its target (the ground grid is cleared).
   */
  onLeave?: () => void
}): () => void {
  let press: { x: number; y: number } | null = null
  const groundAt = (event: SiteGroundPointerEvent) => {
    const { site, ground } = frame()
    const point = sitePointerGround(
      event,
      typeof camera === 'function' ? camera() : camera,
      canvas,
      site,
      ground,
    )
    return { point, ground }
  }
  const consume = (event: SiteGroundPointerEvent) => {
    event.preventDefault?.()
    event.stopImmediatePropagation?.()
  }
  const leave = () => {
    clearGroundGridCursor()
    onLeave?.()
  }
  const move: Listener = (event) => {
    // The pointer is not the tool's (the camera is dragging) or meets no ground: nothing stands
    // at the last point any more.
    if (!owns(event)) return leave()
    const { point, ground } = groundAt(event)
    if (point) onMove(point, event, ground)
    else leave()
  }
  const down: Listener = (event) => {
    press =
      owns(event) && (event.button ?? 0) === 0 && event.isPrimary !== false
        ? { x: event.clientX, y: event.clientY }
        : null
  }
  const click: Listener = (event) => {
    const start = press
    press = null
    if (!start || (event.button ?? 0) !== 0) return
    // The tool took this press, so its click is the tool's whether or not it places: an orbit
    // released over the model, a click while the camera drags, or one on the sky never reaches
    // the editor's grid or node clicks.
    consume(event)
    if (!owns(event)) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > CLICK_SLOP_PX) return
    // A tool that finishes on double-click: the double-click's second click is not a placement.
    if (onDoubleClick && (event.detail ?? 1) > 1) return
    const { point, ground } = groundAt(event)
    if (point) onClick(point, event, ground)
  }
  const doubleClick: Listener = (event) => {
    if (!onDoubleClick || (event.button ?? 0) !== 0 || !owns(event)) return
    consume(event)
    onDoubleClick(event)
  }
  const cancel: Listener = () => {
    press = null
  }
  const listeners: [string, Listener][] = [
    ['pointermove', move],
    ['pointerdown', down],
    ['click', click],
    ['dblclick', doubleClick],
    ['pointercancel', cancel],
    // Off the canvas (into a panel, out of the window): nothing stands under the pointer.
    ['pointerleave', leave],
  ]
  for (const [type, listener] of listeners) canvas.addEventListener(type, listener, true)
  return () => {
    for (const [type, listener] of listeners) canvas.removeEventListener(type, listener, true)
  }
}
