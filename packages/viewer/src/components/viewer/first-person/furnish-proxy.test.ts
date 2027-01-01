import { describe, expect, test } from 'bun:test'
import * as THREE from 'three'
import { furnishColliderGeometry } from './furnish-proxy'

function compareWithThree(makeGeometry: () => THREE.BufferGeometry) {
  const fastGeo = makeGeometry()
  const refGeo = makeGeometry()
  const fastMesh = new THREE.Mesh(fastGeo, new THREE.MeshBasicMaterial())
  const refMesh = new THREE.Mesh(refGeo, new THREE.MeshBasicMaterial())
  fastMesh.updateMatrixWorld(true)
  refMesh.updateMatrixWorld(true)

  refGeo.computeBoundingBox()
  const refOut = furnishColliderGeometry(refMesh)
  const fastOut = furnishColliderGeometry(fastMesh)

  try {
    expect(Boolean(fastOut)).toBe(Boolean(refOut))
    expect(Boolean(fastGeo.boundingBox)).toBe(Boolean(refGeo.boundingBox))
    if (fastGeo.boundingBox && refGeo.boundingBox) {
      for (const axis of ['x', 'y', 'z'] as const) {
        expect(Object.is(fastGeo.boundingBox.min[axis], refGeo.boundingBox.min[axis])).toBe(true)
        expect(Object.is(fastGeo.boundingBox.max[axis], refGeo.boundingBox.max[axis])).toBe(true)
      }
    }
  } finally {
    fastOut?.dispose()
    refOut?.dispose()
    fastGeo.dispose()
    refGeo.dispose()
  }
}

describe('furnishColliderGeometry bounding-box parity with Three.js', () => {
  test('matches Three.js on NaN vertices', () => {
    compareWithThree(() => {
      const geo = new THREE.BufferGeometry()
      geo.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, 0, 0, Number.NaN, 1, 0, 1, 0, 1]), 3),
      )
      return geo
    })
  })

  test('matches Three.js on incomplete trailing vertex triples', () => {
    compareWithThree(() => {
      const geo = new THREE.BufferGeometry()
      const attr = new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 1, 1, 2]), 3)
      // Simulate mismatched count pointing past backing array end.
      Object.defineProperty(attr, 'count', { value: 3 })
      geo.setAttribute('position', attr)
      return geo
    })
  })

  test('matches Three.js on Float16BufferAttribute without decoding raw bits as floats', () => {
    compareWithThree(() => {
      const geo = new THREE.BufferGeometry()
      const half = new THREE.Float16BufferAttribute(new Uint16Array(9), 3)
      half.setXYZ(0, 0, 0, 0)
      half.setXYZ(1, 0.03125, 0, 0)
      half.setXYZ(2, 0, 0.03125, 0)
      geo.setAttribute('position', half)
      return geo
    })
  })

  test('matches Three.js on signed-zero extrema in both vertex orders', () => {
    for (const values of [
      [-0, 0, -0, 0, -0, 0, -0, -0, 0],
      [0, -0, 0, -0, 0, -0, 0, 0, -0],
    ]) {
      compareWithThree(() => {
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(values), 3))
        return geo
      })
    }
  })

  test('matches Three.js when a BufferAttribute overrides component getters', () => {
    compareWithThree(() => {
      const geo = new THREE.BufferGeometry()
      const attr = new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0.01, 0]), 3)
      attr.getX = (index) => attr.array[index * 3]! * 100
      attr.getY = (index) => attr.array[index * 3 + 1]! * 100
      geo.setAttribute('position', attr)
      return geo
    })
  })
})
