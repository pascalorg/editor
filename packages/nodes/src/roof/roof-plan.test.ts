import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  createSceneApi,
  LevelNode,
  type PlacementEditPlan,
  placementEditChanges,
  placementEditSelection,
  type RoofFootprintTarget,
  RoofNode,
  type RoofSegmentNode,
  resolveRoomRoofFootprint,
  useScene,
  WallNode,
  writePlacementEditPlan,
  ZoneNode,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { planRoofFootprint, planRoofPlacement } from './roof-plan'

const originalDefaults = useEditor.getState().toolDefaults

afterEach(() => useEditor.setState({ toolDefaults: originalDefaults }))

function setup(thickness?: number) {
  const level = LevelNode.parse({ level: 0, height: 3 })
  const upper = LevelNode.parse({ level: 1, height: 3 })
  const polygon: Array<[number, number]> = [
    [0, 0],
    [4, 0],
    [4, 3],
    [0, 3],
  ]
  const walls = polygon.map((start, index) =>
    WallNode.parse({
      parentId: level.id,
      start,
      end: polygon[(index + 1) % polygon.length],
      height: 2.5,
      thickness,
    }),
  )
  level.children = walls.map((wall) => wall.id)
  const nodes = Object.fromEntries([level, upper, ...walls].map((node) => [node.id, node]))
  return { level, upper, nodes: nodes as Record<string, AnyNode> }
}

type P2 = [number, number]
/** What a plan creates and changes, as the one document change its commit applies. */
const changesOf = (plan: PlacementEditPlan) => {
  const { create: created, update: updated } = placementEditChanges(plan)
  return { created, updated }
}
const draw = (
  scene: { nodes: Record<string, AnyNode> },
  levelId: string,
  corner1: P2,
  corner2: P2,
  selected: string[] = [],
  turned = false,
) =>
  changesOf(
    planRoofPlacement(scene.nodes, levelId as LevelNode['id'], corner1, corner2, selected, turned),
  )
const overRoom = (
  scene: { nodes: Record<string, AnyNode> },
  levelId: string,
  target: RoofFootprintTarget,
) => changesOf(planRoofFootprint(scene.nodes, levelId as LevelNode['id'], target, false))

test('room creation follows walls and retains the computed initial Y', () => {
  const scene = setup()
  const { upper, nodes } = scene
  useEditor.getState().setToolDefaults('roof', { roofType: 'gable', support: { kind: 'level' } })
  const target = resolveRoomRoofFootprint(upper.id, nodes, [2, 1])!
  const { created } = overRoom(scene, upper.id, target)
  const roof = created.find(({ node }) => node.type === 'roof')!
  expect(roof.parentId).toBe(upper.id)
  expect(roof.node).toMatchObject({ support: { kind: 'walls' }, position: [2, -0.5, 1.5] })
})

test('free-drawn rectangles stay custom at Y zero even with following preset defaults', () => {
  const scene = setup()
  const { upper } = scene
  useEditor.getState().setToolDefaults('roof', { roofType: 'gable', support: { kind: 'walls' } })
  const { created } = draw(scene, upper.id, [0, 0], [4, 3])
  const roof = created.find(({ node }) => node.type === 'roof')?.node as RoofNode
  expect(roof).toMatchObject({ support: { kind: 'level' }, position: [2, 0, 1.5] })
})

test("room creation from the walls' own level still parents the roof to the level above", () => {
  const scene = setup()
  const { upper, nodes } = scene
  const level = Object.values(nodes).find((node) => node.type === 'level' && node.id !== upper.id)!
  const target = resolveRoomRoofFootprint(level.id as LevelNode['id'], nodes, [2, 1])!
  const { created } = overRoom(scene, level.id as LevelNode['id'], target)
  const roof = created.find(({ node }) => node.type === 'roof')!
  expect(roof.parentId).toBe(upper.id)
  expect(roof.node).toMatchObject({ support: { kind: 'walls' }, position: [2, -0.5, 1.5] })
})

test('room creation on the top floor puts the roof on a new Roof level, on the wall tops', () => {
  const scene = setup()
  const { upper, nodes } = scene
  delete nodes[upper.id]
  const level = Object.values(nodes).find((node) => node.type === 'level')!
  const target = resolveRoomRoofFootprint(level.id as LevelNode['id'], nodes, [2, 1])!
  const { created } = overRoom(scene, level.id as LevelNode['id'], target)
  const roofLevel = created.find(({ node }) => node.type === 'level')?.node as LevelNode
  const roof = created.find(({ node }) => node.type === 'roof')!
  expect(roofLevel).toMatchObject({ name: 'Roof', level: 1, metadata: { role: 'roof' } })
  expect(roof.parentId).toBe(roofLevel.id)
  // 2.5 m walls under a 3 m storey: the eave 0.5 m below the roof level's floor.
  expect(roof.node).toMatchObject({ support: { kind: 'walls' }, position: [2, -0.5, 1.5] })
})

