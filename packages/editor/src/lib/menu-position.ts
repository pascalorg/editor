import { type Camera, type Object3D, Vector3 } from 'three'

/** Gap in px between the view's top edge and the menu. */
const EDGE = 8
const point = new Vector3()

const toScreen = (camera: Camera, size: { width: number; height: number }) => {
  point.project(camera)
  return [((point.x + 1) * size.width) / 2, ((1 - point.y) * size.height) / 2] as const
}

/**
 * Where a menu floating over an object goes on screen: over its anchor, but never above the view
 * while the object itself is in it. `height` is the menu's, which is centred on the point.
 */
export function floatingMenuPosition(
  anchor: Object3D,
  object: Object3D | undefined,
  camera: Camera,
  size: { width: number; height: number },
  height: number,
): [number, number] {
  point.setFromMatrixPosition(anchor.matrixWorld)
  const [x, y] = toScreen(camera, size)
  const top = height / 2 + EDGE
  if (y >= top || !object) return [x, y]
  point.setFromMatrixPosition(object.matrixWorld)
  const [, base] = toScreen(camera, size)
  return [x, base > 0 && base < size.height ? top : y]
}
