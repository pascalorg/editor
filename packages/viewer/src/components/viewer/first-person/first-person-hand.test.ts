import { describe, expect, test } from 'bun:test'
import { BufferGeometry, Vector3 } from 'three'
import { HAND_JOINTS, handForms } from './first-person-hand'
import { type Field, sculpt } from './sculpt'

/** How many triangles go along each edge, by direction: 1 and 1 on a closed, consistent surface. */
function edgesOf(index: ArrayLike<number>) {
  const edges = new Map<string, number>()
  for (let i = 0; i < index.length; i += 3)
    for (const [a, b] of [
      [0, 1],
      [1, 2],
      [2, 0],
    ] as const) {
      const key = `${index[i + a]}>${index[i + b]}`
      edges.set(key, (edges.get(key) ?? 0) + 1)
    }
  return edges
}

function volumeOf(position: ArrayLike<number>, index: ArrayLike<number>) {
  const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]
  let volume = 0
  for (let i = 0; i < index.length; i += 3) {
    for (const [j, at] of [a, b, c].entries()) at.fromArray(position, index[i + j]! * 3)
    volume += a.dot(b.cross(c)) / 6
  }
  return volume
}

describe('sculpt', () => {
  test('a ball comes out closed, facing out, and on its own surface', () => {
    const ball: Field = (x, y, z) => Math.hypot(x, y, z) - 20
    const { position, index } = sculpt(ball, [-26, -26, -26], [26, 26, 26], 2)
    for (let i = 0; i < position.length; i += 3)
      expect(Math.abs(ball(position[i]!, position[i + 1]!, position[i + 2]!))).toBeLessThan(0.05)
    const edges = edgesOf(index)
    for (const [edge, count] of edges) {
      expect(count).toBe(1)
      expect(edges.has(edge.split('>').reverse().join('>'))).toBe(true)
    }
    expect(volumeOf(position, index) / ((4 / 3) * Math.PI * 20 ** 3)).toBeCloseTo(1, 1)
  })
})

describe('handForms', () => {
  const { skin, nails } = handForms()
  const { position, normal } = skin.geometry.attributes

  test('is one closed skin of the size of a hand, with a nail for every digit', () => {
    const { array: index } = skin.geometry.index!
    const edges = edgesOf(index)
    let open = 0
    for (const edge of edges.keys()) if (!edges.has(edge.split('>').reverse().join('>'))) open++
    expect(open).toBe(0)
    expect(volumeOf(position!.array, index)).toBeGreaterThan(3e-4)
    skin.geometry.computeBoundingBox()
    const { min } = skin.geometry.boundingBox!
    // Metres from the wrist to the tip of the middle finger.
    expect(-min.y).toBeGreaterThan(0.18)
    expect(-min.y).toBeLessThan(0.2)
    expect(nails).toHaveLength(HAND_JOINTS.length)
    for (const { geometry } of nails) expect(geometry).toBeInstanceOf(BufferGeometry)
    expect(handForms().skin).toBe(skin)
  })

  test('has a unit normal and a sound weight at every vertex', () => {
    const last = HAND_JOINTS.flat().length
    let bad = 0
    skin.weights.forEach(([bone, next, share], i) => {
      const length = Math.hypot(normal!.getX(i), normal!.getY(i), normal!.getZ(i))
      const bones = bone >= -2 && next >= bone && next < last
      if (!bones || !(share >= 0 && share <= 1) || Math.abs(length - 1) > 1e-3) bad++
    })
    expect(skin.weights).toHaveLength(position!.count)
    expect(bad).toBe(0)
  })
})
