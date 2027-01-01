import { expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  buildFloorplanContext,
  clearSceneHistory,
  createTerrainField,
  emitter,
  encodeTerrainField,
  groundHeightAt,
  LevelNode,
  nodeRegistry,
  RoofNode,
  SiteNode,
  sceneRegistry,
  snapPointToGrid,
  TreeNode,
  useScene,
} from '@pascal-app/core'
import { AGENT_OPERATIONS } from '@pascal-app/core/agent-operations'
import {
  DrawingFamilyTool,
  getPlacementSurface,
  isGridSnapActive,
  PlacementFamilyTool,
  useDrawingFamilyPreview,
  useEditor,
  usePlacementPreview,
} from '@pascal-app/editor'
import { NodeRenderer, useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { type Object3D, PerspectiveCamera, Ray, Vector3 } from 'three'
import { EDITOR_GRID_INPUT_NAME, Grid } from '../../../editor/src/components/editor/grid'
import { SiteGroundTarget as GardenToolTarget } from '../../../editor/src/components/tools/families/stroke-tool'
import * as drawingFamily from '../../../editor/src/lib/drawing-family'
import { siteGroundPoint as lawnPointerPoint } from '../../../editor/src/lib/site-ground-pointer'
import TreeGroundSystem from '../tree/system'
import { installMountedScene, mount, SceneSystems, settle } from './harness'
import { click, pressDown } from './press-click'

installMountedScene()
for (const transformed of [false, true])
  for (const kind of ['tree', 'rock', 'hedge', 'planting'] as const)
    for (const terrain of [false, true])
      for (const route of ['canvas', 'mesh', 'plan'] as const)
        test(`${transformed ? 'posed' : 'identity'} ${kind} ${route}: ${terrain ? 'hillside' : 'flat Site'} clicks use their own surface point and grid height`, async () => {
          const field = createTerrainField({
            origin: [0, 0],
            cols: 33,
            rows: 33,
            spacing: 1,
            step: 0.01,
          })
          for (let row = 0; row < field.rows; row++)
            for (let col = 0; col < field.cols; col++)
              field.heights[row * field.cols + col] = col * 50
          const siteFrame = BuildingNode.parse({
            position: [20, 3, 40],
            rotation: [0, Math.PI / 2, 0],
          })
          const site = SiteNode.parse({
            parentId: transformed ? siteFrame.id : null,
            terrain: terrain ? encodeTerrainField(field) : undefined,
          })
          const world = ([x, y, z]: number[]): [number, number, number] =>
            transformed ? [20 + z!, 3 + y!, 40 - x!] : [x!, y!, z!]
          const building = BuildingNode.parse({ parentId: site.id, position: [0, 8, 0] })
          const level = LevelNode.parse({ parentId: building.id })
          useScene
            .getState()
            .setScene(
              Object.fromEntries(
                [...(transformed ? [siteFrame] : []), site, building, level].map((n) => [n.id, n]),
              ),
              [transformed ? siteFrame.id : site.id],
            )
          useViewer
            .getState()
            .setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
          useEditor.setState({ mode: 'build', tool: kind, viewLayouts: {}, toolDefaults: {} })
          useEditor.getState().setSnappingMode('item', 'off')
          useEditor.getState().setSnappingMode('structural', 'off')
          useEditor.getState().setSnappingMode('polygon', 'off')
          useEditor.getState().setContinuation('point', 'repeat')
          useEditor.getState().setViewMode(route === 'plan' ? '2d' : '3d')
          const drawing = kind === 'hedge' || kind === 'planting'
          const renderer = await mount(
            <>
              <Grid />
              {drawing ? (
                <DrawingFamilyTool headless={route === 'plan'} />
              ) : (
                <PlacementFamilyTool />
              )}
            </>,
          )
          const event = (x: number, z: number) => {
            const y = groundHeightAt(site, x, z, useScene.getState().nodes)
            if (route === 'plan')
              return {
                position: world([x, 8, z]),
                localPosition: [x, 0, z],
                nativeEvent: {},
              } as never
            if (route === 'mesh')
              return {
                node: site,
                position: world([x, y, z]),
                localPosition: [x, y, z],
                nativeEvent: {
                  ray: new Ray(
                    new Vector3(...world([x - 10, y + 10, z])),
                    new Vector3(...(transformed ? [0, -1, -1] : [1, -1, 0])),
                  ),
                },
                stopPropagation() {},
              } as never
            return {
              position: world([x - (8 - y), 8, z]),
              localPosition: [x - (8 - y), 0, z],
              localFrameId: level.id,
              localRay: { origin: [x - 10, y + 10 - 8, z], direction: [1, -1, 0] },
              nativeEvent: {},
            } as never
          }
          const checkSurface = async (x: number, z: number) => {
            const surface = getPlacementSurface()
            expect(surface).not.toBeNull()
            const expected = world([x, groundHeightAt(site, x, z, useScene.getState().nodes), z])
            expect(surface!.point.x).toBeCloseTo(expected[0], 5)
            expect(surface!.point.z).toBeCloseTo(expected[2], 5)
            expect(surface!.point.y).toBeCloseTo(expected[1], 5)
            await renderer.advanceFrames(1, 0.016)
            const grid = renderer.scene.findAll(
              (entry) => entry.instance?.name === EDITOR_GRID_INPUT_NAME,
            )[0]!.instance as Object3D
            expect(grid.position.y).toBeCloseTo(expected[1] + 0.001, 5)
            expect(new Vector3(0, 0, 1).applyQuaternion(grid.quaternion).y).toBeCloseTo(1, 5)
          }
          let writes = 0
          const stop = useScene.subscribe(() => writes++)
          await act(async () =>
            emitter.emit(route === 'mesh' ? 'node:move' : 'grid:move', event(2, 4)),
          )
          await checkSurface(2, 4)
          expect(writes).toBe(0)
          stop()
          for (const context of ['item', 'structural', 'polygon'] as const)
            useEditor.getState().setSnappingMode(context, 'grid')
          useEditor.setState({ gridSnapStep: 1 })
          await act(async () =>
            emitter.emit(route === 'mesh' ? 'node:move' : 'grid:move', event(2.24, 4.24)),
          )
          await checkSurface(2, 4)
          for (const context of ['item', 'structural', 'polygon'] as const)
            useEditor.getState().setSnappingMode(context, 'off')
          for (const [x, z] of [
            [6, 4],
            [10, 4],
            [10, 8],
          ] as const) {
            await act(async () =>
              click(route === 'mesh' ? 'node:click' : 'grid:click', event(x, z)),
            )
            if (drawing) {
              const point = useDrawingFamilyPreview.getState().preview!.points.at(-1)!
              expect(point[0]).toBeCloseTo(x, 5)
              expect(point[2]).toBeCloseTo(z, 5)
              if (kind === 'planting' && x === 6)
                expect(point[1]).toBeCloseTo(
                  groundHeightAt(site, x, z, useScene.getState().nodes),
                  5,
                )
              await checkSurface(x, z)
            } else {
              const placed = Object.values(useScene.getState().nodes)
                .filter((n) => n.type === kind)
                .at(-1)! as AnyNode & { position?: number[]; polygon?: number[][] }
              expect(placed.parentId).toBe(site.id)
              const at =
                placed.position ??
                placed.polygon!.reduce(
                  (s, p) => [
                    s[0]! + p[0]! / placed.polygon!.length,
                    0,
                    s[2]! + p[1]! / placed.polygon!.length,
                  ],
                  [0, 0, 0],
                )
              expect(at[0]).toBeCloseTo(x, 5)
              expect(at[1]).toBeCloseTo(0, 5)
              expect(at[2]).toBeCloseTo(z, 5)
              await act(async () =>
                emitter.emit(route === 'mesh' ? 'node:move' : 'grid:move', event(x, z)),
              )
              await checkSurface(x, z)
            }
          }
          if (drawing) {
            await act(async () => {
              const key = new Event('keydown')
              Object.defineProperty(key, 'key', { value: 'Enter' })
              window.dispatchEvent(key)
            })
            const placed = Object.values(useScene.getState().nodes).find(
              (n) => n.type === kind,
            ) as AnyNode & { path?: number[][]; outline?: number[][] }
            expect(placed.parentId).toBe(site.id)
            expect(placed.path ?? placed.outline).toEqual([
              [6, 4],
              [10, 4],
              [10, 8],
            ])
          }
          await renderer.unmount()
          expect(getPlacementSurface()).toBeNull()
        })

for (const kind of ['tree', 'rock'] as const)
  for (const order of [
    'node-first',
    'grid-first',
    'grid-completed-first',
    'grid-empty-first',
  ] as const)
    for (const obstruction of [false, true])
      if (order !== 'grid-empty-first' || !obstruction)
        test(`Site first hit: ${kind} ${order}, ${obstruction ? 'roof refuses' : 'ground lands'} once`, async () => {
          const site = SiteNode.parse({})
          const building = BuildingNode.parse({ parentId: site.id })
          const level = LevelNode.parse({ parentId: building.id })
          const roof = RoofNode.parse({ parentId: level.id })
          useScene
            .getState()
            .setScene(Object.fromEntries([site, building, level, roof].map((n) => [n.id, n])), [
              site.id,
            ])
          useViewer
            .getState()
            .setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
          useEditor.setState({ mode: 'build', tool: kind, viewLayouts: {}, toolDefaults: {} })
          useEditor.getState().setViewMode('3d')
          useEditor.getState().setSnappingMode('structural', 'off')
          useEditor.getState().setContinuation('point', 'repeat')
          const renderer = await mount(<PlacementFamilyTool />)
          const position: [number, number, number] = [
            2,
            obstruction ? 6 : groundHeightAt(site, 2, 4, useScene.getState().nodes),
            4,
          ]
          const dispatch = async (action: 'move' | 'click') => {
            const native = {}
            const mesh = {
              node: obstruction ? roof : site,
              position,
              normal: [0, 1, 0],
              nativeEvent: {
                nativeEvent: native,
                ray: new Ray(new Vector3(2, 12, 4), new Vector3(0, -1, 0)),
              },
              stopPropagation() {},
            }
            const grid = {
              position,
              localPosition: position,
              localRay: { origin: [2, 12, 4], direction: [0, -1, 0] },
              surfaceHit: order === 'grid-empty-first' ? undefined : { hostId: mesh.node.id },
              surfaceNormal: [0, 1, 0],
              nativeEvent: native,
            }
            await act(async () => {
              if (action === 'click') pressDown()
              if (order === 'node-first') emitter.emit(`node:${action}`, mesh as never)
              emitter.emit(`grid:${action}`, grid as never)
              if (
                order === 'grid-completed-first' ||
                (order === 'grid-empty-first' && action === 'click')
              )
                await Promise.resolve()
              if (order !== 'node-first') emitter.emit(`node:${action}`, mesh as never)
            })
          }
          let updates = 0
          const stop = usePlacementPreview.subscribe((state, previous) => {
            if (state.node && state.node !== previous.node) updates++
          })
          await dispatch('move')
          expect(updates).toBe(1)
          stop()
          const preview = usePlacementPreview.getState()
          expect(preview.valid).toBe(!obstruction)
          if (obstruction) {
            expect(preview.reason).toBe('This can’t be placed on this surface.')
            expect(preview.reasonAt).toEqual(position)
            expect((preview.node as AnyNode & { position: number[] }).position).toEqual(position)
            if (kind === 'rock') {
              const polygon = (preview.node as AnyNode & { polygon: number[][] }).polygon
              for (const axis of [0, 1])
                expect(
                  polygon.reduce((sum, point) => sum + point[axis]! / polygon.length, 0),
                ).toBeCloseTo(0, 5)
            }
          } else expect(getPlacementSurface()!.point.y).toBeCloseTo(position[1])
          await dispatch('click')
          expect(
            Object.values(useScene.getState().nodes).filter((n) => n.type === kind),
          ).toHaveLength(obstruction ? 0 : 1)
          await renderer.unmount()
        })

for (const terrain of [false, true])
  test(`lawn: ${terrain ? 'hillside' : 'flat'} ground input and grid ignore the selected floor`, async () => {
    const field = createTerrainField({ origin: [0, 0], cols: 33, rows: 33, spacing: 1, step: 0.01 })
    for (let row = 0; row < field.rows; row++)
      for (let col = 0; col < field.cols; col++) field.heights[row * field.cols + col] = col * 50
    const site = SiteNode.parse({ terrain: terrain ? encodeTerrainField(field) : undefined })
    const building = BuildingNode.parse({ parentId: site.id, position: [0, 8, 0] })
    const level = LevelNode.parse({ parentId: building.id })
    useScene
      .getState()
      .setScene(Object.fromEntries([site, building, level].map((n) => [n.id, n])), [site.id])
    useViewer
      .getState()
      .setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
    useEditor.setState({
      mode: 'build',
      tool: 'lawn',
      viewLayouts: {},
      toolDefaults: {},
      gridSnapStep: 1,
    })
    useEditor.getState().setViewMode('3d')
    useEditor.getState().setSnappingMode('structural', 'grid')
    const ground = {
      heightAt: (x: number, z: number) => groundHeightAt(site, x, z, useScene.getState().nodes),
    }
    const points: [number, number][] = []
    const preview = (hover: [number, number] | null) => (
      <>
        <Grid />
        <GardenToolTarget at={hover} ground={ground} />
      </>
    )
    const renderer = await mount(preview(null))
    let writes = 0
    const stop = useScene.subscribe(() => writes++)
    for (const [x, z] of [
      [2.24, 4.24],
      [6.24, 4.24],
      [6.24, 8.24],
    ]) {
      const y = ground.heightAt(x!, z!)
      const camera = new PerspectiveCamera(45, 1, 0.1, 100)
      camera.position.set(x! - 10, y + 10, z!)
      camera.lookAt(x!, y, z!)
      camera.updateMatrixWorld()
      const point = lawnPointerPoint(
        { clientX: 50, clientY: 50 },
        camera,
        { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) },
        site,
      )!
      expect(point[0]).toBeCloseTo(x!, 5)
      expect(point[1]).toBeCloseTo(z!, 5)
      const snapped: [number, number] = isGridSnapActive()
        ? [...snapPointToGrid(point, useEditor.getState().gridSnapStep)]
        : point
      await renderer.update(preview(snapped))
      expect(getPlacementSurface()!.point.toArray()).toEqual([
        snapped[0],
        ground.heightAt(...snapped),
        snapped[1],
      ])
      await renderer.advanceFrames(1, 0.016)
      const grid = renderer.scene.findAll(
        (entry) => entry.instance?.name === EDITOR_GRID_INPUT_NAME,
      )[0]!.instance as Object3D
      expect(grid.position.y).toBeCloseTo(ground.heightAt(...snapped) + 0.001, 5)
      points.push(snapped)
    }
    expect(writes).toBe(0)
    stop()
    expect(points).toEqual([
      [2, 4],
      [6, 4],
      [6, 8],
    ])
    await renderer.update(preview(null))
    expect(getPlacementSurface()).toBeNull()
    await renderer.unmount()
  })

