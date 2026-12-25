import { expect, test } from 'bun:test'
import { addLiquidLineBeside } from '../agent-operations/liquid-line'
import { cloneNodesInto } from '../registry/subtree'
import { LinesetNode } from '../schema/nodes/lineset'
import { PipeSegmentNode } from '../schema/nodes/pipe-segment'
import { familyVersionFields, normalizeScene, normalizeStoredFragment } from './normalize-scene'

const path: [[number, number, number], [number, number, number]] = [
  [0, 0, 0],
  [1, 0, 0],
]
const pipe = { id: 'supply-1', type: 'pipe-segment', parentId: 'level-1', diameter: 2, path }
const level = { id: 'level-1', type: 'level', children: [pipe.id], level: 0 }
test('arbitrary stored identities and null survey fields survive save, reload and copy', () => {
  const site = {
    id: 'site-1',
    type: 'site',
    children: [level.id],
    sightTriangleFt: null,
    contourIntervalIn: null,
    parcel: { lotAreaSqFt: null },
    terrainContours: {
      datum: 'local',
      intervalFt: null,
      lines: [
        {
          elevationFt: null,
          points: [
            [0, 1],
            [1, 2],
          ],
        },
      ],
    },
  }
  const source = {
    nodes: {
      [site.id]: site,
      [level.id]: { ...level, parentId: site.id },
      [pipe.id]: { ...pipe, hangerStyle: null },
    },
    rootNodeIds: [site.id],
  }
  const graph = normalizeScene(source, { strict: true }).scene
  expect(graph.nodes[pipe.id]).toMatchObject({ containedIn: level.id, diameter: 0.0508 })
  expect(graph.nodes[site.id]).toMatchObject({
    terrainContours: {
      lines: [
        {
          points: [
            [0, 1],
            [1, 2],
          ],
        },
      ],
    },
  })
  expect(normalizeScene(JSON.parse(JSON.stringify(graph)), { strict: true }).scene).toEqual(graph)
  const { nodes } = normalizeStoredFragment([pipe], [pipe.id], undefined)
  const copy = cloneNodesInto(nodes, { rootId: pipe.id, parentId: 'level_destination' }).nodes[0]!
  expect(copy.id).toStartWith('pipe-segment_')
  expect(copy).toMatchObject({
    diameter: 0.0508,
    containedIn: 'level_destination',
    parentId: 'level_destination',
  })
})
test('a detached current native or inherited service does not cross the inch boundary twice', () => {
  const current = PipeSegmentNode.parse({ path, diameter: 0.0762 })
  const inherited = {
    type: 'pipe-segment',
    id: 'element_pipe',
    parentId: null,
    containedIn: null,
    typeId: 'element-type_shared',
    params: { diameter: 0.08 },
  }
  for (const versions of [undefined, familyVersionFields().familyVersions]) {
    const { nodes } = normalizeStoredFragment(
      [current, inherited],
      [current.id, inherited.id],
      versions,
    )
    expect(nodes.find((n) => n.id === current.id)).toMatchObject({ diameter: 0.0762 })
    const general = nodes.find((n) => n.id === inherited.id)
    expect(general).toMatchObject({ typeId: inherited.typeId, params: inherited.params })
    expect(general).not.toHaveProperty('shapeSource')
  }
})
test('unstepped historic literals keep the hedge and door in their original child order', () => {
  const wall = {
    id: 'wall_host',
    type: 'wall',
    start: [0, 0],
    end: [4, 0],
    children: ['door_arch'],
  }
  const door = {
    id: 'door_arch',
    type: 'door',
    parentId: wall.id,
    doorCategory: 'retired-category',
  }
  const hedge = {
    id: 'hedge_border',
    type: 'hedge',
    gen: 0,
    path: [
      [0, 0],
      [2, 0],
    ],
  }
  const scene = normalizeScene(
    {
      nodes: { [wall.id]: wall, [door.id]: door, [hedge.id]: hedge },
      rootNodeIds: [wall.id, hedge.id],
    },
    { strict: true },
  ).scene
  expect(scene.nodes[door.id]).toMatchObject(door)
  expect(scene.nodes[hedge.id]).toMatchObject(hedge)
  expect(scene.nodes[wall.id]).toMatchObject({ children: [door.id] })
  expect(normalizeScene(JSON.parse(JSON.stringify(scene)), { strict: true }).scene).toEqual(scene)
})
test('the liquid line offset includes its authored radius', () => {
  const line = LinesetNode.parse({
    parentId: 'level_main',
    path,
    insulated: false,
    suctionDiameter: 0.03,
    liquidDiameter: 0.02,
  })
  const result = addLiquidLineBeside({ [line.id]: line }, { linesetId: line.id }, {} as never)
  const created = result.changes?.create?.[0]?.node
  if (created?.type !== 'liquid-line') throw Error('Expected a parallel liquid line')
  expect(created.path[0]![2]).toBeCloseTo(0.075, 9)
})

test('a detached legacy gutter keeps its profile without naming the old eave', () => {
  const run = {
    id: 'gutter_saved',
    type: 'gutter',
    parentId: 'rseg_old',
    roofSegmentId: 'rseg_old',
    length: 4.25,
    surfaceBinding: { target: 'rseg_old', feature: 'eave:left' },
    surfaceRotation: 1,
  }
  const [gutter] = normalizeStoredFragment([run], [run.id], undefined).nodes
  expect(gutter).toMatchObject({ id: run.id, parentId: null, length: 4.25, containedIn: null })
  for (const key of ['roofSegmentId', 'surfaceBinding', 'surfaceRotation', 'hostedBy'])
    expect(JSON.parse(JSON.stringify(gutter))).not.toHaveProperty(key)
  expect(gutter && 'hostedBy' in gutter ? gutter.hostedBy : undefined).toBeUndefined()
})
