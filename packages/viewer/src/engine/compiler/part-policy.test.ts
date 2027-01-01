import { expect, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshStandardMaterial, Texture } from 'three'
import { classifyStaticPart } from './part-policy'
import { admitStaticMesh } from './template-batch'

test('linked groups split only after validating the whole drawn partition', () => {
  const part = {
    elements: 18,
    materials: [{ key: 'frame' }, { key: 'pane', transparent: true }],
    groups: [
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
      { start: 12, count: 6, materialIndex: 0 },
    ],
    drawRange: { start: 3, count: 12 },
  }
  expect(classifyStaticPart(part)).toEqual({ owner: 'live', reason: 'sorted' })
  const result = classifyStaticPart({ ...part, splitSorted: true })
  expect(result).toMatchObject({
    owner: 'static',
    ranges: [
      { start: 3, count: 3, materialIndex: 0 },
      { start: 12, count: 3, materialIndex: 0 },
    ],
    residual: [{ start: 6, count: 6, materialIndex: 1 }],
  })
  part.groups[1]!.start = 3
  expect(classifyStaticPart({ ...part, splitSorted: true })).toEqual({
    owner: 'live',
    reason: 'range',
  })
})

test('cutouts and glass remain native while callbacks veto the entire linked mesh', () => {
  const frame = new MeshStandardMaterial()
  const glass = new MeshStandardMaterial()
  glass.userData.isOpeningGlass = true
  const cutout = new MeshStandardMaterial({ alphaTest: 0.1 })
  const palette = [frame, glass, cutout]
  const geometry = new BoxGeometry()
  for (const [i, group] of geometry.groups.entries()) group.materialIndex = i % palette.length
  const mesh = new Mesh(geometry, palette)
  const result = admitStaticMesh(mesh, palette, true, true)
  expect(result.owner).toBe('static')
  if (result.owner === 'static') {
    expect(result.ranges.map((r) => r.start)).toEqual([0, 18])
    expect(result.residual?.map((r) => r.start)).toEqual([6, 12, 24, 30])
  }
  cutout.alphaTest = 0
  cutout.displacementMap = new Texture()
  expect(admitStaticMesh(mesh, palette, true, true)).toEqual(result)
  cutout.displacementMap.dispose()
  mesh.onBeforeRender = () => {}
  expect(admitStaticMesh(mesh, palette, true, true)).toEqual({ owner: 'live', reason: 'callbacks' })
})
