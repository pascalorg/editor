type V3 = [number, number, number]
export type SceneViewBox = { min: V3; max: V3 }

/** The box around boxes. */
export function boxAroundBoxes(boxes: SceneViewBox[]): SceneViewBox {
  return {
    min: [0, 1, 2].map((axis) => Math.min(...boxes.map((box) => box.min[axis]!))) as V3,
    max: [0, 1, 2].map((axis) => Math.max(...boxes.map((box) => box.max[axis]!))) as V3,
  }
}
