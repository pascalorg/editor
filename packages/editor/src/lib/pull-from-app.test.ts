import { beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ColumnNode,
  DoorNode,
  ElementNode,
  ItemNode,
  initSpatialGridSync,
  isElementNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  SiteNode,
  SlabNode,
  StructuralGridNode,
  spatialGridManager,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  applyPull,
  type BlenderChanges,
  type BlenderPatch,
  describePull,
  fetchLocalChanges,
  PullRefusedError,
  planPull,
} from './pull-from-app'
import { LocalAppError } from './send-to-app'

const SITE = 'site_pull'
const IDENTITY: [number, number, number, number] = [1, 0, 0, 0]
const asset = {
  id: 'test',
  name: 'test',
  category: 'test',
  thumbnail: '/test.png',
  src: '/test.glb',
}

function seed() {
  const level = LevelNode.parse({ id: 'level_pull', parentId: 'building_pull', level: 0 })
  const building = BuildingNode.parse({ id: 'building_pull', parentId: SITE, children: [level.id] })
  const site = SiteNode.parse({ id: SITE, children: [building.id] })
  const sofa = ItemNode.parse({
    id: 'item_sofa',
    parentId: level.id,
    asset,
    position: [1, 0, 2],
    rotation: [0, 0, 0],
  })
  const bed = ItemNode.parse({
    id: 'item_bed',
    parentId: level.id,
    asset,
    position: [-1, 0, 2],
    rotation: [0, 1.2345678, 0],
  })
  const lamp = ItemNode.parse({
    id: 'item_lamp',
    parentId: level.id,
    asset: {
      ...asset,
      interactive: {
        controls: [],
        effects: [
          {
            kind: 'light',
            color: '#ffffff',
            intensityRange: [0, 2],
            spot: { direction: [0, -1, 0], angle: 45, softness: 0.3 },
          },
        ],
      },
    },
    position: [0, 2, 0],
  })
  const wall = WallNode.parse({ id: 'wall_pull', parentId: level.id, start: [0, 0], end: [4, 0] })
  level.children = [sofa.id, bed.id, lamp.id, wall.id] as never
  const nodes = [site, building, level, sofa, bed, lamp, wall]
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node as AnyNode])),
    rootNodeIds: [SITE],
    collections: {},
    dirtyNodes: new Set(),
    readOnly: false,
  } as never)
  useScene.temporal.getState().clear()
}

const node = <T = AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as T

function changes(patches: BlenderPatch[], extra: Partial<BlenderChanges> = {}): BlenderChanges {
  return {
    format: 'pascal-blender-changes',
    version: 1,
    siteId: SITE,
    scene: 'Pull test',
    batch: `batch-${Math.random()}`,
    patches,
    notes: [],
    ...extra,
  }
}

function move(
  id: string,
  from: [number, number, number],
  to: [number, number, number],
  quaternion = IDENTITY,
  scale: [number, number, number] = [1, 1, 1],
  fromQuaternion = IDENTITY,
): BlenderPatch {
  return {
    op: 'move',
    id,
    kind: 'item',
    name: id,
    from: { position: from, quaternion: fromQuaternion },
    to: { position: to, quaternion, scale },
  }
}

const yawQuaternion = (radians: number): [number, number, number, number] => [
  Math.cos(radians / 2),
  0,
  Math.sin(radians / 2),
  0,
]

const plan = (patches: BlenderPatch[], extra: Partial<BlenderChanges> = {}) =>
  planPull(useScene.getState().nodes, changes(patches, extra), { siteId: SITE })

function refusal(run: () => unknown): string[] {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(PullRefusedError)
    return (error as PullRefusedError).problems
  }
  throw new Error('expected the pull to be refused')
}

