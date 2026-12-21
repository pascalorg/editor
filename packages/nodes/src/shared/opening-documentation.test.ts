import { describe, expect, test } from 'bun:test'
import { type AnyNode, DoorNode, LevelNode, SlabNode, WallNode, WindowNode } from '@pascal-app/core'
import {
  buildDoorFloorplanSchedule,
  buildOpeningMarkAnnotation,
  buildWindowFloorplanSchedule,
  computeDoorFloorplanLevelData,
  computeWindowFloorplanLevelData,
  OPENING_TAG_FONT_SIZE,
  OPENING_TAG_HEIGHT,
  OPENING_TAG_STROKE_WIDTH,
  resolveOpeningDimensionDocumentation,
} from './opening-documentation'

const FOOT = 0.3048

function fixture(levelNumber = 0) {
  const level = LevelNode.parse({
    id: 'level_main',
    level: levelNumber,
    children: ['wall_main'],
  })
  const wall = WallNode.parse({
    id: 'wall_main',
    parentId: level.id,
    children: ['door_a', 'door_b', 'window_a', 'window_b'],
    start: [0, 0],
    end: [10, 0],
    thickness: 0.2,
    frontSide: 'exterior',
    backSide: 'interior',
  })
  const doorA = DoorNode.parse({
    id: 'door_a',
    parentId: wall.id,
    wallId: wall.id,
    position: [3, 3.5 * FOOT, 0],
    width: 3 * FOOT,
    height: 7 * FOOT,
  })
  const doorB = DoorNode.parse({
    id: 'door_b',
    parentId: wall.id,
    wallId: wall.id,
    position: [6, 3.5 * FOOT, 0],
    width: 3 * FOOT,
    height: 7 * FOOT,
  })
  const windowA = WindowNode.parse({
    id: 'window_a',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 5 * FOOT, 0],
    width: 4 * FOOT,
    height: 4 * FOOT,
  })
  const windowB = WindowNode.parse({
    id: 'window_b',
    parentId: wall.id,
    wallId: wall.id,
    position: [8, 5 * FOOT, 0],
    width: 4 * FOOT,
    height: 4 * FOOT,
  })
  const nodes = Object.fromEntries(
    [level, wall, doorA, doorB, windowA, windowB].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>

  return { doorA, doorB, level, nodes, wall, windowA, windowB }
}

