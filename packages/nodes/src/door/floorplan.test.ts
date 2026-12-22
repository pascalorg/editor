import { describe, expect, test } from 'bun:test'
import {
  DoorNode,
  type FloorplanGeometry,
  type GeometryContext,
  getDoorOpeningSize,
  LevelNode,
  OPENING_CASING_PROUD,
  openingHostFacing,
  readFloorplanGeometryMetadata,
  registerNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { createPlacementFamilyGesture, getActiveSnappingMode, useEditor } from '@pascal-app/editor'
import { doorDefinition } from './definition'
import { buildDoorFloorplan } from './floorplan'
import { hingesSidePatch, placementSwing, swapDoorHingePatch, swapDoorSwingPatch } from './swing'

const wall = WallNode.parse({
  id: 'wall_door-plan',
  start: [0, 0],
  end: [4, 0],
  thickness: 0.2,
})

function buildDoor(values: Partial<DoorNode> = {}): FloorplanGeometry[] {
  const door = DoorNode.parse({
    id: 'door_plan',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.05, 0],
    width: 1,
    ...values,
  })
  const geometry = buildDoorFloorplan(door, {
    children: [],
    parent: wall,
    resolve: () => undefined,
    siblings: [],
  } as GeometryContext)
  expect(geometry?.kind).toBe('group')
  return geometry?.kind === 'group' ? geometry.children : []
}

describe('buildDoorFloorplan documentation symbols', () => {
  test('shows hinge, strike, panic hardware, and an arched overhead line', () => {
    const geometry = buildDoor({
      doorType: 'hinged',
      openingShape: 'arch',
      archHeight: 0.45,
      panicBar: true,
    })

    expect(geometry.filter((item) => item.kind === 'rect')).toHaveLength(2)
    expect(
      geometry.some(
        (item) =>
          item.kind === 'line' && item.strokeLinecap === 'square' && item.strokeWidth === 2.2,
      ),
    ).toBe(true)
    expect(geometry.some((item) => item.kind === 'path' && item.strokeDasharray === '4 3')).toBe(
      true,
    )
  })

  test('documents a rounded frameless opening without swing hardware', () => {
    const geometry = buildDoor({
      openingKind: 'opening',
      openingShape: 'rounded',
      cornerRadius: 0.2,
      panicBar: true,
    })

    expect(geometry.filter((item) => item.kind === 'rect')).toHaveLength(0)
    expect(geometry.some((item) => item.kind === 'line' && item.strokeLinecap === 'square')).toBe(
      false,
    )
    expect(geometry.some((item) => item.kind === 'path' && item.strokeDasharray === '4 3')).toBe(
      true,
    )
  })
})

function polygonSpans(geometry: FloorplanGeometry[]) {
  return geometry
    .filter((item) => item.kind === 'polygon')
    .map((item) => {
      const zs = item.points.map((point) => point[1])
      return { min: Math.min(...zs), max: Math.max(...zs), fill: item.fill }
    })
}

describe('buildDoorFloorplan wall-local plane offset', () => {
  test('a centred door keeps its footprint in the wall cutout', () => {
    const [footprint] = polygonSpans(buildDoor({ doorType: 'sliding' }))
    expect(footprint?.min).toBeCloseTo(-0.1, 9)
    expect(footprint?.max).toBeCloseTo(0.1, 9)
  })

  test('an offset auto-depth door is exactly as deep as its wall', () => {
    const spans = polygonSpans(buildDoor({ doorType: 'sliding', position: [2, 1.05, -0.205] }))
    const frame = spans.find((span) => Math.abs(span.min + 0.305) < 1e-9)
    expect(frame).toBeDefined()
    expect(frame?.max).toBeCloseTo(-0.105, 9)
  })

  test('a frame standing proud of the wall draws outside that face, at its own depth', () => {
    const spans = polygonSpans(
      buildDoor({ doorType: 'sliding', position: [2, 1.05, -0.205], frameDepth: 0.2068 }),
    )
    // The opening still reads as a hole through the wall…
    expect(
      spans.some((span) => Math.abs(span.min + 0.1) < 1e-9 && Math.abs(span.max - 0.1) < 1e-9),
    ).toBe(true)
    // …and the frame sits wholly outside the -z face, 0.2068 m deep.
    const frame = spans.find((span) => Math.abs(span.min + 0.3084) < 1e-9)
    expect(frame).toBeDefined()
    expect(frame?.max).toBeCloseTo(-0.1016, 9)
    // No sliding panel is drawn back inside the wall thickness.
    const panels = spans.filter((span) => span !== frame && span.max - span.min < 0.1)
    expect(panels.length).toBeGreaterThan(0)
    for (const panel of panels) expect(panel.max).toBeLessThanOrEqual(-0.1 + 1e-9)
  })
})

