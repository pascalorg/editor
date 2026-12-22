import { describe, expect, test } from 'bun:test'
import { type FloorplanGeometry, floorplanGeometryMetadata } from '@pascal-app/core'
import { type FloorplanDxfEntry, renderFloorplanGeometryToDxf } from './floorplan-dxf'

type Entity = { type: string; groups: [number, string][] }

function readGroups(dxf: string): [number, string][] {
  const lines = dxf.split('\r\n')
  return Array.from({ length: Math.floor(lines.length / 2) }, (_, index) => [
    Number(lines[index * 2]),
    lines[index * 2 + 1]!,
  ])
}

function readEntities(dxf: string): Entity[] {
  const groups = readGroups(dxf)
  const start = groups.findIndex(([code, value]) => code === 2 && value === 'ENTITIES')
  const end = groups.findIndex(
    ([code, value], index) => index > start && value === 'ENDSEC' && code === 0,
  )
  const entities: Entity[] = []
  for (const group of groups.slice(start + 1, end)) {
    if (group[0] === 0) entities.push({ type: group[1], groups: [] })
    else entities.at(-1)!.groups.push(group)
  }
  return entities
}

const numbers = (entity: Entity, code: number) =>
  entity.groups.filter(([candidate]) => candidate === code).map(([, value]) => Number(value))
const text = (entity: Entity, code: number) =>
  entity.groups.find(([candidate]) => candidate === code)?.[1]
const points = (entity: Entity) => {
  const ys = numbers(entity, 20)
  return numbers(entity, 10).map((x, index) => [x, ys[index]!])
}

const entry = (
  model: FloorplanGeometry,
  overrides: Partial<FloorplanDxfEntry> = {},
): FloorplanDxfEntry => ({ id: 'node', layer: 'wall', model, ...overrides })

const render = (model: FloorplanGeometry) =>
  readEntities(renderFloorplanGeometryToDxf([entry(model)]).dxf)

