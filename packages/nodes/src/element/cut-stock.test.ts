import { expect, test } from 'bun:test'
import { buildElementRecipe } from './recipes'

const params = {
  length: 4,
  breadth: 2,
  thickness: 0.1,
  section: '[[[-0.5,-0.5,-0.5,0.5,0.5,0.5,0.5,-0.5]],[0,1,2,0,2,3],[0,2,1,0,3,2],"0101"]',
}
const build = (overrides = {}) =>
  buildElementRecipe('pascal:cut-stock', 1, { ...params, ...overrides }, 'high').parts[0]!
test('cut stock regenerates all dimensions about its center with cap and side normals', () => {
  const base = build()
  expect(base.indices?.length).toBe(36)
  expect(base.positions.length).toBe(72)
  const other = build({ length: 5, breadth: 1, thickness: 0.2 })
  expect([...other.positions.slice(0, 3)]).toEqual([-2.5, -0.5, Math.fround(-0.1)])
  expect(other.normals![0]).toBeLessThan(0)
  expect(other.normals![2]).toBeLessThan(0)
  expect(other.normals![14]).toBeGreaterThan(0)
  expect(other.normals).not.toEqual(base.normals)
})
test('bad stock, topology or dimensional input cannot make invalid buffers', () => {
  for (const section of [
    '[]',
    params.section.replace('1,2', '1,19'),
    params.section.replace('0101', '10'),
    params.section.replace('-0.5', 'null'),
  ])
    expect(() => build({ section })).toThrow()
  expect(() => build({ thickness: 0 })).toThrow()
})

test('beveled sides preserve metre-scale edge lengths and smooth normals across UV seams', () => {
  const part = build({ bevelX: 0.8, bevelY: -1.1 })
  const uv = part.uvs!,
    pos = part.positions
  const ids = part.indices!
  for (let i = 0; i < ids.length; i++) {
    const a = ids[i]!,
      b = ids[i % 3 === 2 ? i - 2 : i + 1]!
    expect(Math.hypot(uv[2 * a]! - uv[2 * b]!, uv[2 * a + 1]! - uv[2 * b + 1]!)).toBeCloseTo(
      Math.hypot(...[0, 1, 2].map((k) => pos[3 * a + k]! - pos[3 * b + k]!)),
      5,
    )
  }
  expect(part.normals!.slice(24, 27)).toEqual(part.normals!.slice(0, 3))
})