describe('planPull', () => {
  beforeEach(seed)

  test('a move writes only the components Blender changed', () => {
    const { update, counts } = plan([move('item_sofa', [1, 0, 2], [1.5, 0, 2])])
    expect(update).toEqual([{ id: 'item_sofa' as AnyNodeId, data: { position: [1.5, 0, 2] } }])
    expect(counts.moved).toBe(1)
  })

  test('an export-precision from still matches, and untouched values stay exact', () => {
    // The GLB stores float32: the bed's yaw came back as 1.2345677 and its x as -0.99999994.
    const exported = yawQuaternion(1.2345677)
    const { update } = plan([
      move('item_bed', [-0.99999994, 0, 2], [-0.99999994, 0, 3], exported, [1, 1, 1], exported),
    ])
    expect(update[0]!.data).toEqual({ position: [-1, 0, 3] })
  })

  test('float noise on an untouched axis keeps the stored value and is no raise', () => {
    // Blender's float32 round trip: x really moved, y and z only picked up noise.
    const { update } = plan([move('item_sofa', [1, 0, 2], [1.5, 0.0004, 2.0002])])
    expect(update[0]!.data).toEqual({ position: [1.5, 0, 2] })
  })

  test('an item on a slab matches its lifted export, and a raise adds only Blender’s change', () => {
    // A room floor lifts the items on it when they render; the export carries that height.
    const slab = SlabNode.parse({
      id: 'slab_pull',
      parentId: 'level_pull',
      polygon: [
        [-3, -3],
        [3, -3],
        [3, 3],
        [-3, 3],
      ],
    })
    const { nodes } = useScene.getState()
    const level = nodes['level_pull' as AnyNodeId] as LevelNode
    useScene.setState({
      nodes: {
        ...nodes,
        [level.id]: { ...level, children: [...level.children, slab.id] },
        [slab.id]: slab as AnyNode,
      },
    } as never)
    // The editor keeps a live spatial index of slabs, and the item kind declares that it stands
    // on them (`floorPlaced`, from the built-in plugin the app registers).
    const restoreRegistry = nodeRegistry._snapshot()
    nodeRegistry._reset()
    registerNode({
      kind: 'item',
      schemaVersion: 1,
      schema: ItemNode,
      category: 'furnish',
      defaults: () => ({}),
      capabilities: {
        // As the built-in item: its footprint is what the slab under it is elected by.
        floorPlaced: {
          footprint: (node) => ({
            dimensions: [1, 1, 1],
            rotation: (node as ItemNode).rotation,
          }),
        },
      },
    })
    const stopSync = initSpatialGridSync()
    try {
      const lifted = slab.elevation
      expect(plan([move('item_sofa', [1, lifted, 2], [1.5, lifted, 2])]).update[0]!.data).toEqual({
        position: [1.5, 0, 2],
      })
      expect(
        plan([move('item_sofa', [1, lifted, 2], [1, lifted + 0.3, 2])]).update[0]!.data,
      ).toEqual({ position: [1, 0.3, 2] })
    } finally {
      stopSync()
      spatialGridManager.clear()
      restoreRegistry()
    }
  })

  test('noise alone in position, rotation and scale writes nothing', () => {
    const noise = yawQuaternion(1e-5)
    const { update } = plan([
      move('item_sofa', [1, 0, 2], [1.0003, 0.0002, 1.9998], noise, [1.00001, 0.99999, 1]),
    ])
    expect(update[0]!.data).toEqual({})
  })

  test('a turn about the vertical stays a yaw, near the old one', () => {
    const { update } = plan([
      move('item_sofa', [1, 0, 2], [1, 0, 2], yawQuaternion(Math.PI / 2 + 2 * Math.PI)),
    ])
    const rotation = (update[0]!.data as { rotation: number[] }).rotation
    expect(rotation[0]).toBe(0)
    expect(rotation[1]).toBe(1.570796)
    expect(rotation[2]).toBe(0)
  })

  test('a half turn reads as yaw π, not as a flipped Euler', () => {
    const { update } = plan([move('item_sofa', [1, 0, 2], [1, 0, 2], yawQuaternion(Math.PI))])
    const rotation = (update[0]!.data as { rotation: number[] }).rotation
    expect(rotation[0]).toBe(0)
    expect(Math.abs(rotation[1]!)).toBeCloseTo(Math.PI, 6)
    expect(rotation[2]).toBe(0)
  })

  test('scale is a factor on the node’s scale', () => {
    const { update } = plan([move('item_sofa', [1, 0, 2], [1, 0, 2], IDENTITY, [2, 1, 0.5])])
    expect(update[0]!.data).toEqual({ scale: [2, 1, 0.5] })
  })

  test('copies, deletes and lights', () => {
    const result = plan([
      { ...move('item_sofa', [1, 0, 2], [3, 0, 2]), op: 'copy', name: 'Sofa.001' } as BlenderPatch,
      { op: 'delete', id: 'item_bed', kind: 'item', name: 'Bed' },
      {
        op: 'light',
        id: 'item_lamp',
        kind: 'item',
        name: 'Lamp',
        power_ratio: 2.5,
        color: '#ffbc89',
        spot_deg: 60,
      },
    ])
    expect(result.copy).toEqual([
      { sourceId: 'item_sofa' as AnyNodeId, data: { position: [3, 0, 2] } },
    ])
    expect(result.delete).toEqual(['item_bed' as AnyNodeId])
    const effect = (result.update[0]!.data as ItemNode).asset.interactive!.effects[0] as {
      color: string
      intensityRange: number[]
      spot: { angle: number }
    }
    expect(effect.color).toBe('#ffbc89')
    expect(effect.intensityRange).toEqual([0, 5])
    expect(effect.spot.angle).toBe(60)
    expect(describePull(result.counts)).toBe('1 deleted, 1 copied, 1 light')
  })

  test('unknown ids refuse the whole pull, loudly', () => {
    const problems = refusal(() =>
      plan([
        move('item_sofa', [1, 0, 2], [2, 0, 2]),
        { op: 'delete', id: 'item_ghost', kind: 'item', name: 'Ghost' },
      ]),
    )
    expect(problems[0]).toContain('Ghost (item_ghost)')
  })

  test('a node changed since the export is refused', () => {
    const problems = refusal(() => plan([move('item_sofa', [0, 0, 0], [2, 0, 2])]))
    expect(problems[0]).toContain('not where the export put it')
  })

  test('a wall, placed by its ends, is refused', () => {
    const problems = refusal(() =>
      plan([{ ...move('wall_pull', [0, 0, 0], [1, 0, 0]), kind: 'wall' }]),
    )
    expect(problems[0]).toContain('does not place by a position and rotation')
  })

  test('hosted or bound nodes are refused even when their transform matches', () => {
    // The GLB gives these the transform they store, so the `from` check alone would pass them.
    const level = 'level_pull' as AnyNodeId
    const onWall = ItemNode.parse({
      id: 'item_shelf',
      parentId: 'wall_pull',
      asset: { ...asset, attachTo: 'wall' },
      wallId: 'wall_pull',
      position: [1, 1, 0],
    })
    const pinned = ItemNode.parse({
      id: 'item_pendant',
      parentId: level,
      asset: { ...asset, attachTo: 'ceiling' },
      position: [0, 2.5, 0],
    })
    const door = DoorNode.parse({ id: 'door_pull', parentId: 'wall_pull', position: [1, 0, 0] })
    const column = ColumnNode.parse({
      id: 'column_pull',
      parentId: level,
      position: [2, 0, 2],
      planBinding: { primary: { target: 'gridline_a' }, along: 0 },
    })
    const nodes = { ...useScene.getState().nodes }
    for (const extra of [onWall, pinned, door, column]) nodes[extra.id] = extra as AnyNode
    const problems = refusal(() =>
      planPull(
        nodes,
        changes([
          move('item_shelf', [1, 1, 0], [2, 1, 0]),
          move('item_pendant', [0, 2.5, 0], [1, 2.5, 0]),
          { ...move('door_pull', [1, 0, 0], [2, 0, 0]), kind: 'door' },
          { ...move('column_pull', [2, 0, 2], [3, 0, 2]), kind: 'column' },
        ]),
        { siteId: SITE },
      ),
    )
    expect(problems).toHaveLength(4)
    expect(problems[0]).toContain('hosted by a wall')
    expect(problems[1]).toContain('attaches to a ceiling')
    expect(problems[2]).toContain('hosted by a wall')
    expect(problems[3]).toContain('planBinding')
  })

  test('kinds the editor does not duplicate are refused', () => {
    const problems = refusal(() =>
      planPull(
        useScene.getState().nodes,
        changes([{ ...move('item_sofa', [1, 0, 2], [3, 0, 2]), op: 'copy' } as BlenderPatch]),
        { siteId: SITE, canDuplicate: () => false },
      ),
    )
    expect(problems[0]).toContain('not copied node by node')
  })

  test('changes from another project, or pulled before, are refused', () => {
    expect(refusal(() => plan([], { siteId: 'site_other' }))[0]).toContain('another project')
    const once = changes([])
    planPull(useScene.getState().nodes, once, { siteId: SITE })
    expect(
      refusal(() =>
        planPull(useScene.getState().nodes, once, {
          siteId: SITE,
          pulledBatches: new Set([once.batch]),
        }),
      )[0],
    ).toContain('already pulled')
  })
})