test('no area drafts an outline its kind cannot build: a point, a line, corners in a row, crossed sides', () => {
  const site = SiteNode.parse({})
  const building = BuildingNode.parse({ parentId: site.id })
  const level = LevelNode.parse({ parentId: building.id })
  const scene = Object.fromEntries([site, building, level].map((n) => [n.id, n]))
  const drawn: string[] = []
  for (const [kind, definition] of nodeRegistry.entries()) {
    const family = definition.placement
    if (family?.family !== 'draw-area' || !definition.floorplan) continue
    useScene.getState().setScene(scene, [site.id])
    const parentId = definition.floorplanScope === 'site' ? site.id : level.id
    const node = definition.schema.parse({
      ...definition.defaults(),
      id: `${kind}_draft`,
      type: kind,
      parentId,
    }) as AnyNode
    const build = () => {
      const drafts = [...useScene.document.transient.entries()].flatMap(
        ([, preview]) => preview.draftNodes ?? [],
      )
      const nodes = {
        ...useScene.getState().nodes,
        ...Object.fromEntries(drafts.map((draft) => [draft.id, draft])),
      }
      for (const draft of drafts)
        nodeRegistry
          .forNode(draft)
          ?.floorplan?.(draft as never, buildFloorplanContext(draft, nodes, {} as never) as never)
      return drafts.length
    }
    const controller = drawingFamily.createDrawingFamilyController({
      node,
      definition: family,
      onPreview: () => {},
    })
    const at = (x: number, z: number) => ({
      point: [x, 0, z] as [number, number, number],
      gridStep: 0,
      angleSnap: false,
    })
    try {
      controller.move(at(0, 0))
      expect([kind, build()]).toEqual([kind, 0])
      controller.click(at(0, 0))
      controller.move(at(3, 0))
      expect([kind, build()]).toEqual([kind, 0])
      controller.click(at(3, 0))
      controller.move(at(5, 0))
      expect([kind, build()]).toEqual([kind, 0])
      controller.move(at(3, 3))
      expect([kind, build() > 0]).toEqual([kind, true])
      controller.click(at(3, 3))
      controller.move(at(1, -2))
      build()
      drawn.push(kind)
    } finally {
      controller.cancel()
    }
  }
  expect(drawn).toEqual(expect.arrayContaining(['lawn', 'planting', 'slab', 'ceiling']))
})