/** The plan z the open leaf reaches: + is the wall's front (+Z) side, - its back. */
function leafSide(geometry: FloorplanGeometry[]) {
  const leaf = geometry
    .filter((item) => item.kind === 'line')
    .reduce<{ y1: number; y2: number } | null>((best, item) => {
      if (item.kind !== 'line') return best
      return !best || Math.abs(item.y2 - item.y1) > Math.abs(best.y2 - best.y1) ? item : best
    }, null)
  return Math.sign(leaf!.y2 - leaf!.y1)
}

describe('swing chosen while placing', () => {
  const placed = (rotationY: number, cursor: 'front' | 'back', values: Partial<DoorNode> = {}) =>
    buildDoor({
      ...values,
      rotation: [0, rotationY, 0],
      swingDirection: placementSwing(DoorNode.parse({ ...values }), rotationY, cursor),
    })

  test('the leaf swings into the side of the wall the cursor is on', () => {
    expect(leafSide(placed(0, 'front'))).toBe(1)
    expect(leafSide(placed(Math.PI, 'back'))).toBe(-1)
  })

  test('a door held facing out (an outside wall) still swings toward the cursor', () => {
    expect(leafSide(placed(0, 'back'))).toBe(-1)
    expect(leafSide(placed(Math.PI, 'front'))).toBe(1)
    expect(leafSide(placed(0, 'front', { doorType: 'double' }))).toBe(1)
  })

  test('swapping the swing sends the leaf to the other side; swapping hinges keeps it there', () => {
    const door = DoorNode.parse({ id: 'door_swap', hingesSide: 'left', handleSide: 'right' })
    expect(leafSide(buildDoor({ ...door, ...swapDoorSwingPatch(door) }))).toBe(
      -leafSide(buildDoor(door)),
    )
    const swapped = swapDoorHingePatch(door)
    expect(swapped).toEqual({ hingesSide: 'right', handleSide: 'left' })
    expect(leafSide(buildDoor({ ...door, ...swapped }))).toBe(leafSide(buildDoor(door)))
  })

  test('picking a hinge side in the panel moves the handle to the free edge', () => {
    // A door saved with its handle on the hinge side comes out right once a side is picked.
    const door = DoorNode.parse({ id: 'door_pick', hingesSide: 'left', handleSide: 'left' })
    expect({ ...door, ...hingesSidePatch('right') }).toMatchObject({
      hingesSide: 'right',
      handleSide: 'left',
    })
    expect({ ...door, ...hingesSidePatch('left') }).toMatchObject({
      hingesSide: 'left',
      handleSide: 'right',
    })
  })
})

test('fixed lights enlarge the cutout footprint without changing the swing radius', () => {
  const geometry = buildDoor({ sidelightLeft: 0.3, sidelightRight: 0.5, transomHeight: 0.4 })
  const footprint = geometry.find((part) => part.kind === 'polygon')!
  if (footprint.kind !== 'polygon') throw new Error('Missing opening footprint')
  const xs = footprint.points.map(([x]) => x)
  expect(Math.min(...xs)).toBeCloseTo(1.2)
  expect(Math.max(...xs)).toBeCloseTo(3)
  const arc = geometry.find(
    (part) => part.kind === 'path' && part.strokeDasharray && part.d.includes(' A '),
  )
  expect(arc?.kind === 'path' && arc.d).toContain('A 1 1')
})