describe('applyPull', () => {
  beforeEach(seed)

  test('moves, copies and deletes land together and undo together', () => {
    const before = useScene.getState().nodes
    applyPull(
      plan([
        move('item_sofa', [1, 0, 2], [1.5, 0, 2]),
        {
          ...move('item_sofa', [1, 0, 2], [3, 0, 2]),
          op: 'copy',
          name: 'Sofa.001',
        } as BlenderPatch,
        { op: 'delete', id: 'item_bed', kind: 'item', name: 'Bed' },
      ]),
    )
    expect(node<ItemNode>('item_sofa').position).toEqual([1.5, 0, 2])
    expect(node('item_bed')).toBeUndefined()
    const level = node<LevelNode>('level_pull')
    const copies = level.children
      .map((id) => node<ItemNode>(id))
      .filter(
        (child) => child.type === 'item' && child.id !== 'item_sofa' && child.id !== 'item_lamp',
      )
    expect(copies.map((copy) => copy.position)).toEqual([[3, 0, 2]])
    expect(copies[0]!.parentId).toBe('level_pull')

    useScene.temporal.getState().undo()
    const after = useScene.getState().nodes
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort())
    expect((after['item_sofa' as AnyNodeId] as ItemNode).position).toEqual([1, 0, 2])
  })

  test('a copy brings its grid-bound parts along', () => {
    const axis = StructuralGridNode.parse({
      id: 'structural-grid_pull',
      parentId: 'level_pull',
      start: [0, 0],
      end: [10, 0],
    })
    const root = ElementNode.parse({
      id: 'element_pull',
      bimClass: 'building-element-proxy',
      parentId: 'level_pull',
      containedIn: 'level_pull',
      position: [2, 0, 3],
    })
    // A part placed by a grid binding sits in level space in plan: a displaced copy must shift
    // it with the root, or the copy splits from its part.
    const part = ElementNode.parse({
      id: 'element_pull_part',
      bimClass: root.bimClass,
      parentId: root.id,
      containedIn: 'level_pull',
      partOf: { assemblyId: root.id, partId: 'bound' },
      position: [4, 2, 5],
      planBinding: { primary: { target: axis.id, offset: 5 }, along: 4 },
    })
    root.children = [part.id] as never
    const { nodes } = useScene.getState()
    const level = nodes['level_pull' as AnyNodeId] as LevelNode
    useScene.setState({
      nodes: {
        ...nodes,
        [level.id]: { ...level, children: [...level.children, axis.id, root.id] },
        [axis.id]: axis as AnyNode,
        [root.id]: root as AnyNode,
        [part.id]: part as AnyNode,
      },
    } as never)

    applyPull(
      plan([
        { ...move(root.id, [2, 0, 3], [5, 0, 3]), op: 'copy', kind: 'element' } as BlenderPatch,
      ]),
    )

    const copies = Object.values(useScene.getState().nodes).filter(
      (n): n is ElementNode => isElementNode(n) && n.id !== root.id && n.id !== part.id,
    )
    const copyRoot = copies.find((n) => n.parentId === 'level_pull')!
    const copyPart = copies.find((n) => n.parentId === copyRoot.id)!
    expect(copyRoot.position).toEqual([5, 0, 3])
    expect(copyPart.position).toEqual([7, 2, 5])
    expect(node<ElementNode>(part.id).position).toEqual([4, 2, 5])
  })

  test('a read-only scene refuses the pull instead of reporting it', () => {
    // `bun test` shares the scene store across files: put the flag back whatever happens.
    useScene.setState({ readOnly: true } as never)
    try {
      const problems = refusal(() => applyPull(plan([move('item_sofa', [1, 0, 2], [1.5, 0, 2])])))
      expect(problems).toEqual(['this scene is read-only'])
      expect(node<ItemNode>('item_sofa').position).toEqual([1, 0, 2])
    } finally {
      useScene.setState({ readOnly: false } as never)
    }
  })
})

describe('fetchLocalChanges', () => {
  const answer = (status: number, body: unknown = {}) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  test('reads the document', async () => {
    const document = changes([])
    expect(await fetchLocalChanges('http://x', answer(200, document))).toEqual(document)
  })

  test('says what to do when there is nothing, or the site is not allowed', async () => {
    await expect(
      fetchLocalChanges('http://x', answer(404, { error: 'no_changes' })),
    ).rejects.toThrow('Send changes to Pascal')
    // An add-on before the read-back answers this route with its generic 404.
    await expect(
      fetchLocalChanges('http://x', answer(404, { error: 'not_found' })),
    ).rejects.toThrow('update the Pascal add-on')
    await expect(fetchLocalChanges('http://x', answer(403))).rejects.toBeInstanceOf(LocalAppError)
  })

  test('refuses a document it does not read', async () => {
    await expect(
      fetchLocalChanges('http://x', answer(200, { format: 'something-else', version: 1 })),
    ).rejects.toThrow('does not read')
  })
})
