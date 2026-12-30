import { expect, test } from 'bun:test'
import { BoxGeometry, Mesh } from 'three'
import { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { compileFragmentWgsl } from './__tests__/fragment-shader'
import { createSurroundingRoofMaterial, createSurroundingWallMaterial } from './massing-materials'
import { buildSurroundingMassing } from './surrounding-massing'

test('in Solid both batches are Lambert in the same tints, and standard otherwise', () => {
  const building = {
    id: 'b',
    footprint: [
      [0, 0],
      [12, 0],
      [12, 9],
      [0, 9],
    ] as [number, number][],
    baseElevationM: 0,
    heightM: 9,
    wallColorHex: '#aa3322',
  }
  const [solid, rendered] = [true, false].map((on) =>
    buildSurroundingMassing([building], { solid: on }),
  )
  for (const part of ['wallsMesh', 'roofsMesh'] as const) {
    const [flat, lit] = [solid![part]!, rendered![part]!]
    expect(flat.material).toBeInstanceOf(MeshLambertNodeMaterial)
    expect(lit.material).toBeInstanceOf(MeshStandardNodeMaterial)
    expect(flat.geometry.getAttribute('color').array).toEqual(
      lit.geometry.getAttribute('color').array,
    )
    expect(compileFragmentWgsl(flat).length).toBeGreaterThan(100)
  }
  solid!.dispose()
  rendered!.dispose()
})

test('standalone wall and roof TSL materials compile cleanly to WGSL', () => {
  const wallMat = createSurroundingWallMaterial()
  const roofMat = createSurroundingRoofMaterial()
  const box = new BoxGeometry(2, 6, 2)
  const count = box.getAttribute('position').count
  const colors = new Float32Array(count * 3).fill(0.8)
  const meta = new Float32Array(count * 2)
  for (let i = 0; i < count; i++) {
    meta[i * 2] = 3.2
    meta[i * 2 + 1] = 0.4
  }
  box.setAttribute('color', new (box.getAttribute('position').constructor as any)(colors, 3))
  box.setAttribute('aWindowMeta', new (box.getAttribute('position').constructor as any)(meta, 2))

  const wallMesh = new Mesh(box, wallMat)
  const roofMesh = new Mesh(box, roofMat)
  expect(compileFragmentWgsl(wallMesh).length).toBeGreaterThan(100)
  expect(compileFragmentWgsl(roofMesh).length).toBeGreaterThan(100)

  box.dispose()
  wallMat.dispose()
  roofMat.dispose()
})
