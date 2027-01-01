import { describe, expect, test } from 'bun:test'
import { BoxGeometry, type Color, Group, Matrix4, Mesh, MeshStandardMaterial, Vector3 } from 'three'
import { shapeOf } from './interior-parallax-shapes'

type Block = { size: [number, number, number]; at: [number, number, number]; color: string }
/** An item of blocks, each `at` the middle of its foot. */
function piece(blocks: Block[], opacity = 1) {
  const group = new Group()
  for (const { size, at, color } of blocks) {
    const mesh = new Mesh(new BoxGeometry(...size), new MeshStandardMaterial({ color, opacity }))
    mesh.position.set(at[0], at[1] + size[1] / 2, at[2])
    group.add(mesh)
  }
  return group
}
const shape = (blocks: Block[], size: [number, number, number], place = new Matrix4()) => {
  const group = piece(blocks)
  group.applyMatrix4(place)
  group.updateMatrixWorld(true)
  return shapeOf(group, group.matrixWorld, size)!
}
const most = (color: Color) =>
  [...(['r', 'g', 'b'] as const)].sort((a, b) => color[b] - color[a])[0]

const bed: Block[] = [
  { size: [1.6, 0.5, 2], at: [0, 0, 0.1], color: '#2020f0' },
  { size: [1.6, 1.2, 0.2], at: [0, 0, -1], color: '#f02020' },
]

describe('the shape of a piece', () => {
  test('is a mattress and a headboard for a bed, each in its own finish', () => {
    const parts = shape(bed, [1.6, 1.2, 2.2])
    expect(parts).toHaveLength(2)
    const [mattress, board] = parts
    expect(mattress!.high.y).toBeCloseTo(0.5, 1)
    expect(most(mattress!.color)).toBe('b')
    expect(board!.high.y).toBe(1)
    expect(board!.high.z).toBeLessThan(0.3)
    expect(most(board!.color)).toBe('r')
  })

  test('is the same wherever it stands, turned or scaled', () => {
    const still = shape(bed, [1.6, 1.2, 2.2])
    const place = new Matrix4()
      .makeRotationY(1)
      .scale(new Vector3(2, 2, 2))
      .setPosition(9, 36, 4)
    const moved = shape(bed, [3.2, 2.4, 4.4], place)
    expect(moved.map(({ low, high }) => [low, high])).toEqual(
      still.map(({ low, high }) => [low, high]),
    )
  })

  test('is a top with air under it for a table', () => {
    const legs = [-0.9, 0.9].flatMap((x) =>
      [-0.4, 0.4].map((z): Block => ({ size: [0.05, 0.7, 0.05], at: [x, 0, z], color: '#808080' })),
    )
    const parts = shape(
      [{ size: [2, 0.05, 1], at: [0, 0.7, 0], color: '#805030' }, ...legs],
      [2, 0.75, 1],
    )
    expect(parts).toHaveLength(1)
    expect(parts[0]!.low.y).toBeGreaterThan(0.8)
  })

  test('is a platform and not its ropes for a ring', () => {
    const ropes = [-2.4, 2.4].flatMap((v): Block[] => [
      { size: [5, 0.05, 0.05], at: [0, 1.5, v], color: '#ffffff' },
      { size: [0.05, 0.05, 5], at: [v, 1.5, 0], color: '#ffffff' },
    ])
    const parts = shape(
      [{ size: [5, 0.6, 5], at: [0, 0, 0], color: '#404040' }, ...ropes],
      [5, 1.55, 5],
    )
    expect(parts[0]!.high.y).toBeLessThan(0.55)
    for (const { low, high } of parts.slice(1))
      expect((high.x - low.x) * (high.z - low.z)).toBeLessThan(0.3)
  })

  test('is nothing for glass, and not known before a mesh has loaded', () => {
    const glass = piece(bed, 0.2)
    glass.updateMatrixWorld(true)
    expect(shapeOf(glass, glass.matrixWorld, [1.6, 1.2, 2.2])).toEqual([])
    expect(shapeOf(new Group(), new Matrix4(), [1, 1, 1])).toBeNull()
  })
})
