/** The pointer a drag was started with, read from the event that started it. */
export type Press = {
  pointerId?: number
  pointerType?: string
  button?: number
  target?: unknown
  /** Where on the page it went down. */
  clientX?: number
  clientY?: number
  /** The ray it cast into the 3D view, as it was then. */
  ray?: { origin: Coordinates; direction: Coordinates }
}
type Coordinates = [number, number, number]
type Ray = Record<'origin' | 'direction', { x: number; y: number; z: number }>

export type PressEvent = Omit<Press, 'ray'> & { nativeEvent?: unknown; ray?: unknown }

/** The press behind an event of the view's own (React's, the 3D canvas's) or the browser's. */
export const pressOf = (event: PressEvent): Press => {
  const native = event.nativeEvent as Press | undefined
  const ray = event.ray as Ray | undefined
  return {
    pointerId: native?.pointerId ?? event.pointerId,
    pointerType: native?.pointerType ?? event.pointerType,
    button: native?.button ?? event.button ?? 0,
    target: native?.target ?? event.target,
    clientX: native?.clientX ?? event.clientX,
    clientY: native?.clientY ?? event.clientY,
    ...(ray && {
      ray: {
        origin: [ray.origin.x, ray.origin.y, ray.origin.z],
        direction: [ray.direction.x, ray.direction.y, ray.direction.z],
      },
    }),
  }
}