describe('renderFloorplanGeometryToDxf', () => {
  test('mirrors plan Y so an L-shaped outline is not flipped in CAD', () => {
    const [outline, ...rest] = render({
      kind: 'polygon',
      points: [
        [0, 0],
        [4, 0],
        [4, 1],
        [1, 1],
        [1, 3],
        [0, 3],
      ],
      stroke: '#000',
    })
    expect(rest).toEqual([])
    expect(outline!.type).toBe('LWPOLYLINE')
    expect(numbers(outline!, 70)).toEqual([1])
    expect(points(outline!)).toEqual([
      [0, 0],
      [4, 0],
      [4, -1],
      [1, -1],
      [1, -3],
      [0, -3],
    ])
  })

  test('composes nested group transforms', () => {
    const [line] = render({
      kind: 'group',
      transform: { translate: [10, 0], rotate: Math.PI / 2 },
      children: [
        {
          kind: 'group',
          transform: { translate: [1, 0] },
          children: [{ kind: 'line', x1: 0, y1: 0, x2: 2, y2: 0, stroke: '#000' }],
        },
      ],
    })
    expect(line!.type).toBe('LINE')
    expect(points(line!)).toEqual([[10, -1]])
    expect([numbers(line!, 11)[0], numbers(line!, 21)[0]]).toEqual([10, -3])
  })

  test('keeps a door swing as a true arc turning the right way', () => {
    // Quarter circle round the origin, from +X to plan +Y (down on screen).
    const [arc] = render({ kind: 'path', d: 'M 1 0 A 1 1 0 0 1 0 1', stroke: '#000' })
    expect(points(arc!)).toEqual([
      [1, 0],
      [0, -1],
    ])
    // Clockwise once Y points up, so the bulge is negative.
    expect(numbers(arc!, 42)[0]).toBeCloseTo(-Math.tan(Math.PI / 8), 6)
    expect(numbers(arc!, 70)).toEqual([0])
  })

  test('reads compact, relative and multi-ring paths', () => {
    const outlines = render({
      kind: 'path',
      d: 'M0,0h4v3h-4zm1,1l1,0 0,1-1,0z',
      stroke: '#000',
    })
    expect(outlines.map(points)).toEqual([
      [
        [0, 0],
        [4, 0],
        [4, -3],
        [0, -3],
      ],
      [
        [1, -1],
        [2, -1],
        [2, -2],
        [1, -2],
      ],
    ])
  })

  test('flattens curves that DXF polylines cannot hold within a tenth of a millimetre', () => {
    const [curve] = render({ kind: 'path', d: 'M 0 0 Q 1 1 2 0', stroke: '#000' })
    const vertices = points(curve!)
    expect(vertices[0]).toEqual([0, 0])
    expect(vertices.at(-1)).toEqual([2, 0])
    for (const [index, [x, y]] of vertices.slice(1).entries()) {
      const [previousX, previousY] = vertices[index]!
      const midX = (x! + previousX!) / 2
      expect(Math.abs((y! + previousY!) / 2 + midX - (midX * midX) / 2)).toBeLessThan(1e-4)
    }
  })

  test('flattens an elliptical arc on the ellipse', () => {
    const [curve] = render({ kind: 'path', d: 'M 2 0 A 2 1 0 0 1 -2 0', stroke: '#000' })
    for (const [x, y] of points(curve!)) expect((x! / 2) ** 2 + y! ** 2).toBeCloseTo(1, 5)
    expect(Math.min(...points(curve!).map(([, y]) => y!))).toBeLessThan(-0.99)
  })

  test('skips invisible hit areas and faint tints, keeps solid fills', () => {
    const square = {
      kind: 'rect',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    } as const
    expect(render({ ...square, fill: 'none', stroke: 'none' })).toEqual([])
    expect(render({ ...square, fill: 'transparent' })).toEqual([])
    expect(render({ ...square, fill: '#111', fillOpacity: 0, stroke: 'none' })).toEqual([])
    expect(render({ ...square, fill: 'rgba(100, 116, 139, 0.82)', fillOpacity: 0.05 })).toEqual([])
    expect(render({ ...square, stroke: '#000', opacity: 0 })).toEqual([])
    expect(render({ ...square, fill: '#262626', opacity: 0.6 })).toHaveLength(1)
  })

  test('marks dashed strokes and circles', () => {
    const [dashed, circle] = render({
      kind: 'group',
      children: [
        { kind: 'line', x1: 0, y1: 0, x2: 1, y2: 0, stroke: '#000', strokeDasharray: '5 4' },
        { kind: 'circle', cx: 1, cy: 2, r: 0.5, stroke: '#000' },
      ],
    })
    expect(text(dashed!, 6)).toBe('DASHED')
    expect(circle!.type).toBe('CIRCLE')
    expect(points(circle!)).toEqual([[1, -2]])
    expect(numbers(circle!, 40)).toEqual([0.5])
    expect(text(circle!, 6)).toBeUndefined()
  })

  test('puts each kind on its own layer, with names CAD accepts', () => {
    const line = { kind: 'line', x1: 0, y1: 0, x2: 1, y2: 0, stroke: '#000' } as const
    const { dxf } = renderFloorplanGeometryToDxf([
      entry(line),
      entry(line, { layer: 'acme:pump*é' }),
      entry(line, { layer: 'roof' }),
    ])
    expect(readEntities(dxf).map((entity) => text(entity, 8))).toEqual([
      'wall',
      'acme_pump_\\U+00E9',
      'roof',
    ])
  })

  test('declares metres and writes the same bytes twice', () => {
    const model = { kind: 'circle', cx: 0, cy: 0, r: 1, stroke: '#000' } as const
    const { dxf } = renderFloorplanGeometryToDxf([entry(model)])
    const groups = readGroups(dxf)
    const units = groups.findIndex(([, value]) => value === '$INSUNITS')
    expect(groups[units + 1]).toEqual([70, '6'])
    expect(renderFloorplanGeometryToDxf([entry(model)]).dxf).toBe(dxf)
  })

  test('reports images instead of dropping them silently', () => {
    const { dxf, skippedImages } = renderFloorplanGeometryToDxf([
      entry({ kind: 'image', url: 'sofa.png', center: [0, 0], width: 1, height: 1 }),
    ])
    expect(readEntities(dxf)).toEqual([])
    expect(skippedImages).toBe(1)
  })
})