// Lifted onto the roof level, a drawn rectangle stayed on that level's plane: walls taller or
// lower than their storey left it floating or buried, and it never followed their height.
test('a rectangle drawn on a walled storey goes on its roof level, standing on its walls', () => {
  const scene = setup()
  const { level, upper } = scene
  const { created, updated } = draw(scene, level.id, [0, 0], [4, 3])
  const roof = created.find(({ node }) => node.type === 'roof')!
  expect(roof.parentId).toBe(upper.id)
  // 2.5 m walls under a 3 m storey: the eave 0.5 m below the roof level's floor.
  expect(roof.node).toMatchObject({ support: { kind: 'walls' }, position: [2, -0.5, 1.5] })
  expect(updated).toEqual([{ id: upper.id, data: { metadata: { role: 'roof' }, name: 'Roof' } }])
})

// The owner's porch clause: a porch or portico on posts stays on its storey. Drawn by hand, any
// rectangle on a walled storey went to the roof level, a portico beside the house included.
test('a porch drawn against the house over posts stays on its storey', () => {
  const scene = setup()
  const { level, nodes } = scene
  const room = ZoneNode.parse({
    parentId: level.id,
    name: 'Room',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ],
  })
  nodes[room.id] = room
  nodes[level.id] = { ...level, children: [...level.children, room.id] }
  const { created, updated } = draw(scene, level.id, [4, 0.5], [6, 2.5])
  const roof = created.find(({ node }) => node.type === 'roof')!
  expect(roof.parentId).toBe(level.id)
  expect(roof.node).toMatchObject({ support: { kind: 'level' } })
  expect(updated).toEqual([])
})

test('drawing ghosts follow every selected roof form instead of a gable fallback', async () => {
  const { RoofSegmentNode, getActiveRoofHeight, RoofType } = await import('@pascal-app/core')
  const { buildRoofGhostGeometry } = await import('../roof-segment/placement-preview')
  const { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } = await import('three')
  const material = new MeshBasicMaterial({ side: DoubleSide })
  try {
    for (const type of RoofType.options) {
      const node = RoofSegmentNode.parse({
        roofType: type,
        width: 8,
        depth: 6,
        wallHeight: 0.5,
        pitch: 40,
      })
      const geometry = buildRoofGhostGeometry(node)
      try {
        geometry.computeBoundingBox()
        expect(geometry.boundingBox!.max.y).toBeCloseTo(0.5 + getActiveRoofHeight(node), 5)
        const mesh = new Mesh(geometry, material)
        mesh.updateMatrixWorld(true)
        const heightAt = (x: number, z: number) => {
          const ray = new Raycaster(new Vector3(x, 20, z), new Vector3(0, -1, 0))
          return ray.intersectObject(mesh)[0]?.point.y
        }
        const crown = heightAt(0, 0)!
        expect(Number.isFinite(crown)).toBe(true)
        if (type === 'flat') expect(heightAt(2, 1)).toBeCloseTo(0.5, 5)
        if (type === 'hip') expect(heightAt(3.9, 0)!).toBeLessThan(crown / 2)
        if (type === 'shed') expect(heightAt(0, -2.5)!).toBeGreaterThan(heightAt(0, 2.5)!)
        if (type === 'barrel') expect(heightAt(0, 1.5)!).toBeGreaterThan(0.5)
        if (type === 'conical') expect(heightAt(3.5, 0)!).toBeLessThan(crown / 2)
      } finally {
        geometry.dispose()
      }
    }
  } finally {
    material.dispose()
  }
})

// Standard trusses bear on the top plate: a raised heel is an explicit Wall Height, never a default.
test('a drawn roof bears on the top plate, and a raised heel stays a setting', () => {
  const scene = setup()
  const { level } = scene
  const { created } = draw(scene, level.id, [0, 0], [4, 3])
  const segment = created.find(({ node }) => node.type === 'roof-segment')?.node
  expect(segment).toMatchObject({ type: 'roof-segment', wallHeight: 0 })

  const raised = setup()
  useEditor.getState().setToolDefaults('roof', { roofType: 'gable', wallHeight: 0.45 })
  const raisedChanges = draw(raised, raised.level.id, [0, 0], [4, 3])
  const heeled = raisedChanges.created.find(({ node }) => node.type === 'roof-segment')?.node
  expect(heeled).toMatchObject({ type: 'roof-segment', wallHeight: 0.45 })
})

// A segment's ridge runs along its width (local x): a long-side ridge over a deep rectangle turns a quarter.
test('a drawn gable runs its ridge along the long side by default, and across it on request', () => {
  const ridgeOf = (corner2: P2, ridge: 'long' | 'short') => {
    const scene = setup()
    const { level } = scene
    const { created } = draw(scene, level.id, [0, 0], corner2, [], ridge === 'short')
    return created.find(({ node }) => node.type === 'roof-segment')?.node
  }
  expect(ridgeOf([2, 6], 'long')).toMatchObject({ width: 6, depth: 2, rotation: Math.PI / 2 })
  expect(ridgeOf([6, 2], 'long')).toMatchObject({ width: 6, depth: 2, rotation: 0 })
  expect(ridgeOf([2, 6], 'short')).toMatchObject({ width: 2, depth: 6, rotation: 0 })
})