for (const mode of ['off', 'grid', 'lines'] as const) {
  test(`Flip side during a plan move preserves an asymmetric cutout beside another opening (${mode})`, () => {
    const initial = useScene.getState()
    const editorState = useEditor.getState()
    const level = LevelNode.parse({ id: 'level_entry', children: ['wall_entry'] })
    const host = WallNode.parse({
      id: 'wall_entry',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      height: 2.5,
      children: ['door_entry', 'door_neighbor'],
    })
    const entry = DoorNode.parse({
      id: 'door_entry',
      parentId: host.id,
      wallId: host.id,
      position: [0.65, 1.05, 0],
      sidelightLeft: 0.2,
      sidelightRight: 0.6,
      transomHeight: 0.8,
    })
    const neighbor = DoorNode.parse({
      id: 'door_neighbor',
      parentId: host.id,
      wallId: host.id,
      width: 0.8,
      position: [2.45, 1.05, 0],
    })
    try {
      registerNode(doorDefinition)
      useEditor.setState({
        mode: 'build',
        tool: 'door',
        snappingModeByContext: { ...editorState.snappingModeByContext, item: mode },
      })
      useScene.setState({
        nodes: { [level.id]: level, [host.id]: host, [entry.id]: entry, [neighbor.id]: neighbor },
        dirtyNodes: new Set(),
      })
      expect(getActiveSnappingMode()).toBe(mode)
      const controller = createPlacementFamilyGesture({
        node: entry,
        definition: doorDefinition.placement!,
        moving: true,
      })
      const session = controller.start()
      const input = {
        point: [0.65, 0, 0] as [number, number, number],
        parentId: level.id,
        host,
        side: 'front' as const,
        view: '2d' as const,
        gridStep: mode === 'grid' ? useEditor.getState().gridSnapStep : 0,
      }
      session.preview(input)
      expect(controller.proposal()?.valid).toBe(true)
      const before = controller.proposal()!.node as DoorNode
      const centre =
        before.position[0] - getDoorOpeningSize(before).leafOffsetX * openingHostFacing(before)
      session.preview({ ...input, side: 'back' })
      expect(controller.proposal()?.valid).toBe(true)
      session.commit()
      const saved = useScene.getState().nodes[entry.id] as DoorNode
      const savedCentre =
        saved.position[0] - getDoorOpeningSize(saved).leafOffsetX * openingHostFacing(saved)
      expect(savedCentre).toBeCloseTo(centre)
      expect(savedCentre - getDoorOpeningSize(saved).width / 2).toBeGreaterThanOrEqual(-1e-6)
      expect(saved.height).toBe(2.1)
      expect(saved.transomHeight).toBeCloseTo(0.4)
    } finally {
      useLiveTransforms.getState().clear(entry.id)
      useLiveNodeOverrides.getState().clearAll()
      useScene.setState(initial)
      useEditor.setState(editorState)
    }
  })
}

