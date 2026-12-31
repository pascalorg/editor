import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  DoorNode,
  initSpatialGridSync,
  LevelNode,
  nodeRegistry,
  registerNode,
  SlabNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { NodeChildren, useViewer } from '@pascal-app/viewer'
import { FrontSide, type Material, Matrix4, Raycaster, Vector3 } from 'three'
import { ceilingPaint } from '../ceiling/paint'
import { renderPlugin } from '../render'
import { mountCompiler } from './compiled-scene'
import { installMountedScene } from './harness'

// Round openings, slatted louvers, vaults and welded storeys as the document compiler draws them:
// from stored nodes, through each kind's own definition, to the parts and pages on screen.

installMountedScene()
globalThis.cancelAnimationFrame ??= () => {}
let view: Awaited<ReturnType<typeof mountCompiler>> | undefined
let restore = () => {}
let stopGrid = () => {}
afterEach(async () => {
  await view?.renderer.unmount()
  view = undefined
  stopGrid()
  restore()
})

const level = LevelNode.parse({ id: 'level_shapes', level: 0, height: 3 })

async function draw(nodes: AnyNode[], ids: string[], roots: string[] = [level.id]) {
  restore = nodeRegistry._snapshot()
  for (const definition of renderPlugin.nodes!)
    if (['wall', 'door', 'window', 'ceiling', 'slab', 'level'].includes(definition.kind))
      registerNode(definition)
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>,
    rootNodeIds: roots as AnyNodeId[],
    materials: {},
  })
  useViewer.setState({ wallMode: 'up', textures: true, shading: 'rendered' })
  stopGrid = initSpatialGridSync()
  view = await mountCompiler(<NodeChildren ids={ids} />)
  await view.settle()
  return view
}
const slots = (id: string) =>
  [...(view!.engine.compiler.identity.nodes.get(id) ?? [])].map(
    (key) => view!.engine.compiler.identity.slots.get(key)!.primitive,
  )
const parts = (id: string): PlainMeshPart[] => slots(id).map(({ part }) => part)
/** The nodes a ray along the wall's normal meets at (x, y). */
const through = (x: number, y: number) =>
  new Set(
    view!.engine.compiler
      .pick(new Raycaster(new Vector3(x, y, 5), new Vector3(0, 0, -1)))
      .map(({ object }) => object.userData.nodeId as string),
  )
/** A part's vertices in the frame of its node. */
function points(part: PlainMeshPart) {
  const matrix = new Matrix4()
  if (part.localMatrix) matrix.fromArray(part.localMatrix)
  return Array.from({ length: part.positions.length / 3 }, (_, i) =>
    new Vector3().fromArray(part.positions, i * 3).applyMatrix4(matrix),
  )
}

const wall = (children: AnyNode[], id = 'wall_shapes') =>
  WallNode.parse({
    id,
    parentId: level.id,
    start: [0, 0],
    end: [10, 0],
    height: 3,
    thickness: 0.2,
    children: children.map((child) => child.id),
  })
const hosted = { parentId: 'wall_shapes', wallId: 'wall_shapes' }

test('a round door and window cut their wall to the round and fill it', async () => {
  const door = DoorNode.parse({
    id: 'door_round',
    ...hosted,
    openingShape: 'circle',
    handleSide: 'center',
    position: [2, 1.1, 0],
    width: 2,
    height: 2,
  })
  const windows = (['fixed', 'casement', 'awning', 'tilt-turn', 'louver'] as const).map((type, i) =>
    WindowNode.parse({
      id: `window_${type}`,
      ...hosted,
      windowType: type,
      openingShape: 'circle',
      sill: false,
      position: [4 + i * 1.2, 1.5, 0],
      width: 1,
      height: 1,
    }),
  )
  const openings = [door, ...windows]
  await draw([level, wall(openings), ...openings], ['wall_shapes'])
  for (const opening of openings) {
    const [x, y] = opening.position
    const a = opening.width / 2
    // Inside the box, outside the round, there is wall; inside the round there is none.
    for (const [dx, dy] of [
      [0.9, 0.9],
      [-0.9, 0.9],
      [0.9, -0.9],
      [-0.9, -0.9],
    ])
      expect(through(x + dx! * a, y + dy! * a)).toContain('wall_shapes')
    for (const [dx, dy] of [
      [0, 0],
      [0.68, 0.68],
      [-0.68, -0.68],
    ]) {
      const met = through(x + dx! * a, y + dy! * a)
      expect(met).not.toContain('wall_shapes')
      expect(met).toContain(opening.id)
    }
    // Nothing of a leaf, a sash or a frame stands outside the round it was cut for.
    for (const part of parts(opening.id)) {
      if (/handle|knob|hinge|casing/.test(`${part.partId}${part.name ?? ''}`)) continue
      for (const { x: px, y: py } of points(part))
        expect((px / a) ** 2 + (py / a) ** 2).toBeLessThan(1.01)
    }
  }
  expect(parts(door.id).length).toBeGreaterThan(1)
})

test('a slatted louver is slats in a frame: no glass, one slot, and no sky between them', async () => {
  const louver = WindowNode.parse({
    id: 'window_louver',
    ...hosted,
    windowType: 'louver',
    sill: false,
    position: [3, 1.5, 0],
    width: 1,
    height: 1.6,
  })
  await draw([level, wall([louver]), louver], ['wall_shapes'])
  const drawn = slots(louver.id)
  expect(new Set(drawn.map(({ part }) => part.materialSlot))).toEqual(new Set(['frame']))
  for (let y = 0.8; y < 2.2; y += 0.013) expect(through(3.1, y)).toContain(louver.id)
})

