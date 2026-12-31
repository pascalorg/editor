/** The pointer a drag was started with, read from the event that started it. */
export type Press = {
  pointerId?: number
  pointerType?: string
  button?: number
  target?: unknown
  /** A grip can unmount before the mover receives its press. */
  pane?: '2d' | '3d'
  /** Where on the page it went down. */
  clientX?: number
  clientY?: number
  /** Whether Ctrl or Cmd was down with it: that is part of the press, not of what comes after. */
  command?: boolean
  /** The ray it cast into the 3D view, as it was then. */
  ray?: { origin: Coordinates; direction: Coordinates }
}
type Coordinates = [number, number, number]
type Ray = Record<'origin' | 'direction', { x: number; y: number; z: number }>

type Keys = Pick<PointerEvent, 'ctrlKey' | 'metaKey'>

export type PressEvent = Omit<Press, 'ray' | 'command'> &
  Partial<Keys> & { nativeEvent?: unknown; ray?: unknown }

/** The press behind an event of the view's own (React's, the 3D canvas's) or the browser's. */
export const pressOf = (event: PressEvent): Press => {
  // Handed on as a press, it says already what was down with it and where it was cast.
  if ('command' in event) return event as Press
  const native = event.nativeEvent as (Press & Partial<Keys>) | undefined
  const { ctrlKey, metaKey } = native ?? event
  const ray = event.ray as Ray | undefined
  return {
    pointerId: native?.pointerId ?? event.pointerId,
    pointerType: native?.pointerType ?? event.pointerType,
    button: native?.button ?? event.button ?? 0,
    target: native?.target ?? event.target,
    pane: event.pane ?? native?.pane ?? (ray ? '3d' : undefined),
    clientX: native?.clientX ?? event.clientX,
    clientY: native?.clientY ?? event.clientY,
    command: !!(ctrlKey || metaKey),
    ...(ray && {
      ray: {
        origin: [ray.origin.x, ray.origin.y, ray.origin.z],
        direction: [ray.direction.x, ray.direction.y, ray.direction.z],
      },
    }),
  }
}