test('drawing preview without a cursor clears its ground grid', async () => {
  const site = SiteNode.parse({})
  const building = BuildingNode.parse({ parentId: site.id })
  const level = LevelNode.parse({ parentId: building.id })
  useScene
    .getState()
    .setScene(Object.fromEntries([site, building, level].map((n) => [n.id, n])), [site.id])
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useEditor.setState({ mode: 'build', tool: 'planting', viewLayouts: {}, toolDefaults: {} })
  useEditor.getState().setViewMode('3d')
  const original = drawingFamily.createDrawingFamilyController
  let show: Parameters<typeof original>[0]['onPreview'] = () => {
    throw new Error('Missing drawing preview')
  }
  const controller = spyOn(drawingFamily, 'createDrawingFamilyController').mockImplementation(
    (args) => {
      show = args.onPreview
      return original(args)
    },
  )
  try {
    const renderer = await mount(<DrawingFamilyTool />)
    await act(async () =>
      emitter.emit('grid:move', { position: [2, 0, 4], localPosition: [2, 0, 4] } as never),
    )
    expect(getPlacementSurface()).not.toBeNull()
    await act(async () => show({ ...useDrawingFamilyPreview.getState().preview!, cursor: null }))
    expect(getPlacementSurface()).toBeNull()
    await renderer.unmount()
  } finally {
    controller.mockRestore()
  }
})

