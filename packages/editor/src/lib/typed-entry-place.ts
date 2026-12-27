import { type Camera, type Object3D, Vector3 } from 'three'

/** Clear of the point and of the pointer's own arrow. */
const BELOW = 26
/** Clear of the tool's badge, which stands above the point. */
const ABOVE = 92
const SIDE = 12
/** The bars along the top and the bottom of a view. */
const BARS = 64

type Size = { width: number; height: number }

/**
 * Where the typed entry stands: the offset of its middle from the point being drawn, both in the
 * pixels of the view. Under the point, above it where there is no room, and never out of the view,
 * even when what is typed puts the point itself out of it.
 */
export function typedEntryOffset(
  [x, y]: readonly [number, number],
  pane: Size,
  box: Size,
): [number, number] {
  const within = (at: number, margin: number, size: number) =>
    size < margin * 2 ? size / 2 : Math.min(Math.max(at, margin), size - margin)
  const half = box.height / 2
  const under = y + BELOW + half
  const at = under + half <= pane.height - BARS ? under : y - ABOVE - half
  return [within(x, SIDE + box.width / 2, pane.width) - x, within(at, BARS + half, pane.height) - y]
}

const eye = new Vector3()

/**
 * An anchor behind the camera is not drawn: brought just before it, on the side it lies on, it reads
 * off the edge of the view the leg leaves by.
 */
export function keepBeforeCamera(anchor: Object3D, camera: Camera) {
  eye.setFromMatrixPosition(anchor.matrixWorld).applyMatrix4(camera.matrixWorldInverse)
  if (eye.z < -0.01) return
  eye.z = -0.01
  anchor.matrixWorld.setPosition(eye.applyMatrix4(camera.matrixWorld))
}