describe('opening construction documentation', () => {
  test('assigns deterministic level-based door marks and skips explicit marks', () => {
    const { doorA, doorB, nodes } = fixture()
    const explicit = DoorNode.parse({ ...doorA, mark: '101' })
    const marks = computeDoorFloorplanLevelData({ siblings: [explicit, doorB], nodes })

    expect(marks.markById.get(explicit.id)).toBe('101')
    expect(marks.markById.get(doorB.id)).toBe('102')

    const upperFixture = fixture(1)
    const upperMarks = computeDoorFloorplanLevelData({
      siblings: [upperFixture.doorA],
      nodes: upperFixture.nodes,
    })
    expect(upperMarks.markById.get(upperFixture.doorA.id)).toBe('201')
  })

  test('assigns stable window marks in level order', () => {
    const { nodes, windowA, windowB } = fixture()
    const marks = computeWindowFloorplanLevelData({
      siblings: [windowA, windowB],
      nodes,
    })

    expect(marks.markById.get(windowA.id)).toBe('W01')
    expect(marks.markById.get(windowB.id)).toBe('W02')
  })

  test('builds U.S. door schedule dimensions without inventing a rough opening', () => {
    const { doorA, level, nodes } = fixture()
    const schedule = buildDoorFloorplanSchedule({
      siblings: [doorA],
      nodes,
      levelId: level.id,
      unit: 'imperial',
    })

    expect(schedule?.rows[0]?.cells).toMatchObject({
      mark: '101',
      size: `3'-0" x 7'-0"`,
      roughOpening: 'VERIFY',
    })
  })

  test('names an automatic sliding door by how its leaves part', () => {
    const { doorA, level, nodes } = fixture()
    const operation = (fields: Partial<DoorNode>) =>
      buildDoorFloorplanSchedule({
        siblings: [DoorNode.parse({ ...doorA, doorType: 'sliding', ...fields })],
        nodes,
        levelId: level.id,
        unit: 'metric',
      })?.rows[0]?.cells.operation
    expect(operation({ slidingStyle: 'bi-parting', leafCount: 2 })).toBe('Bi-parting')
    expect(operation({ slidingStyle: 'single', leafCount: 1, slideDirection: 'right' })).toBe(
      'Slide Right',
    )
    expect(operation({ slidingStyle: 'telescopic', leafCount: 3, slideDirection: 'right' })).toBe(
      'Telescopic Right',
    )
    expect(operation({ slidingStyle: 'telescopic-bi-parting', leafCount: 6 })).toBe(
      'Telescopic Bi-parting',
    )
    expect(operation({ slidingStyle: 'patio', leafCount: 2 })).toBe('Slide Left')
  })

  test('lists an automatic door operator, hidden or not, in its hardware', () => {
    const { doorA, level, nodes } = fixture()
    const hardware = (fields: Partial<DoorNode>) =>
      buildDoorFloorplanSchedule({
        siblings: [
          DoorNode.parse({ ...doorA, doorType: 'sliding', handle: false, leafCount: 2, ...fields }),
        ],
        nodes,
        levelId: level.id,
        unit: 'metric',
      })?.rows[0]?.cells.hardware
    for (const operator of ['exposed', 'flush', 'hidden'] as const)
      expect(hardware({ slidingStyle: 'bi-parting', operator })).toBe('Automatic operator')
    expect(hardware({ slidingStyle: 'bi-parting' })).toBe('Standard')
    // A patio door's operator is not read.
    expect(hardware({ slidingStyle: 'patio', operator: 'exposed' })).toBe('Standard')
  })

  test('includes verified window rough opening, sill, and head heights', () => {
    const { level, nodes, windowA } = fixture()
    const documented = WindowNode.parse({
      ...windowA,
      roughOpeningWidth: 4.1 * FOOT,
      roughOpeningHeight: 4.2 * FOOT,
    })
    const schedule = buildWindowFloorplanSchedule({
      siblings: [documented],
      nodes,
      levelId: level.id,
      unit: 'imperial',
    })

    expect(schedule?.rows[0]?.cells).toMatchObject({
      mark: 'W01',
      roughOpening: `4'-1 3/16" x 4'-2 3/8"`,
      sill: `3'-0"`,
      head: `7'-0"`,
    })
  })

  test('retains a signed sill and head above a sunken floor in both schedule units', () => {
    const { level, wall, windowA } = fixture()
    const slab = (id: string, left: number, right: number, elevation: number) =>
      SlabNode.parse({
        id,
        parentId: level.id,
        polygon: [
          [left, -4],
          [right, -4],
          [right, 4],
          [left, 4],
        ],
        elevation,
      })
    const house = slab('slab_house', -5, 0, 0)
    const garage = slab('slab_garage', 0, 5, -2 * FOOT)
    const window = WindowNode.parse({ ...windowA, position: [2, 2 * FOOT, 0] })
    const nodes: Record<string, AnyNode> = {
      [level.id]: { ...level, children: [house.id, garage.id, wall.id] },
      [wall.id]: {
        ...wall,
        start: [5, 4],
        end: [-5, 4],
        supportSlabId: house.id,
        children: [window.id],
      },
      [window.id]: window,
      [house.id]: house,
      [garage.id]: garage,
    }
    const schedule = (unit: 'metric' | 'imperial') =>
      buildWindowFloorplanSchedule({
        siblings: [window],
        nodes,
        levelId: level.id,
        unit,
        drafting: true,
      })?.rows[0]
    expect(schedule('metric')).toMatchObject({
      id: window.id,
      cells: { sill: '-610', head: '610' },
    })
    expect(schedule('imperial')?.cells).toMatchObject({ sill: `-2'-0"`, head: `2'-0"` })
  })

  test('a sill just below the datum rounds to unsigned zero', () => {
    const { level, nodes, windowA } = fixture()
    const window = WindowNode.parse({ ...windowA, position: [2, 2 * FOOT - 0.0001, 0] })
    const schedule = buildWindowFloorplanSchedule({
      siblings: [window],
      nodes,
      levelId: level.id,
      unit: 'imperial',
    })
    expect(schedule?.rows[0]?.cells.sill).toBe('0"')
  })

  test('resolves explicit opening dimension documentation without inventing missing values', () => {
    const { doorA, windowA } = fixture()
    const roughDoor = DoorNode.parse({
      ...doorA,
      dimensionReference: 'rough-opening',
      roughOpeningWidth: 3.1 * FOOT,
      roughOpeningHeight: 7.1 * FOOT,
    })
    const missingRoughDoor = DoorNode.parse({
      ...doorA,
      id: 'door_missing_ro',
      dimensionReference: 'rough-opening',
    })
    const masonryWindow = WindowNode.parse({
      ...windowA,
      constructionType: 'masonry',
      masonryOpeningWidth: 4.25 * FOOT,
      masonryOpeningHeight: 4.25 * FOOT,
    })

    expect(resolveOpeningDimensionDocumentation(roughDoor)).toMatchObject({
      constructionType: 'framed',
      reference: 'rough-opening',
      locationPolicy: 'centerline',
      prefix: 'RO',
      verified: true,
      width: 3.1 * FOOT,
    })
    expect(resolveOpeningDimensionDocumentation(missingRoughDoor)).toMatchObject({
      reference: 'rough-opening',
      prefix: 'RO',
      verified: false,
      width: null,
    })
    expect(resolveOpeningDimensionDocumentation(masonryWindow)).toMatchObject({
      constructionType: 'masonry',
      reference: 'masonry-opening',
      locationPolicy: 'edge-to-edge',
      prefix: 'MO',
      verified: true,
      width: 4.25 * FOOT,
    })
  })

  test('warns about duplicate manually assigned marks', () => {
    const { doorA, doorB, level, nodes } = fixture()
    const schedule = buildDoorFloorplanSchedule({
      siblings: [
        DoorNode.parse({ ...doorA, mark: 'A1' }),
        DoorNode.parse({ ...doorB, mark: 'a1' }),
      ],
      nodes,
      levelId: level.id,
      unit: 'imperial',
    })

    expect(schedule?.issues).toEqual(['Duplicate door mark A1 (2 instances)'])
  })

  test('places the opening mark tag on the interior face of an exterior wall', () => {
    const { doorA, nodes, wall } = fixture()
    const levelData = computeDoorFloorplanLevelData({ siblings: [doorA], nodes })
    const annotation = buildOpeningMarkAnnotation(doorA, wall, levelData)

    expect(annotation?.kind).toBe('group')
    if (annotation?.kind !== 'group') return
    const tag = annotation.children.find((child) => child.kind === 'text')
    expect(tag).toMatchObject({ kind: 'text', text: '101', x: 3 })
    expect(tag?.kind === 'text' ? tag.y : null).toBeLessThan(0)
  })
})

