import type { AnyNode, NodeEvent } from '@pascal-app/core'
import { Matrix3, type Matrix4, Vector3 } from 'three'

export function surfaceWorldNormalY(
  normal: NodeEvent<AnyNode>['normal'],
  matrixWorld: Matrix4,
): number {
  return normal
    ? new Vector3(...normal)
        .applyNormalMatrix(new Matrix3().getNormalMatrix(matrixWorld))
        .normalize().y
    : Number.NaN
}
