import { expect, test } from 'bun:test'
import { cornerPair } from '../lib/corner-pair'
import { type AnyNode, DoorNode, WallNode, WindowNode } from '../schema'
import { deriveWallLinks } from '../systems/wall/wall-joins'
import { validateWallOpeningSpans } from './operation-graph'

const first = WallNode.parse({ id: 'wall_a', start: [0, 0], end: [4, 0], children: ['door_a'] })
const second = WallNode.parse({ id: 'wall_b', start: [4, 0], end: [4, 4] })

const links = deriveWallLinks([first, second])
first.links = links.get(first.id)!
second.links = links.get(second.id)!
for (const [x, valid] of [
  [0.5, true],
  [3.5, false],
] as const) {
  test(`a flipped door with a left sidelight at ${x} uses the mirrored opening span`, () => {
    const wall = { ...first, links: [] }
    const door = DoorNode.parse({
      id: 'door_a',
      parentId: first.id,
      wallId: first.id,
      rotation: [0, Math.PI, 0],
      position: [x, 0, 0],
      width: 1,
      sidelightLeft: 0.4,
    })
    const check = () =>
      validateWallOpeningSpans(
        (id) => (id === wall.id ? wall : door),
        [wall.id],
        () => [],
      )
    if (valid) expect(check).not.toThrow()
    else expect(check).toThrow('exceeds wall')
  })
}

test('a fixture on a wall that cuts no hole in it may stand out past its end', () => {
  const wall = { ...first, children: ['fixture'], links: [] }
  const fixture = { id: 'fixture', type: 'plugin:shower', wallId: wall.id, position: [0, 1, 0] }
  const check = (over: object) =>
    validateWallOpeningSpans(
      (id) => (id === wall.id ? wall : { ...fixture, width: 0.4, height: 1, ...over }),
      [wall.id],
      () => [],
    )
  expect(() => check({})).not.toThrow()
  const ring = [
    [-0.2, 0],
    [0.2, 0],
    [0.2, 1],
  ]
  expect(() => check({ aperture: { kind: 'polygon', ring } })).toThrow('exceeds wall')
})

test('coincident ends only keep a window wrap while the matching wall links are reciprocal', () => {
  const a = WindowNode.parse({
    id: 'window_a',
    parentId: first.id,
    position: [3.5, 1, 0],
    width: 1,
    corner: { end: 'end', partnerId: 'window_b' },
  })
  const b = WindowNode.parse({
    id: 'window_b',
    parentId: second.id,
    position: [0.5, 1, 0],
    width: 1,
    corner: { end: 'start', partnerId: a.id },
  })
  const nodes: Record<string, AnyNode> = {
    [first.id]: first,
    [second.id]: second,
    [a.id]: a,
    [b.id]: b,
  }
  expect(cornerPair(nodes, a)?.partner.id).toBe(b.id)
  const forward = { port: 'end', target: second.id, targetPort: 'start', mode: 'linked' }
  const reverse = { port: 'start', target: first.id, targetPort: 'end', mode: 'linked' }
  const pair = (links: unknown[], back: unknown[]) =>
    cornerPair(
      {
        ...nodes,
        [first.id]: { ...first, links },
        [second.id]: { ...second, links: back },
      } as Record<string, AnyNode>,
      a,
    )
  expect(pair([forward], [reverse])?.partner.id).toBe(b.id)
  expect(pair([], [])).toBeNull()
  expect(pair([forward], [])).toBeNull()
  expect(pair([{ ...forward, port: 'start' }], [reverse])).toBeNull()
})

test('opening bounds can cross without their circular or polygonal cuts meeting', () => {
  const check = (offset: number, polygon: boolean) => {
    const wall = { ...first, links: [], children: ['a', 'b'] }
    const circle = { kind: 'circle', center: [0, 0], radius: 0.5 }
    const square = {
      kind: 'polygon',
      ring: [
        [-0.5, -0.5],
        [0.5, -0.5],
        [0.5, 0.5],
        [-0.5, 0.5],
      ],
    }
    const nodes: Record<string, unknown> = {
      [first.id]: wall,
      a: { id: 'a', wallId: first.id, position: [1, 1], aperture: circle },
      b: {
        id: 'b',
        wallId: first.id,
        position: [1 + offset, 1 + offset],
        aperture: polygon ? square : circle,
      },
    }
    validateWallOpeningSpans(
      (id) => nodes[id],
      [first.id],
      () => [],
      undefined,
      undefined,
      true,
    )
  }
  for (const polygon of [true, false]) {
    expect(() => check(0.9, polygon)).not.toThrow()
    expect(() => check(0.6, polygon)).toThrow(/overlap/)
  }
})