describe('automatic sliding door plan symbol', () => {
  const polygons = (geometry: FloorplanGeometry[], dashed: boolean) =>
    geometry
      .filter((item) => item.kind === 'polygon' && Boolean(item.strokeDasharray) === dashed)
      .map((item) => {
        if (item.kind !== 'polygon') throw new Error('not a polygon')
        const xs = item.points.map((point) => point[0])
        const zs = item.points.map((point) => point[1])
        return {
          minX: Math.min(...xs),
          maxX: Math.max(...xs),
          minZ: Math.min(...zs),
          maxZ: Math.max(...zs),
        }
      })
  // Leaves are 4 cm deep: the footprint and cutout are as deep as the 0.2 m wall.
  const leaves = (geometry: FloorplanGeometry[], dashed: boolean) =>
    polygons(geometry, dashed).filter((rect) => rect.maxZ - rect.minZ < 0.05)
  const arrows = (geometry: FloorplanGeometry[]) =>
    geometry.filter(
      (item) => item.kind === 'path' && !item.strokeDasharray && item.d.split('M').length === 3,
    )

  test('a single leaf is drawn closed in the opening and parked dashed behind its side panel', () => {
    for (const [slideDirection, sign] of [
      ['left', -1],
      ['right', 1],
    ] as const) {
      const geometry = buildDoor({
        doorType: 'sliding',
        slidingStyle: 'single',
        leafCount: 1,
        frameThickness: 0.02,
        slideDirection,
        ...(sign < 0 ? { sidelightLeft: 1.1 } : { sidelightRight: 1.1 }),
      })
      const [closed] = leaves(geometry, false)
      const [parked] = leaves(geometry, true)
      expect(leaves(geometry, false)).toHaveLength(1)
      // Closed it fills the 0.96 m leaf opening and laps the parking jamb by 3 cm.
      expect((closed!.minX + closed!.maxX) / 2).toBeCloseTo(2 + sign * 0.015, 6)
      expect(closed!.maxX - closed!.minX).toBeCloseTo(0.99, 6)
      expect((parked!.minX + parked!.maxX) / 2).toBeCloseTo(2 + sign * (0.015 + 0.96), 6)
      // On the first track, 1 cm in front of the face of the 0.2 m deep frame.
      expect(closed!.minZ).toBeCloseTo(0.11, 6)
      expect(closed!.maxZ).toBeCloseTo(0.15, 6)
      expect(arrows(geometry)).toHaveLength(1)
    }
  })

  test('bi-parting leaves part toward both side panels, one arrow each', () => {
    const geometry = buildDoor({
      doorType: 'sliding',
      slidingStyle: 'bi-parting',
      leafCount: 2,
      frameThickness: 0.02,
      width: 1.1,
      sidelightLeft: 0.6,
      sidelightRight: 0.6,
    })
    const parked = leaves(geometry, true).sort((a, b) => a.minX - b.minX)
    expect(parked).toHaveLength(2)
    expect(parked[0]!.maxX).toBeLessThanOrEqual(2 - 0.53 + 1e-6)
    expect(parked[1]!.minX).toBeGreaterThanOrEqual(2 + 0.53 - 1e-6)
    expect(arrows(geometry)).toHaveLength(2)
    // The side panels widen the footprint as the 3D cutout.
    const [footprint] = polygonSpans(geometry)
    expect(footprint).toBeDefined()
  })

  test('telescopic leaves each ride their own track and park stacked behind the side panel', () => {
    for (const [leafCount, width, sidelight] of [
      [2, 1.2, 0.7],
      [3, 1.5, 0.6],
    ] as const)
      for (const [slideDirection, sign] of [
        ['left', -1],
        ['right', 1],
      ] as const) {
        const geometry = buildDoor({
          doorType: 'sliding',
          slidingStyle: 'telescopic',
          leafCount,
          frameThickness: 0.02,
          width,
          slideDirection,
          ...(sign < 0 ? { sidelightLeft: sidelight } : { sidelightRight: sidelight }),
        })
        const closed = leaves(geometry, false).sort((a, b) => a.minZ - b.minZ)
        const parked = leaves(geometry, true)
        expect(closed).toHaveLength(leafCount)
        expect(parked).toHaveLength(leafCount)
        // One track per leaf, 5 cm apart, the first 1 cm in front of the frame's face.
        closed.forEach((leaf, i) => {
          expect(leaf.minZ).toBeCloseTo(0.11 + i * 0.05, 6)
        })
        // Closed the leaves cover the leaf opening, the far leaf meeting the far jamb.
        const half = (width - 0.04) / 2
        const span = (rects: typeof closed) => [
          Math.min(...rects.map((r) => r.minX)),
          Math.max(...rects.map((r) => r.maxX)),
        ]
        const [closedMin, closedMax] = span(closed)
        if (sign < 0) expect(closedMax).toBeCloseTo(2 + half, 6)
        else expect(closedMin).toBeCloseTo(2 - half, 6)
        // Open they all stack in one place, past the jamb.
        for (const leaf of parked) {
          expect(leaf.minX).toBeCloseTo(parked[0]!.minX, 6)
          if (sign < 0) expect(leaf.maxX).toBeLessThanOrEqual(2 - half + 1e-6)
          else expect(leaf.minX).toBeGreaterThanOrEqual(2 + half - 1e-6)
        }
        expect(arrows(geometry)).toHaveLength(1)
      }
  })

  test('a centre-opening telescopic door stacks each side behind its own panel', () => {
    for (const [leafCount, width, sidelight] of [
      [4, 2, 0.6],
      [6, 2.4, 0.5],
    ] as const) {
      const geometry = buildDoor({
        doorType: 'sliding',
        slidingStyle: 'telescopic-bi-parting',
        leafCount,
        frameThickness: 0.02,
        width,
        sidelightLeft: sidelight,
        sidelightRight: sidelight,
      })
      const half = (width - 0.04) / 2
      const parked = leaves(geometry, true)
      expect(leaves(geometry, false)).toHaveLength(leafCount)
      expect(parked.filter((r) => r.maxX <= 2 - half + 1e-6)).toHaveLength(leafCount / 2)
      expect(parked.filter((r) => r.minX >= 2 + half - 1e-6)).toHaveLength(leafCount / 2)
      expect(arrows(geometry)).toHaveLength(2)
    }
  })

  test('a door turned to face the other way draws its leaves on the other face', () => {
    const geometry = buildDoor({
      doorType: 'sliding',
      slidingStyle: 'single',
      leafCount: 1,
      frameThickness: 0.02,
      sidelightLeft: 1.1,
      rotation: [0, Math.PI, 0],
    })
    const [closed] = leaves(geometry, false)
    const [parked] = leaves(geometry, true)
    expect(closed!.maxZ).toBeCloseTo(-0.11, 6)
    // Its left is the plan's right.
    expect(parked!.minX).toBeGreaterThan(closed!.maxX - 0.05)
  })

  test('patio and bypass keep their in-opening panels', () => {
    for (const slidingStyle of ['patio', 'bypass'] as const) {
      const geometry = buildDoor({ doorType: 'sliding', slidingStyle, leafCount: 2 })
      expect(leaves(geometry, true)).toHaveLength(0)
    }
  })

  const operatorOutline = (geometry: FloorplanGeometry[]) =>
    geometry.filter((item) => item.kind === 'polygon' && item.strokeDasharray === '2 3')
  const operatorLine = (geometry: FloorplanGeometry[]) =>
    geometry.filter((item) => item.kind === 'line' && item.strokeDasharray === '2 3')
  const biParting = {
    doorType: 'sliding',
    slidingStyle: 'bi-parting',
    leafCount: 2,
    frameThickness: 0.02,
    width: 1.1,
    sidelightLeft: 0.6,
    sidelightRight: 0.6,
  } as const

  test('an exposed operator is outlined overhead, across the cutout and over the track', () => {
    const geometry = buildDoor({ ...biParting, operator: 'exposed' })
    const outline = operatorOutline(geometry)
    expect(outline).toHaveLength(1)
    const [box] = polygons(outline, true)
    // Across the cutout (1.1 m leaf opening and two 0.6 m panels), from the back face of the 0.2 m
    // wall to 4 cm in front of the leaf on track 1.
    expect(box!.minX).toBeCloseTo(2 - 1.15, 6)
    expect(box!.maxX).toBeCloseTo(2 + 1.15, 6)
    expect(box!.minZ).toBeCloseTo(-0.1, 6)
    expect(box!.maxZ).toBeCloseTo(0.19, 6)
    expect(operatorLine(geometry)).toHaveLength(0)
  })

  test('a face-mounted door draws its leaves and box in front of the wall face', () => {
    const geometry = buildDoor({ ...biParting, operator: 'exposed', mounting: 'face' })
    const [box] = polygons(operatorOutline(geometry), true)
    // Off the 0.2 m wall's face by a casing's projection.
    expect(box!.minZ).toBeCloseTo(0.1 + OPENING_CASING_PROUD, 6)
    for (const leaf of leaves(geometry, false)) expect(leaf.minZ).toBeGreaterThan(0.1)
  })

  test('a shallow frame in the wall: leaves on the face clear the wall, in the reveal the frame', () => {
    // A 70 mm frame in the 0.2 m wall, 2 cm off its face: the wall face is at 0.1 m, not 35 mm.
    const face = buildDoor({
      ...biParting,
      operator: 'exposed',
      mounting: 'face',
      mountingOffset: 0.02,
      frameDepth: 0.07,
    })
    const [box] = polygons(operatorOutline(face), true)
    expect(box!.minZ).toBeCloseTo(0.1 + OPENING_CASING_PROUD, 6)
    for (const leaf of leaves(face, false)) expect(leaf.minZ).toBeGreaterThanOrEqual(0.12 - 1e-6)
    // In the reveal the leaves stand 1 cm off the frame's face, as the 3D door has them.
    const reveal = buildDoor({ ...biParting, frameDepth: 0.07 })
    for (const leaf of leaves(reveal, false)) expect(leaf.minZ).toBeCloseTo(0.035 + 0.01, 6)
  })

  test('a flush operator shows as a dashed cover line; hidden and manual doors as nothing', () => {
    const flush = buildDoor({ ...biParting, operator: 'flush' })
    expect(operatorLine(flush)).toHaveLength(1)
    expect(operatorOutline(flush)).toHaveLength(0)
    for (const operator of ['hidden', undefined] as const) {
      const geometry = buildDoor({ ...biParting, operator })
      expect(operatorLine(geometry)).toHaveLength(0)
      expect(operatorOutline(geometry)).toHaveLength(0)
    }
  })
})

test.each([
  ['centred', 0],
  ['offset', -0.205],
])('a %s door marks one hole, through the whole wall', (_name, offset) => {
  const opening = DoorNode.parse({
    id: 'door_cutout',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.2, offset],
    width: 1,
    frameDepth: 0.07,
    sidelightLeft: 0.4,
  })
  const geometry = buildDoorFloorplan(opening, {
    children: [],
    parent: wall,
    resolve: () => undefined,
    siblings: [],
  } as GeometryContext)
  const holes = (geometry?.kind === 'group' ? geometry.children : []).flatMap((item) =>
    item.kind === 'polygon' && readFloorplanGeometryMetadata(item).hostCutout ? [item.points] : [],
  )
  expect(holes).toHaveLength(1)
  const across = holes[0]!.map(([, z]) => z)
  expect([Math.min(...across), Math.max(...across)]).toEqual([-0.1, 0.1])
})