const segmentOf = (created: Array<{ node: AnyNode }>) =>
  created.find(({ node }) => node.type === 'roof-segment')?.node as RoofSegmentNode | undefined

// Gable and heel walls 0.1 m thick on 0.18 m walls stood a ledge proud of the walls below.
test('a roof drawn or made over walls gives its gable and heel walls their thickness', () => {
  const drawn = setup(0.18)
  const drawnChanges = draw(drawn, drawn.level.id, [0, 0], [4, 3])
  expect(segmentOf(drawnChanges.created)?.wallThickness).toBeCloseTo(0.18)

  const room = setup(0.18)
  const target = resolveRoomRoofFootprint(room.level.id, room.nodes, [2, 1])!
  const roomChanges = overRoom(room, room.level.id, target)
  expect(segmentOf(roomChanges.created)?.wallThickness).toBeCloseTo(0.18)

  // Off the walls, a plane keeps the default.
  const porch = setup(0.18)
  const porchChanges = draw(porch, porch.level.id, [5, 0.5], [7, 2.5])
  expect(segmentOf(porchChanges.created)?.wallThickness).toBeCloseTo(0.1)
})

test('a plane added to a selected roof over the walls takes their thickness', () => {
  const scene = setup(0.18)
  const { upper, nodes } = scene
  const roof = RoofNode.parse({ parentId: upper.id, position: [2, 0, 1.5], children: [] })
  nodes[roof.id] = roof
  nodes[upper.id] = { ...upper, children: [roof.id] }
  const { created } = draw(scene, upper.id, [0, 0], [4, 3], [roof.id])
  const segment = segmentOf(created)
  expect(segment?.position).toEqual([0, 0, 0])
  expect(segment?.wallThickness).toBeCloseTo(0.18)
})

const commit = (plan: PlacementEditPlan) => {
  writePlacementEditPlan(createSceneApi(useScene), plan)
  return placementEditSelection(plan)[0]
}

function storey() {
  const building = BuildingNode.parse({ id: 'building_roofplan' })
  const level = LevelNode.parse({
    id: 'level_roofplan',
    parentId: building.id,
    level: 0,
    height: 3,
  })
  const polygon: Array<[number, number]> = [
    [0, 0],
    [4, 0],
    [4, 3],
    [0, 3],
  ]
  const walls = polygon.map((start, index) =>
    WallNode.parse({
      parentId: level.id,
      start,
      end: polygon[(index + 1) % polygon.length],
      height: 2.5,
    }),
  )
  const nodes = [
    { ...building, children: [level.id] },
    { ...level, children: walls.map((w) => w.id) },
    ...walls,
  ]
  useScene
    .getState()
    .setScene(Object.fromEntries(nodes.map((n) => [n.id, n as AnyNode])), [building.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  return { level }
}

test('a roof over a storey is planned without writes and lands with its roof level in one undo', () => {
  const { level } = storey()
  const before = useScene.getState().nodes
  const plan = planRoofPlacement(before, level.id, [0, 0], [4, 3], [], false)
  expect(useScene.getState().nodes).toBe(before)
  expect(plan.node.type).toBe('roof')
  expect(plan.creates?.map(({ node }) => node.type).sort()).toEqual(['level', 'roof-segment'])
  const id = commit(plan)
  expect(id).toBe(useScene.document.byKind('roof')[0]!.id)
  const roofLevel = useScene.document.get(useScene.document.get(id!)!.parentId!)
  expect(roofLevel).toMatchObject({ type: 'level', metadata: { role: 'roof' } })
  expect(useScene.document.byKind('roof-segment')).toHaveLength(1)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.byKind('roof')).toHaveLength(0)
  expect(useScene.document.byKind('level')).toHaveLength(1)
})

test('a segment drawn on a storey-held roof over the walls moves the roof up as a transfer', () => {
  const { level } = storey()
  const roof = RoofNode.parse({
    id: 'roof_held',
    parentId: level.id,
    position: [2, 0, 1.5],
    support: { kind: 'walls' },
  })
  useScene.getState().createNode(roof, level.id)
  clearSceneHistory()
  const plan = planRoofPlacement(
    useScene.getState().nodes,
    level.id,
    [0, 0],
    [4, 3],
    [roof.id],
    false,
  )
  expect(plan.node.type).toBe('roof-segment')
  expect(plan.transfers).toEqual([{ id: roof.id, parentId: expect.any(String) }])
  const id = commit(plan)
  // The commit selects the segment it adds.
  expect(useScene.document.get(id!)).toMatchObject({ type: 'roof-segment', parentId: roof.id })
  const moved = useScene.document.get(useScene.document.get(roof.id)!.parentId!)
  expect(moved).toMatchObject({ type: 'level', metadata: { role: 'roof' } })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(useScene.document.get(roof.id)!.parentId).toBe(level.id)
})