describe('drafted sheet opening marks', () => {
  const drafting = { drafting: true }

  test('numbers doors and windows D101 / W101 by level', () => {
    const { doorA, windowA, nodes } = fixture()
    expect(
      computeDoorFloorplanLevelData({ siblings: [doorA], nodes })
        .draftingMarkById()
        .get(doorA.id),
    ).toBe('D101')
    expect(
      computeWindowFloorplanLevelData({ siblings: [windowA], nodes })
        .draftingMarkById()
        .get(windowA.id),
    ).toBe('W101')
    const schedule = buildDoorFloorplanSchedule({
      siblings: [doorA],
      nodes,
      levelId: 'level_main',
      unit: 'imperial',
      drafting: true,
    })
    expect(schedule?.rows[0]?.cells.mark).toBe('D101')
  })

  test('places the tag on the exterior face of an exterior wall', () => {
    const { doorA, nodes, wall } = fixture()
    const levelData = computeDoorFloorplanLevelData({ siblings: [doorA], nodes })
    const annotation = buildOpeningMarkAnnotation(doorA, wall, levelData, drafting)
    if (annotation?.kind !== 'group') throw new Error('expected a group')
    const tag = annotation.children.find((child) => child.kind === 'text')
    expect(tag).toMatchObject({ kind: 'text', text: 'D101', x: 3 })
    // frontSide is exterior, so the tag sits on the +normal side (z > 0).
    expect(tag?.kind === 'text' ? tag.y : null).toBeGreaterThan(0)
  })

  test('door tags are hexagons and window tags are ellipses', () => {
    const { doorA, nodes, wall, windowA } = fixture()
    const doorTag = buildOpeningMarkAnnotation(
      doorA,
      wall,
      computeDoorFloorplanLevelData({ siblings: [doorA], nodes }),
      drafting,
    )
    const windowTag = buildOpeningMarkAnnotation(
      windowA,
      wall,
      computeWindowFloorplanLevelData({ siblings: [windowA], nodes }),
      drafting,
    )
    const outline = (annotation: typeof doorTag) =>
      annotation?.kind === 'group'
        ? annotation.children.find((child) => child.kind === 'polygon')
        : undefined
    expect(outline(doorTag)?.kind === 'polygon' ? outline(doorTag)?.points.length : 0).toBe(6)
    expect(outline(windowTag)?.kind === 'polygon' ? outline(windowTag)?.points.length : 0).toBe(24)
  })

  /*
   * TAG SIZE. The tag is emitted in world metres and read at a drawing scale,
   * so the assertions below convert back to PAPER INCHES at 1/4" = 1'-0"
   * (scale 48) — the size an architect actually judges a tag by.
   */
  const REFERENCE_SCALE = 48
  const INCHES_PER_METRE = 39.37007874015748
  const toPaperInches = (metres: number) => (metres * INCHES_PER_METRE) / REFERENCE_SCALE

  test('the tag is 0.3 in tall with a 0.028 in outline at 1/4 inch scale', () => {
    expect(toPaperInches(OPENING_TAG_HEIGHT)).toBeCloseTo(0.3, 6)
    expect(toPaperInches(OPENING_TAG_STROKE_WIDTH)).toBeCloseTo(0.028, 6)
    expect(toPaperInches(OPENING_TAG_FONT_SIZE)).toBeCloseTo(0.125, 6)
  })

  test('the drawn outline and mark text use those sizes', () => {
    const { doorA, nodes, wall } = fixture()
    const annotation = buildOpeningMarkAnnotation(
      doorA,
      wall,
      computeDoorFloorplanLevelData({ siblings: [doorA], nodes }),
      drafting,
    )
    if (annotation?.kind !== 'group') throw new Error('expected a group')
    const outline = annotation.children.find((child) => child.kind === 'polygon')
    expect(outline?.kind === 'polygon' ? outline.strokeWidth : null).toBeCloseTo(
      OPENING_TAG_STROKE_WIDTH,
      9,
    )
    // Flat-top hexagon: the vertical span is the tag height.
    if (outline?.kind === 'polygon') {
      const ys = outline.points.map((p) => p[1])
      expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(OPENING_TAG_HEIGHT, 9)
    }
    const label = annotation.children.find((child) => child.kind === 'text')
    expect(label?.kind === 'text' ? label.fontSize : null).toBeCloseTo(OPENING_TAG_FONT_SIZE, 9)
    expect(label?.kind === 'text' ? label.fontWeight : null).toBe(700)
  })

  test('the tag clears the wall face rather than sitting on it', () => {
    const { doorA, nodes, wall } = fixture()
    const annotation = buildOpeningMarkAnnotation(
      doorA,
      wall,
      computeDoorFloorplanLevelData({ siblings: [doorA], nodes }),
      drafting,
    )
    if (annotation?.kind !== 'group') throw new Error('expected a group')
    const outline = annotation.children.find((child) => child.kind === 'polygon')
    if (outline?.kind !== 'polygon') throw new Error('expected an outline')
    // Wall face is at z = thickness / 2 = 0.1; the tag's near edge stands off it.
    expect(Math.min(...outline.points.map((p) => p[1]))).toBeGreaterThan(0.1)
    expect(annotation.children.find((child) => child.kind === 'line')).toBeDefined()
  })

  test('a wide tag grows sideways, never taller', () => {
    const { doorA, nodes, wall } = fixture()
    const wide = { ...doorA, mark: 'D-101-EXT' }
    const annotation = buildOpeningMarkAnnotation(
      wide,
      wall,
      computeDoorFloorplanLevelData({ siblings: [wide], nodes }),
      drafting,
    )
    if (annotation?.kind !== 'group') throw new Error('expected a group')
    const outline = annotation.children.find((child) => child.kind === 'polygon')
    if (outline?.kind !== 'polygon') throw new Error('expected an outline')
    const xs = outline.points.map((p) => p[0])
    const ys = outline.points.map((p) => p[1])
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(OPENING_TAG_HEIGHT, 9)
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(OPENING_TAG_HEIGHT * 2)
  })
})

for (const [patch, hardware] of [
  [{}, 'Lever'],
  [{ handleStyle: 'knob', doorCloser: true }, 'Knob, closer'],
  [{ handleStyle: 'plate', panicBar: true }, 'Plate lever, panic bar'],
  [{ handle: false }, 'Standard'],
  [{ openingKind: 'opening' }, 'None'],
] as const) {
  test(`door schedule documents ${hardware}`, () => {
    const { doorA, level, nodes } = fixture()
    const schedule = buildDoorFloorplanSchedule({
      siblings: [DoorNode.parse({ ...doorA, ...patch })],
      nodes,
      levelId: level.id,
      unit: 'imperial',
    })
    expect(schedule?.rows[0]?.cells.hardware).toBe(hardware)
  })
}