describe('openings', () => {
  const metadata = floorplanGeometryMetadata({ hostCutout: true })
  const rotate = ([x, y]: readonly [number, number], angle: number): [number, number] => [
    x * Math.cos(angle) - y * Math.sin(angle),
    x * Math.sin(angle) + y * Math.cos(angle),
  ]
  const box = (x0: number, x1: number, half: number, angle: number) =>
    (
      [
        [x0, -half],
        [x1, -half],
        [x1, half],
        [x0, half],
      ] as const
    ).map((point) => rotate(point, angle))

  // The plan paints a white box over the wall; a drawing with no fills needs a real gap.
  for (const degrees of [0, 17, 45, 133.7]) {
    test(`cut a wall at ${degrees}° into two closed outlines`, () => {
      const angle = (degrees * Math.PI) / 180
      const { dxf } = renderFloorplanGeometryToDxf([
        entry(
          { kind: 'polygon', points: box(0, 5, 0.06, angle), fill: '#374151', stroke: '#1f2937' },
          { id: 'wall_1' },
        ),
        entry(
          {
            kind: 'polygon',
            points: box(2, 3, 0.06, angle),
            fill: '#ffffff',
            stroke: '#64748b',
            metadata,
          },
          { id: 'door_1', hostId: 'wall_1', layer: 'door' },
        ),
      ])
      const walls = readEntities(dxf).filter((entity) => text(entity, 8) === 'wall')
      const spans = walls
        .map((wall) => points(wall).map(([x, y]) => rotate([x!, -y!], -angle)[0]))
        .map((xs) => [Math.min(...xs), Math.max(...xs)])
        .sort((a, b) => a[0]! - b[0]!)
      expect(spans).toHaveLength(2)
      for (const [actual, expected] of [
        [spans[0]![0], 0],
        [spans[0]![1], 2],
        [spans[1]![0], 3],
        [spans[1]![1], 5],
      ] as const)
        expect(Math.abs(actual! - expected)).toBeLessThan(3e-4)
      expect(readEntities(dxf)).toHaveLength(3)
    })
  }

  test('cut the lines inside the wall too, and drop the ones that fall in the gap', () => {
    const line = (x1: number, x2: number) =>
      ({ kind: 'line', x1, y1: 0.02, x2, y2: 0.02, stroke: '#000' }) as const
    const { dxf } = renderFloorplanGeometryToDxf([
      entry({ kind: 'group', children: [line(0, 5), line(2.1, 2.9)] }, { id: 'wall_1' }),
      entry(
        { kind: 'polygon', points: box(2, 3, 0.06, 0), stroke: '#000', metadata },
        { id: 'door_1', hostId: 'wall_1', layer: 'door' },
      ),
    ])
    const lines = readEntities(dxf).filter((entity) => entity.type === 'LINE')
    expect(lines.map((entity) => [numbers(entity, 10)[0], numbers(entity, 11)[0]])).toEqual([
      [0, 2],
      [3, 5],
    ])
  })

  test('cut a wall that a plugin draws as a rect', () => {
    const { dxf } = renderFloorplanGeometryToDxf([
      entry(
        { kind: 'rect', x: 0, y: -0.05, width: 5, height: 0.1, stroke: '#000' },
        { id: 'wall_1' },
      ),
      entry(
        { kind: 'polygon', points: box(2, 3, 0.05, 0), stroke: '#000', metadata },
        { id: 'door_1', hostId: 'wall_1', layer: 'door' },
      ),
    ])
    // Two pieces of wall, and the door.
    expect(readEntities(dxf)).toHaveLength(3)
  })

  test('leave the parts that only touch the opening at their full length', () => {
    const post = [
      [1.9, -0.05],
      [2, -0.05],
      [2, 0.05],
      [1.9, 0.05],
    ] as const
    const { dxf } = renderFloorplanGeometryToDxf([
      entry({ kind: 'polygon', points: [...post], stroke: '#000' }, { id: 'wall_1' }),
      entry(
        { kind: 'polygon', points: box(2, 3, 0.05, 0), stroke: '#000', metadata },
        { id: 'door_1', hostId: 'wall_1', layer: 'door' },
      ),
    ])
    const xs = points(readEntities(dxf)[0]!).map(([x]) => x!)
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([1.9, 2])
  })

  test('leave the wall alone under a white object that is only mounted on it', () => {
    const { dxf } = renderFloorplanGeometryToDxf([
      entry({ kind: 'polygon', points: box(0, 5, 0.06, 0), stroke: '#000' }, { id: 'wall_1' }),
      entry(
        { kind: 'polygon', points: box(2, 3, 0.06, 0), fill: '#ffffff', stroke: '#000' },
        { id: 'charger_1', hostId: 'wall_1', layer: 'item' },
      ),
    ])
    expect(readEntities(dxf)).toHaveLength(2)
    expect(points(readEntities(dxf)[0]!)).toHaveLength(4)
  })
})

test.each([
  ['above', 1, [0, 0], [2, 1]],
  ['below', 0, [0, -1], [2, 0]],
])('measures a door swing by its arc, not its ends (%s)', (_side, sweep, min, max) => {
  const d = `M 0 0 A 1 1 0 0 ${sweep} 2 0`
  const groups = readGroups(
    renderFloorplanGeometryToDxf([entry({ kind: 'path', d, stroke: '#000' })]).dxf,
  )
  const corner = (name: string) => {
    const at = groups.findIndex(([, value]) => value === name)
    return groups.slice(at + 1, at + 3).map(([, value]) => Number(value))
  }
  expect(corner('$EXTMIN')).toEqual(min)
  expect(corner('$EXTMAX')).toEqual(max)
})

test('skips the white masks that only hide what lies below', () => {
  expect(render({ kind: 'rect', x: 0, y: 0, width: 1, height: 1, fill: '#fff' })).toEqual([])
})

test('refuses to write a coordinate that is not a number', () => {
  expect(() =>
    render({ kind: 'line', x1: 0, y1: 0, x2: Number.NaN, y2: 0, stroke: '#000' }),
  ).toThrow('not a number')
})