for (const route of ['group', 'agent'] as const)
  test(`tree ${route === 'group' ? 'group batch' : route} move re-samples rendered ground on commit, undo and redo`, async () => {
    const field = createTerrainField({ origin: [0, 0], cols: 33, rows: 33, spacing: 1, step: 0.01 })
    for (let row = 0; row < field.rows; row++)
      for (let col = 0; col < field.cols; col++) field.heights[row * field.cols + col] = col * 50
    const site = SiteNode.parse({ terrain: encodeTerrainField(field) })
    const trees = [2, 4].map((x) => TreeNode.parse({ parentId: site.id, position: [x, 0, 4] }))
    useScene
      .getState()
      .setScene(Object.fromEntries([site, ...trees].map((n) => [n.id, n])), [site.id])
    useEditor.setState({ mode: 'select', tool: null, phase: 'structure', viewLayouts: {} })
    useEditor.getState().setViewMode('3d')
    useEditor.getState().setSnappingMode('item', 'off')
    useViewer
      .getState()
      .setSelection({ buildingId: null, levelId: null, selectedIds: trees.map((n) => n.id) })
    const rendered = await mount(
      <>
        {trees.map((tree) => (
          <NodeRenderer key={tree.id} nodeId={tree.id} />
        ))}
        <TreeGroundSystem />
        <SceneSystems />
      </>,
    )
    await settle(rendered)
    clearSceneHistory()
    const check = (delta: number) => {
      for (const [i, tree] of trees.entries()) {
        const x = tree.position[0] + (route === 'group' || i === 0 ? delta : 0)
        const expected = new Vector3(x, groundHeightAt(site, x, 4, useScene.getState().nodes), 4)
        const base = sceneRegistry.nodes
          .get(tree.id)!
          .getObjectByName('tree-near')!
          .getWorldPosition(new Vector3())
        expect(base.distanceTo(expected)).toBeLessThan(0.01)
      }
    }
    check(0)
    if (route === 'agent') {
      const outcome = AGENT_OPERATIONS.move_node(
        useScene.getState().nodes,
        { id: trees[0]!.id, by: [10, 0] },
        { activeLevelId: null },
      )
      await act(async () => useScene.getState().applyNodeChanges(outcome.changes!))
    } else {
      await act(async () =>
        useScene.getState().updateNodes(
          trees.map((tree) => ({
            id: tree.id,
            data: { position: [tree.position[0] + 10, 0, 4] },
          })),
        ),
      )
    }
    await settle(rendered)
    check(10)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await act(async () => useScene.temporal.getState().undo())
    await settle(rendered)
    check(0)
    await act(async () => useScene.temporal.getState().redo())
    await settle(rendered)
    check(10)
    await rendered.unmount()
  })
