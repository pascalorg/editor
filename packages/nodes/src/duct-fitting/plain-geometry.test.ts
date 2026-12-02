import { expect, test } from 'bun:test'

import { DuctFittingNode as ContractNode } from '@pascal-app/core'
import { disposeObject3DResources, plainGeometryToObject3D } from '@pascal-app/viewer'
import { FrontSide, Matrix4, type Mesh, Vector3 } from 'three'
import { buildPlainDuctFittingGeometry as contractBuilder } from '../geometry'
import { expectRecipeContract } from '../shared/__tests__/recipe-contract'

test('duct-fitting preserves vertex count, bounds, area and source identity', () => {
  expectRecipeContract(
    contractBuilder,
    ContractNode.parse({
      path: [
        [0, 2, 0],
        [3, 2, 0],
        [3, 3, 2],
      ],
    }),
    {
      vertices: 108,
      area: 0.9858235271531148,
      bounds: [
        -0.19779999554157257, -0.12160000205039978, -0.19779999554157257, 0.19779999554157257,
        0.12160000205039978, 0.19779999554157257,
      ],
    },
  )
})

function signedVolume(positions: Float32Array, indices?: Uint16Array | Uint32Array): number {
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    cross = new Vector3()
  let sum = 0
  const count = indices?.length ?? positions.length / 3
  for (let i = 0; i < count; i += 3) {
    a.fromArray(positions, (indices?.[i] ?? i) * 3)
    b.fromArray(positions, (indices?.[i + 1] ?? i + 1) * 3)
    c.fromArray(positions, (indices?.[i + 2] ?? i + 2) * 3)
    sum += a.dot(cross.crossVectors(b, c))
  }
  return sum / 6
}

test('rect and oval duct elbows and transitions emit front-side outward-wound geometry', () => {
  for (const shape of ['rect', 'oval'] as const) {
    const elbowNode = ContractNode.parse({ fittingType: 'elbow', shape, width: 12, height: 8 })
    const elbow = contractBuilder({
      node: elbowNode,
      deps: {},
      detail: 'high',
      depsVersion: 'test',
    })
    const elbowPart = elbow.parts.find((p) => p.name === `fitting-elbow-${shape}`)!
    expect(elbowPart.side).toBe('front')
    expect(signedVolume(elbowPart.positions, elbowPart.indices)).toBeGreaterThan(0)
    const obj = plainGeometryToObject3D(elbow, elbowNode.id)
    obj.traverse((child) => {
      const mesh = child as Mesh
      if (mesh.isMesh) expect((mesh.material as import('three').Material).side).toBe(FrontSide)
    })
    disposeObject3DResources(obj)
  }

  const transNode = ContractNode.parse({
    fittingType: 'transition',
    inletShape: 'rect',
    outletShape: 'round',
    width: 12,
    height: 8,
    diameter2: 8,
  })
  const trans = contractBuilder({
    node: transNode,
    deps: {},
    detail: 'high',
    depsVersion: 'test',
  })
  const loft = trans.parts.find((p) => p.name === 'fitting-transition-loft')!
  expect(loft.side).toBe('front')
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3(),
    n = new Vector3(),
    center = new Vector3()
  const mat = new Matrix4().fromArray(loft.localMatrix ?? new Matrix4().elements)
  for (let i = 0; i < loft.positions.length / 3; i += 3) {
    a.fromArray(loft.positions, i * 3).applyMatrix4(mat)
    b.fromArray(loft.positions, (i + 1) * 3).applyMatrix4(mat)
    c.fromArray(loft.positions, (i + 2) * 3).applyMatrix4(mat)
    n.subVectors(b, a).cross(c.clone().sub(a))
    center.copy(a).add(b).add(c).divideScalar(3)
    const radial = new Vector3(0, center.y, center.z)
    expect(n.dot(radial)).toBeGreaterThan(0)
  }
})
