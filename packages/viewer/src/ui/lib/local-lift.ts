import { Matrix3, type Object3D, Vector3 } from 'three'

// Storey explosion uses world metres. A mesh can be below a transformed
// host which already has its own presentation lift.
export function localLift(object: Object3D, metres: number, lifts: ReadonlyMap<Object3D, number>) {
  let ancestor = object.parent
  while (ancestor) {
    const inherited = lifts.get(ancestor)
    if (inherited !== undefined) {
      metres -= inherited
      break
    }
    ancestor = ancestor.parent
  }
  const delta = new Vector3(0, metres, 0)
  if (object.parent) {
    object.parent.updateWorldMatrix(true, false)
    delta.applyMatrix3(new Matrix3().setFromMatrix4(object.parent.matrixWorld).invert())
  }
  return delta
}
