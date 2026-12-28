import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  ClassElementNode,
  clearSceneHistory,
  ItemNode,
  initializeWallLayout,
  LevelNode,
  nodeRegistry,
  type PlacedDefinition,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  ShelfNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { wallOpeningRoom } from '@pascal-app/core/building'
import { frame } from '@pascal-app/core/procedural-items'
import { CompilerStandIn, RenderCompiler } from '@pascal-app/viewer/engine'
import { Group } from 'three'
import { cancelGestures } from './gesture-lifecycle'
import { nodePatchesPreview } from './node-patch-preview'
import { yawPatch } from './node-rotation'
import { createPlacementFamilyGesture } from './placement-family'
import { placeNode } from './placement-land'

const opening: PlacedDefinition = { goesOn: [{ facing: 'side', takes: 'light' }] }
const surface: PlacedDefinition = {
  goesOn: [
    { facing: 'up', takes: 'load', carries: false },
    { facing: 'slope', takes: 'fixing' },
  ],
  parent: 'level',
}
function seed() {
  const building = BuildingNode.parse({ id: 'building_family' })
  const level = LevelNode.parse({ id: 'level_family', parentId: building.id })
  const a = WallNode.parse({ id: 'wall_a', parentId: level.id, start: [0, 0], end: [6, 0] })
  const b = WallNode.parse({ id: 'wall_b', parentId: level.id, start: [6, 0], end: [6, 6] })
  const window = WindowNode.parse({
    id: 'window_family',
    parentId: a.id,
    wallId: a.id,
    position: [2, 1.25, 0],
    width: 1,
    height: 1,
  })
  initializeWallLayout([a, b, window])
  const slab = SlabNode.parse({
    id: 'slab_family',
    parentId: level.id,
    elevation: 0.5,
    polygon: [
      [0, 0],
      [5, 0],
      [5, 5],
      [0, 5],
    ],
  })
  const roof = RoofNode.parse({ id: 'roof_family', parentId: level.id })
  const slope = RoofSegmentNode.parse({ id: 'rseg_family', parentId: roof.id, pitch: 30 })
  const element = ClassElementNode.parse({
    id: 'pump_family',
    type: 'pump',
    parentId: level.id,
    containedIn: level.id,
  })
  const nodes = [building, level, a, b, window, slab, roof, slope, element]
  useScene.getState().setScene(Object.fromEntries(nodes.map((n) => [n.id, n])), [building.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  return { a, b, window, level, slab, slope, element }
}
afterEach(() => cancelGestures('unmount'))
test('wall items stay upright on either face in every wall direction when placed or moved', () => {
  const { level } = seed()
  const item = ItemNode.parse({
    parentId: level.id,
    rotation: [0, Math.PI / 4, 0],
    asset: {
      id: 'wall-shelf',
      name: 'Wall shelf',
      category: 'furniture',
      src: '/shelf.glb',
      thumbnail: '',
      dimensions: [0.4, 2, 0.3],
      attachTo: 'wall',
    },
  })
  const definition: PlacedDefinition = {
    goesOn: [{ facing: 'side', takes: 'fixing' }],
  }
  for (const end of [
    [6, 0],
    [0, 6],
    [-6, 0],
    [0, -6],
    [4, 4],
  ] as [number, number][])
    for (const feature of ['a', 'b'])
      for (const moving of [false, true]) {
        const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end })
        const nodes = { ...useScene.getState().nodes, [wall.id]: wall }
        const proposal = placeNode(
          item,
          definition,
          {
            parentId: level.id,
            host: wall,
            feature,
            point: [2, 1, 0],
            moving,
            gridStep: 0,
            view: '3d',
          },
          nodes,
        )
        const placed = proposal.node as typeof item
        const pose = frame(placed.position, placed.rotation)
        expect(pose.axes[1][1]).toBeCloseTo(1)
        expect(pose.axes[2][2]).toBeCloseTo(feature === 'a' ? 1 : -1)
      }
})
for (const view of ['2d', '3d'] as const)
  test(`hosted opening ${view}: slides, changes host, previews without writes and undoes once`, () => {
    const { a, b, window, level } = seed()
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    const controller = createPlacementFamilyGesture({
      node: window,
      definition: opening,
      moving: true,
    })
    const gesture = controller.start()
    for (const host of [a, b])
      gesture.preview({
        point: [3, 1.25, 0],
        parentId: level.id,
        host,
        feature: 'a',
        gridStep: 0.5,
        view,
      })
    expect(writes).toBe(0)
    expect(useScene.document.get(window.id)).toEqual(window)
    gesture.commit()
    stop()
    expect(useScene.document.get(window.id)).toMatchObject({
      parentId: b.id,
      wallId: b.id,
      position: [3, view === '3d' ? 1.5 : 1.25, 0],
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.document.get(window.id)).toEqual(window)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

test('free-class placement and move bind a slab then a roof, with no authored preview writes', () => {
  const { element, level, slab, slope } = seed()
  const before = useScene.document.get(element.id)!
  const standIn = new CompilerStandIn(new RenderCompiler(new Group()), element.id, element.type)
  sceneRegistry.nodes.set(element.id, standIn)
  const materialize = spyOn(standIn, 'materialize')
  for (const [host, feature] of [
    [slab, 'top'],
    [slope, 'slope:front'],
  ] as const) {
    const controller = createPlacementFamilyGesture({
      node: useScene.document.get(element.id)!,
      definition: surface,
      moving: true,
    })
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    const gesture = controller.start()
    for (let i = 0; i < 50; i++)
      gesture.preview({
        host,
        feature,
        point: [1, 2, 1],
        parentId: level.id,
        view: '3d',
        gridStep: 0.5,
      })
    expect(writes).toBe(0)
    expect(materialize).not.toHaveBeenCalled()
    gesture.commit()
    stop()
    expect(useScene.document.get(element.id)).toMatchObject({
      surfaceBinding: {
        target: host.id,
        feature,
        u: 1,
        v: host.type === 'roof-segment' ? Math.cos(Math.PI / 6) : 1,
      },
    })
  }
  useScene.temporal.getState().undo()
  expect(useScene.document.get(element.id)).toMatchObject({ surfaceBinding: { target: slab.id } })
  useScene.temporal.getState().undo()
  expect(useScene.document.get(element.id)).toEqual(before)
  materialize.mockRestore()
  sceneRegistry.nodes.delete(element.id)
})

test('Alt bypasses snapping and a blocked opening; cancel keeps the authored scene', () => {
  const restore = nodeRegistry._snapshot()
  registerNode({
    kind: 'wall',
    elementBase: true,
    schema: WallNode,
    schemaVersion: 100,
    category: 'structure',
    defaults: () => ({}),
    capabilities: { openingRoom: wallOpeningRoom },
    geometry: () => new Group(),
  } as never)
  const { window, a, level } = seed()
  const neighbour = WindowNode.parse({
    parentId: a.id,
    wallId: a.id,
    position: [2.5, 1.25, 0],
    width: 1,
    height: 1,
  })
  useScene.getState().createNode(neighbour, a.id)
  clearSceneHistory()
  const controller = createPlacementFamilyGesture({
    node: window,
    definition: opening,
    moving: true,
  })
  const gesture = controller.start()
  const input = {
    host: a,
    feature: 'a',
    point: [2.123, 1.25, 0] as [number, number, number],
    parentId: level.id,
    view: '3d' as const,
    gridStep: 0.5,
  }
  gesture.preview(input)
  expect(controller.proposal()?.valid).toBe(false)
  gesture.preview({ ...input, alt: true })
  expect(controller.proposal()).toMatchObject({ valid: true, node: { position: [2.123, 1.25, 0] } })
  gesture.cancel()
  expect(useScene.document.get(window.id)).toEqual(window)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  restore()
})

test('undeclared item hits keep arbitrary hit height and never invent a binding', () => {
  const restore = nodeRegistry._snapshot()
  registerNode({
    kind: 'item',
    schema: ItemNode,
    schemaVersion: 3,
    category: 'furnish',
    defaults: () => ({}),
    capabilities: { hostable: {} },
    geometry: () => new Group(),
  } as never)
  const { element, level } = seed()
  const sofa = ItemNode.parse({
    asset: {
      id: 'sofa',
      name: 'Sofa',
      category: 'furniture',
      src: '/sofa.glb',
      thumbnail: '',
      dimensions: [2, 1, 1],
    },
    parentId: level.id,
  })
  const definition: PlacedDefinition = {
    goesOn: [{ facing: 'up', takes: 'load', carries: true }],
    pose: 'vertical',
    parent: 'level',
  }
  for (const point of [
    [0.25, 0.37, 0.45],
    [0.4, 0.95, 0.4],
  ] as [number, number, number][]) {
    const result = placeNode(
      element,
      definition,
      { host: sofa, point, parentId: level.id, view: '3d', gridStep: 0 },
      useScene.getState().nodes,
    )
    expect(result).toMatchObject({ valid: true, node: { position: point } })
    expect((result.node as typeof element).surfaceBinding).toBeUndefined()
  }
  restore()
})

test('the generic angle handle previews a surface turn without storing derived rotation', () => {
  const { element, slope, level } = seed()
  const placed = placeNode(
    element,
    surface,
    {
      host: slope,
      feature: 'slope:front',
      point: [1, 2, 1],
      parentId: level.id,
      view: '3d',
      gridStep: 0,
    },
    useScene.getState().nodes,
  ).node
  useScene.getState().updateNode(element.id, placed)
  const original = useScene.document.get(element.id)!
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  const preview = nodePatchesPreview([
    { id: original.id, data: yawPatch(original, Math.PI / 4, null) },
  ])
  expect(preview.overrides?.[original.id]?.rotation).toBeDefined()
  expect(preview.overrides?.[original.id]?.rotation).not.toEqual(
    'rotation' in original ? original.rotation : undefined,
  )
  expect(writes).toBe(0)
  stop()
  expect(useScene.document.get(element.id)).toEqual(original)
})

test('surface parenting resolves level, building, site and host coordinates', () => {
  const site = SiteNode.parse({ id: 'site_parent' })
  const building = BuildingNode.parse({
    id: 'building_parent',
    parentId: site.id,
    position: [10, 0, 0],
  })
  const level = LevelNode.parse({ id: 'level_parent', parentId: building.id })
  const slab = SlabNode.parse({
    id: 'slab_parent',
    parentId: level.id,
    elevation: 0.5,
    polygon: [
      [0, 0],
      [5, 0],
      [5, 5],
      [0, 5],
    ],
  })
  const shelf = ShelfNode.parse({ parentId: level.id })
  const nodes = Object.fromEntries([site, building, level, slab].map((node) => [node.id, node]))
  for (const parent of ['level', 'building', 'site', 'host'] as const) {
    const restore = nodeRegistry._snapshot()
    registerNode({
      kind: 'shelf',
      schema: ShelfNode,
      schemaVersion: 1,
      category: 'furnish',
      defaults: () => ({}),
      capabilities: {},
      geometry: () => new Group(),
      ...(parent !== 'host' && { floorplanScope: parent }),
    } as never)
    const placed = placeNode(
      shelf,
      {
        goesOn: [{ facing: 'up', takes: 'load', carries: false }],
        pose: 'vertical',
        ...(parent === 'level' && { parent }),
      },
      {
        point: [1, 0.5, 2],
        parentId: level.id,
        host: slab,
        feature: 'top',
        gridStep: 0,
        view: '3d',
      },
      nodes,
    )
    expect(placed.valid).toBe(true)
    expect(placed.node.parentId).toBe(
      parent === 'host' ? level.id : { level, building, site }[parent].id,
    )
    expect((placed.node as ShelfNode).position).toEqual([parent === 'site' ? 11 : 1, 0.5, 2])
    restore()
  }
})

test.each(['2d', '3d'] as const)(
  'floor placement keeps magnetic guides and surface coordinates in %s',
  (view) => {
    const { level } = seed()
    const slab = SlabNode.parse({
      parentId: level.id,
      elevation: 0.5,
      polygon: [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ],
    })
    const shelf = ShelfNode.parse({ parentId: level.id })
    const nodes = { ...useScene.getState().nodes, [slab.id]: slab }
    const definition: PlacedDefinition = {
      goesOn: [{ facing: 'up', takes: 'load', carries: false }],
      pose: 'vertical',
      parent: 'level',
    }
    const input = {
      point: [2.023, 0.5, 2] as [number, number, number],
      parentId: level.id,
      host: slab,
      feature: 'top',
      gridStep: 1,
      view,
      alignment: {
        candidates: [{ nodeId: 'shelf_neighbor', kind: 'center' as const, x: 2.04, z: 20 }],
        magnetic: true,
      },
    }
    const snapped = placeNode(shelf, definition, input, nodes)
    expect((snapped.node as ShelfNode).position[0]).toBeCloseTo(2.04)
    expect((snapped.node as ShelfNode).surfaceBinding?.u).toBeCloseTo(2.04)
    expect(snapped.guides?.length).toBeGreaterThan(0)
    const free = placeNode(shelf, definition, { ...input, alt: true }, nodes)
    expect((free.node as ShelfNode).position[0]).toBeCloseTo(2.023)
    expect(free.guides).toEqual([])
  },
)

test('surface move frames do not notify geometry override subscribers while binding coordinates change', () => {
  const { level } = seed()
  const slab = SlabNode.parse({
    parentId: level.id,
    elevation: 0.4,
    polygon: [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ],
  })
  const shelf = ShelfNode.parse({
    parentId: level.id,
    surfaceBinding: { target: slab.id, feature: 'top', u: 1, v: 1, pose: 'vertical' },
  })
  useScene.getState().createNodes([
    { node: slab, parentId: level.id },
    { node: shelf, parentId: level.id },
  ])
  const controller = createPlacementFamilyGesture({
    node: shelf,
    definition: {
      goesOn: [{ facing: 'up', takes: 'load', carries: false }],
      pose: 'vertical',
      parent: 'level',
    },
    moving: true,
  })
  const running = controller.start()
  let overrides = 0
  const stop = useLiveNodeOverrides.subscribe(() => overrides++)
  try {
    for (let i = 0; i < 30; i++)
      running.preview({
        parentId: level.id,
        host: slab,
        feature: 'top',
        point: [1 + i / 10, 0.4, 1],
        gridStep: 0,
        alt: true,
        view: '3d',
      })
    // It is told once what it is on.
    expect(overrides).toBe(1)
  } finally {
    stop()
    running.cancel()
  }
})

test('a declared mounting surface rejects incompatible placement even if family supports it', () => {
  const { element, level, slab, a } = seed()
  for (const required of ['side', 'down'] as const) {
    const definition: PlacedDefinition = {
      goesOn: () => [{ facing: required, takes: 'fixing' }],
    }
    for (const host of [undefined, slab, ...(required === 'down' ? [a] : [])])
      expect(
        placeNode(
          element,
          definition,
          { host, parentId: level.id, point: [2, 0, 2], gridStep: 0, view: '3d' },
          useScene.getState().nodes,
        ).valid,
      ).toBe(false)
  }
})

for (const view of ['2d', '3d'] as const)
  for (const magnetic of [false, true])
    test(`hosted opening ${view}: only lines mode attracts a nearby sibling`, () => {
      const { a, window, level } = seed()
      const sibling = {
        ...window,
        id: 'window_neighbor',
        position: [2.53, 2.5, 0],
      } as typeof window
      const host = { ...a, children: [sibling.id] }
      const nodes = { ...useScene.getState().nodes, [host.id]: host, [sibling.id]: sibling }
      const proposal = placeNode(
        window,
        opening,
        {
          point: [2.51, 1.25, 0.12],
          parentId: level.id,
          host,
          feature: 'a',
          view,
          gridStep: magnetic ? 0 : 0.5,
          alignment: { candidates: [], magnetic },
        },
        nodes,
      )
      const position = (proposal.node as typeof window).position
      expect(position[0]).toBeCloseTo(magnetic ? 2.53 : 2.5)
      expect(position[2]).toBe(0)
    })

for (const view of ['2d', '3d'] as const)
  test(`a bottom-anchored opening uses its half-height for a refused cursor preview (${view})`, () => {
    const node = WindowNode.parse({ height: 2.4, position: [0, 3.7, 0] })
    const proposal = placeNode(
      node,
      { goesOn: [{ facing: 'side', takes: 'passage' }] },
      {
        point: [2, 0.6, 4],
        parentId: null,
        gridStep: 0.5,
        view,
      },
      {},
    )
    expect(proposal.valid).toBe(false)
    expect((proposal.node as WindowNode).position[1]).toBeCloseTo(1.8, 6)
  })