const vaulted = (extra: Partial<CeilingNode> = {}) =>
  CeilingNode.parse({
    id: 'ceiling_vault',
    parentId: level.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 6],
      [0, 6],
    ],
    height: 3,
    vault: { kind: 'barrel', drop: 0.8, ribs: { spacing: 1.2, width: 0.12, depth: 0.1 } },
    ...extra,
  })

test('a barrel vault is drawn curved, and its ribs wear their own finish', async () => {
  const ceiling = vaulted()
  await draw([level, ceiling], [ceiling.id])
  const drawn = slots(ceiling.id)
  const underside = drawn.find(({ part }) => part.metadata?.paintRole === 'surface')!
  const ribs = drawn.find(({ part }) => part.metadata?.paintRole === 'ribs')!
  const heights = points(underside.part).map(({ y }) => y)
  // The crown is where the flat ceiling was; the springing hangs `drop` under it.
  expect(Math.max(...heights) - Math.min(...heights)).toBeCloseTo(0.8, 1)
  expect(ribs.part.positions.length).toBeGreaterThan(0)
  const material = ribs.material as Material
  expect(material).not.toBe(underside.material as Material)
  expect(material.side).toBe(FrontSide)

  const frame = view!.engine.compiler.standIns.get(ceiling.id)!
  const preview = (materialPreset?: string) =>
    ceilingPaint.applyPreview!({
      node: ceiling,
      role: 'ribs',
      material: undefined,
      materialPreset,
      root: frame,
    } as never)
  const shown = () => slots(ceiling.id).find(({ part }) => part.metadata?.paintRole === 'ribs')!
  const asked = spyOn(view!.engine.compiler, 'previewMaterials')
  const wearing = (materialPreset?: string) => {
    preview(materialPreset)!()
    const [, choose] = asked.mock.lastCall!
    return drawn.flatMap(({ part }) => {
      const material = (choose as (part: PlainMeshPart) => Material | null)(part)
      return material ? [[part.metadata?.paintRole, material] as const] : []
    })
  }
  // The brush shows on the ribs alone, and the eraser shows the finish they go back to.
  expect(wearing('library:preset-charcoal')).toEqual([['ribs', expect.anything()]])
  expect(wearing('library:preset-charcoal')[0]![1]).not.toBe(material)
  expect(wearing()).toEqual([['ribs', material]])
  asked.mockRestore()
  expect(shown().material).toBe(ribs.material)

  useScene.getState().updateNode(ceiling.id, { slots: { ribs: 'library:preset-charcoal' } })
  await view!.settle()
  expect(shown().material).not.toBe(ribs.material)
})

test('a wall rises to meet the one above over a void, and stops under its floor elsewhere', async () => {
  const upper = LevelNode.parse({ id: 'level_upper', level: 1, height: 3 })
  const lower = wall([], 'wall_lower')
  const above = WallNode.parse({
    id: 'wall_above',
    parentId: upper.id,
    start: [0, 0],
    end: [10, 0],
    thickness: 0.2,
  })
  const floor = (to: number) => [
    [0, -3],
    [to, -3],
    [to, 3],
    [0, 3],
  ]
  const slab = SlabNode.parse({
    id: 'slab_upper',
    parentId: upper.id,
    polygon: floor(5),
    thickness: 0.3,
    elevation: 0,
  })
  const building = BuildingNode.parse({ id: 'building_weld', children: [level.id, upper.id] })
  const { height: _, ...storey } = lower
  await draw(
    [
      building,
      { ...level, parentId: building.id, children: [lower.id] },
      { ...upper, parentId: building.id, children: [above.id, slab.id] },
      storey as WallNode,
      above,
      slab,
    ],
    [lower.id, above.id],
    [building.id],
  )
  /** Where the lower wall fills the last 30 cm under the storey's plane. */
  const rises = () => {
    expect([1, 6.5, 9].every((x) => through(x, 2.68).has(lower.id))).toBe(true)
    return [1, 6.5, 9].map((x) => through(x, 2.72).has(lower.id) && through(x, 2.98).has(lower.id))
  }
  const edit = async (change: () => void) => {
    change()
    await view!.settle()
  }
  const scene = useScene.getState()
  expect(rises()).toEqual([false, true, true])

  // Nothing stands on the open stretch any more: the wall ends level, under the floor.
  await edit(() => scene.deleteNode(above.id))
  expect(rises()).toEqual([false, false, false])
  await edit(() => scene.createNode(above, upper.id))
  expect(rises()).toEqual([false, true, true])
  // The wall above slides off the lower one, then back.
  await edit(() => scene.updateNode(above.id, { start: [0, 2], end: [10, 2] }))
  expect(rises()).toEqual([false, false, false])
  await edit(() => scene.updateNode(above.id, { start: [0, 0], end: [10, 0] }))
  expect(rises()).toEqual([false, true, true])
  // The floor grows over part of the void.
  await edit(() => scene.updateNode(slab.id, { polygon: floor(8) as SlabNode['polygon'] }))
  expect(rises()).toEqual([false, false, true])
})
