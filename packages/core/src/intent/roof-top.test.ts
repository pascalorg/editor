import { describe, expect, test } from 'bun:test'
import { clampDoorToWall, clampWindowToWall } from '../building/wall-opening-room'
import { planWallOpening } from '../building/wall-openings'
import { SceneDocument } from '../document/scene-document'
import type { DocumentPatch } from '../document/types'
import { nodeGeometryChanged } from '../lib/node-geometry-change'
import { computeRoomVolume } from '../lib/room-volume'
import { cloneNodesInto } from '../registry/subtree'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ColumnNode,
  DoorNode,
  ElementNode,
  ElementTypeNode,
  isGeneralElement,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SkylightNode,
  SlabNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '../schema'
import { getWallTop, getWallTopOver } from '../services/storey'
import { reverseWallDirection } from '../systems/wall/wall-frame'
import { planWallMerge } from '../systems/wall/wall-merge'
import { releaseTop, wallOpeningCentres } from '../systems/wall/wall-top'
import { splitWall } from '../systems/wall/wall-topology'
import { cloneSceneGraph } from '../utils/clone-scene-graph'
import { authoredProjection } from './derived'
import { authoredHistoryPatch } from './history'
import { collectVerticalDatums, resolveDatumLocalElevation } from './snap'

const local = { origin: 'local', history: 'record' } as const
const pickOne = <T>(of: readonly T[], random: () => number): T =>
  of[Math.floor(random() * of.length)]!
const square = (size: number): [number, number][] =>
  [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([x, z]) => [(x! * size) / 2, (z! * size) / 2])
const under = (target: string) => ({ target, feature: 'underside', offset: 0 })
/** The underside's height `run` in from the eave of a roof on a 2.7 m storey. */
const at = (run: number, pitch: number) => 2.7 + run * Math.tan((pitch * Math.PI) / 180)

/** An 8 × 6 gable over a storey of 2.7 m: walls under its end, its eave and its middle. */
function house(pitch = 30) {
  const doc = new SceneDocument()
  const add = (node: AnyNode, parentId?: string) => ({ node, parentId: parentId as AnyNodeId })
  const wall = (id: string, start: number[], end: number[], roofed = true) =>
    WallNode.parse({ id, start, end, ...(roofed ? { top: under('roof_1') } : {}) })
  doc.transact({ origin: 'local' }, (tx) =>
    tx.createNodes([
      add(BuildingNode.parse({ id: 'building_1' })),
      add(LevelNode.parse({ id: 'level_0', level: 0, height: 2.7 }), 'building_1'),
      add(LevelNode.parse({ id: 'level_1', level: 1, height: 3 }), 'building_1'),
      add(RoofNode.parse({ id: 'roof_1', position: [0, 0, 0] }), 'level_1'),
      add(
        RoofSegmentNode.parse({
          id: 'rseg_1',
          roofType: 'gable',
          width: 8,
          depth: 6,
          pitch,
          wallHeight: 0,
        }),
        'roof_1',
      ),
      add(wall('wall_gable', [4, -3], [4, 3]), 'level_0'),
      add(wall('wall_eave', [-4, 3], [4, 3]), 'level_0'),
      add(wall('wall_free', [0, -3], [0, 3], false), 'level_0'),
    ]),
  )
  doc.history.clear()
  const get = <T = WallNode>(id: string) => doc.get(id as AnyNodeId) as T
  const edit = (id: string, data: object) =>
    doc.transact(local, (tx) => tx.updateNode(id as AnyNodeId, data))
  return { doc, get, edit }
}
const shape = (wall: WallNode) => wall.topProfile?.map(({ t, height }) => [t, height])

describe('a wall attached to a roof', () => {
  test('follows its pitch, its eave and its place in one edit and one undo; no other wall does', () => {
    const { doc, get, edit } = house()
    const before = doc.snapshot()
    expect(shape(get('wall_gable'))).toHaveLength(3)
    expect(shape(get('wall_eave'))).toEqual([
      [0, 2.7],
      [1, 2.7],
    ])
    for (const [id, data, pitch, up] of [
      ['rseg_1', {}, 30, 0],
      ['rseg_1', { pitch: 45 }, 45, 0],
      ['rseg_1', { wallHeight: 0.5 }, 30, 0.5],
      ['roof_1', { position: [0, 0.4, 0] }, 30, 0.4],
    ] as const) {
      edit(id, data)
      expect(get('wall_gable').height).toBeCloseTo(at(3, pitch) + up, 4)
      expect(get('wall_eave').height).toBeCloseTo(2.7 + up, 4)
      expect(get('wall_free')).toBe(before.nodes.wall_free as WallNode)
      if (Object.keys(data).length) doc.history.undo()
      expect(doc.snapshot()).toEqual(before)
    }
  })

  test('is not shown to follow what is moved on the roof', () => {
    const { doc } = house()
    const skylight = SkylightNode.parse({ id: 'skylight_1', roofSegmentId: 'rseg_1' })
    doc.transact(local, (tx) => tx.createNode(skylight, 'rseg_1' as AnyNodeId))
    const followers = (id: string, patch: object) =>
      [...doc.previewIntentFollowers([id], new Map([[id, { ...patch }]])).followers].sort()
    expect(followers(skylight.id, { position: [1, 0, 1] })).toEqual([])
    expect(followers('rseg_1', { pitch: 45 })).toEqual(['wall_eave', 'wall_gable'])
    // Two things standing on the roof: neither follows the other.
    const pole = (id: string, u: number) =>
      ColumnNode.parse({
        id,
        surfaceBinding: {
          target: 'rseg_1',
          feature: 'slope:front',
          u,
          v: 1,
          offset: 0,
          pose: 'vertical',
        },
      })
    doc.transact(local, (tx) => {
      for (const node of [pole('column_a', 1), pole('column_b', 2)])
        tx.createNode(node, 'rseg_1' as AnyNodeId)
    })
    expect(followers('column_a', { height: 1 })).toEqual([])
    expect(followers('rseg_1', { pitch: 45 })).toContain('column_b')
  })

  test('is shown at the same place while the roof is dragged, with nothing written', () => {
    const { doc, get, edit } = house()
    const before = doc.snapshot()
    for (const patch of [{ pitch: 45 }, { roofType: 'flat', wallHeight: 1 }]) {
      const shown = doc.previewIntentOverrides({ rseg_1: patch })
      expect(doc.snapshot()).toEqual(before)
      // Only what is attached to that roof is worked out.
      expect(Object.keys(shown)).toEqual(['wall_gable', 'wall_eave'])
      edit('rseg_1', patch)
      for (const id of ['wall_gable', 'wall_eave']) {
        const { height, topProfile } = get(id)
        expect(shown[id]).toEqual({ height, topProfile, endHeightOffset: undefined })
        // As it reads while dragged: nothing kept beside the attachment speaks against it.
        const dragged = { ...(before.nodes[id as AnyNodeId] as WallNode), ...shown[id] } as WallNode
        expect(getWallTop(dragged, 'level_0', before.nodes, 0, 0.5)).toBeCloseTo(height!, 6)
      }
      doc.history.undo()
    }
  })

  test('keeps the shape it has when the roof is deleted, as its own', () => {
    const { doc, get } = house(35)
    const before = doc.snapshot()
    const { height, topProfile } = get('wall_gable')
    expect(authoredProjection(get('wall_gable'))).not.toHaveProperty('topProfile')
    doc.transact(local, (tx) => tx.deleteNodes(['rseg_1', 'roof_1'] as AnyNodeId[]))
    expect(get('wall_gable')).toMatchObject({ height, topProfile })
    expect(get('wall_gable').top).toBeUndefined()
    expect(authoredProjection(get('wall_gable'))).toMatchObject({ height, topProfile })
    doc.history.undo()
    expect(doc.snapshot()).toEqual(before)
  })

  test('is as low as a wall can be under a roof brought beneath its foot', () => {
    const { get, edit } = house()
    edit('roof_1', { position: [0, -6, 0] })
    expect(get('wall_eave').height).toBeGreaterThan(0)
    expect(get('wall_eave').height).toBeLessThan(0.2)
  })

  test('comes down to the ground where a roof brought low reaches it', () => {
    const { doc, get, edit } = house(45)
    // Only the middle metre of the gable is still over the floor.
    edit('roof_1', { position: [0, -5.2, 0] })
    const top = (t: number) => getWallTop(get('wall_gable'), 'level_0', doc.snapshot().nodes, 0, t)
    expect(top(0.5)).toBeCloseTo(0.5, 4)
    expect(top(2.75 / 6)).toBeCloseTo(0.25, 4)
    for (const t of [0, 0.2, 2.45 / 6, 3.55 / 6, 1]) expect(top(t)).toBeCloseTo(0.01, 4)
  })

  test('stores no height of the roof beside its attachment', () => {
    const { get, edit } = house()
    edit('wall_free', { top: { ...under('roof_1'), value: 9 }, endHeightOffset: 1 })
    expect(get('wall_free').top).toEqual(under('roof_1'))
    expect(get('wall_free').endHeightOffset).toBeUndefined()
    expect(get('wall_free').height).toBeCloseTo(at(3, 30), 4)
  })

  test('keeps its top where it was when the wall is turned around, attached or detached', () => {
    const { doc, get, edit } = house(35)
    // Not about the middle, so that a top left unturned would show.
    edit('wall_gable', { start: [4, -3], end: [4, 1.5] })
    const top = (t: number) => getWallTop(get('wall_gable'), 'level_0', doc.snapshot().nodes, 0, t)
    const places = [0, 0.2, 2 / 3, 0.9, 1]
    const stood = places.map(top)
    expect(stood[0]).not.toBeCloseTo(stood[4]!, 1)
    for (const detached of [false, true]) {
      if (detached) edit('wall_gable', { top: undefined })
      edit('wall_gable', reverseWallDirection(get('wall_gable')))
      places.forEach((t, i) => {
        expect(top(detached ? t : 1 - t)).toBeCloseTo(stood[i]!, 4)
      })
      expect(get('wall_gable').topProfile).toHaveLength(3)
    }
    // Attached all the same: it still follows the roof once turned.
    doc.history.undo()
    doc.history.undo()
    edit('rseg_1', { pitch: 45 })
    expect(get('wall_gable').start).toEqual([4, 1.5])
    expect(top(1 / 3)).toBeCloseTo(at(3, 45), 4)
  })

  test('counts as changed when only its peak moves along it', () => {
    const { get, edit } = house()
    const was = get('wall_gable')
    edit('roof_1', { position: [0, 0, 1] })
    expect(get('wall_gable').height).toBeCloseTo(was.height!, 4)
    expect(nodeGeometryChanged(was, get('wall_gable'))).toBe(true)
  })

  test('goes with a copied building, and is copied alone in the shape it has', () => {
    const { doc } = house(35)
    const { nodes, rootNodeIds } = doc.snapshot()
    const copy = Object.values(cloneSceneGraph({ nodes, rootNodeIds }).nodes)
    const roof = copy.find(({ type }) => type === 'roof')!
    expect(roof.id).not.toBe('roof_1')
    expect(copy.filter((node) => (node as WallNode).top?.target === roof.id)).toHaveLength(2)

    const others: Record<string, AnyNode> = {
      ...nodes,
      building_2: BuildingNode.parse({ id: 'building_2' }),
      level_2: LevelNode.parse({ id: 'level_2', parentId: 'building_2', level: 0 }),
    }
    const wall = nodes.wall_gable as WallNode
    const [alone] = cloneNodesInto(
      [wall],
      { rootId: wall.id, parentId: 'level_2' as AnyNodeId },
      (id) => others[id],
    ).nodes as WallNode[]
    expect(alone).toMatchObject({ height: wall.height, topProfile: wall.topProfile })
    expect(alone!.top).toBeUndefined()
  })

  test('is no edit of its own to people editing together: the roof is', () => {
    const { doc, get, edit } = house()
    const before = doc.snapshot()
    const peer = new SceneDocument(before)
    let patch: DocumentPatch | undefined
    const stop = doc.subscribe((commit) => {
      patch = commit.patch
    })
    edit('rseg_1', { pitch: 42 })
    stop()
    const after = doc.snapshot().nodes
    const { nodeUpdates } = authoredHistoryPatch(
      patch!,
      (id) => before.nodes[id],
      (id) => after[id],
    )
    expect(nodeUpdates.map(({ id }) => id)).toEqual(['rseg_1'])
    peer.transact({ origin: 'remote' }, (tx) => {
      for (const { id, data, removeFields } of nodeUpdates) tx.updateNode(id, data, removeFields)
    })
    for (const id of ['wall_gable', 'wall_eave'] as AnyNodeId[])
      expect(peer.get(id)).toEqual(get(id))
  })
})

describe('what a wall attaches to', () => {
  test('is a roof, as a whole: a part of it, a slab and any other kind are refused', () => {
    const { doc, edit } = house()
    doc.transact(local, (tx) =>
      tx.createNodes([
        {
          node: SlabNode.parse({ id: 'slab_1', polygon: square(8), elevation: 2.8 }),
          parentId: 'level_0' as AnyNodeId,
        },
        { node: ColumnNode.parse({ id: 'column_1' }), parentId: 'level_0' as AnyNodeId },
      ]),
    )
    const before = doc.snapshot()
    for (const [id, target] of [
      ['wall_free', 'rseg_1'],
      ['wall_free', 'slab_1'],
    ] as const)
      expect(() => edit(id, { top: under(target) })).toThrow('Invalid binding target')
    expect(doc.snapshot()).toEqual(before)
    const offered = collectVerticalDatums(before.nodes, 'wall_free', { forField: 'top' })
    expect(offered.filter(({ feature }) => feature === 'underside').map((d) => d.target)).toEqual([
      'roof_1',
    ])
    expect(
      collectVerticalDatums(before.nodes, 'column_1', { forField: 'top' }).some(
        ({ feature }) => feature === 'underside',
      ),
    ).toBe(false)
  })

  test('is followed past its end along the ridge, whatever is done to it there', () => {
    const { doc, get, edit } = house(35)
    doc.transact(local, (tx) =>
      tx.createNodes([
        {
          node: WindowNode.parse({ id: 'window_1', position: [3, 3.6, 0], width: 1, height: 1 }),
          parentId: 'wall_gable' as AnyNodeId,
        },
      ]),
    )
    doc.history.clear()
    const before = doc.snapshot()
    const { top, height, topProfile } = get('wall_gable')
    const out = { start: [7, -3], end: [7, 3] }
    expect(doc.previewIntentOverrides({ wall_gable: out }).wall_gable).toMatchObject({ height })
    edit('wall_gable', out)
    expect(get('wall_gable')).toMatchObject({ top, height, topProfile })
    // One corner first: the same section, drawn out over the longer wall.
    edit('wall_gable', { start: [4, -3] })
    expect(get('wall_gable')).toMatchObject({ top, height, topProfile })
    doc.history.undo()
    edit('rseg_1', { pitch: 45 })
    expect(get('wall_gable').height).toBeCloseTo(at(3, 45), 4)
    expect(new SceneDocument(doc.snapshot()).snapshot().nodes).toEqual(doc.snapshot().nodes)
    expect(() => edit('rseg_1', { pitch: 5 })).toThrow('window_1')
    // Longer by the roof as well, and back: at each step what the roof over it says.
    edit('rseg_1', { pitch: 35, width: 14 })
    expect(shape(get('wall_gable'))![1]![1]).toBeCloseTo(at(3, 35), 4)
    edit('wall_gable', { start: [2, -3], end: [2, 3] })
    expect(get('wall_gable')).toMatchObject({ top, height, topProfile })
    doc.history.undo(4)
    expect(doc.snapshot()).toEqual(before)
    // Nobody else is offered a roof that is not over them.
    edit('wall_free', { start: [9, -3], end: [9, 3] })
    expect(
      collectVerticalDatums(doc.snapshot().nodes, 'wall_free', { forField: 'top' }).some(
        ({ feature }) => feature === 'underside',
      ),
    ).toBe(false)
  })

  test('lets go of one past the end of a hip, which has no section to go on', () => {
    const { get, edit } = house()
    edit('rseg_1', { roofType: 'hip' })
    const { height, topProfile } = get('wall_gable')
    edit('wall_gable', { start: [7, -3], end: [7, 3] })
    expect(get('wall_gable')).toMatchObject({ height, topProfile })
    expect(get('wall_gable').top).toBeUndefined()
  })

  test('lets it go, as high as it stands, once it is not over the wall any more', () => {
    for (const [id, data] of [
      ['wall_gable', { start: [4, 4], end: [4, 10] }],
      ['wall_gable', { start: [9, -3], end: [15, -3] }],
      ['wall_gable', { curveOffset: 0.5 }],
      ['roof_1', { position: [0, 0, 20] }],
      ['rseg_1', { roofType: 'barrel' }],
      ['rseg_1', { trim: { left: 1 } }],
    ] as const) {
      const { doc, get, edit } = house(35)
      const before = doc.snapshot()
      const { height, topProfile } = get('wall_gable')
      edit(id, data)
      expect(get('wall_gable').top).toBeUndefined()
      expect(get('wall_gable')).toMatchObject({ height, topProfile })
      const after = doc.snapshot()
      doc.history.undo()
      expect(doc.snapshot()).toEqual(before)
      doc.history.redo()
      expect(doc.snapshot()).toEqual(after)
    }
  })

  test('is worked out from the roof by whoever asks, whatever is stored on the wall', () => {
    const { doc, get } = house(35)
    const { nodes } = doc.snapshot()
    const saved = {
      ...nodes,
      wall_gable: {
        ...get('wall_gable'),
        height: 9,
        topProfile: [
          { t: 0, height: 9 },
          { t: 1, height: 9 },
        ],
      },
    } as typeof nodes
    expect(resolveDatumLocalElevation(saved, 'wall_gable', under('roof_1'))).toBe(
      resolveDatumLocalElevation(nodes, 'wall_gable', under('roof_1')),
    )
    const opened = new SceneDocument({ ...doc.snapshot(), nodes: saved })
    expect(opened.get('wall_gable' as AnyNodeId)).toEqual(get('wall_gable'))
  })
})

describe('the shape a wall keeps', () => {
  const kept = () => {
    const scene = house(45)
    scene.doc.transact(local, (tx) => tx.deleteNodes(['rseg_1', 'roof_1'] as AnyNodeId[]))
    return scene
  }

  test('is parted where the wall is split', () => {
    const { doc, get } = kept()
    const [first, second] = splitWall(get('wall_gable'), [1 / 3], doc.snapshot().nodes)!.create
    expect(shape(first!)!.map(([, height]) => Number(height!.toFixed(3)))).toEqual([2.7, 4.7])
    const [start, peak, end] = shape(second!)!
    expect(start![1]).toBeCloseTo(4.7)
    expect(peak![0]).toBeCloseTo(0.25)
    expect(peak![1]).toBeCloseTo(5.7)
    expect(end![1]).toBeCloseTo(2.7)
  })

  test('is whole again when the pieces are merged, wherever it was split', () => {
    for (const place of [0.5, 1 / 3]) {
      const { doc, get } = kept()
      const whole = get('wall_gable')
      doc.transact(local, (tx) => {
        const { create } = splitWall(whole, [place], doc.snapshot().nodes)!
        tx.deleteNodes(['wall_gable'] as AnyNodeId[])
        tx.createNodes(create.map((node) => ({ node, parentId: 'level_0' as AnyNodeId })))
      })
      const { nodes } = doc.snapshot()
      const pieces = Object.values(nodes).filter(
        (node) => node.type === 'wall' && !(node.id in house().doc.snapshot().nodes),
      )
      const { changes, wallId } = planWallMerge(
        nodes,
        pieces.map(({ id }) => id),
      )
      const patch = changes.update.find(({ id }) => id === wallId)!.data
      const merged = { ...nodes[wallId], ...patch } as WallNode
      for (const t of [0, 0.2, 0.5, 0.7, 1])
        expect(getWallTop(merged, 'level_0', nodes, 0, t)).toBeCloseTo(
          getWallTop(whole, 'level_0', nodes, 0, t),
          4,
        )
    }
  })

  test('is not joined to a piece still under the roof', () => {
    const { doc, get, edit } = house()
    const parts = [
      { start: [4, -3], end: [4, 1] },
      { start: [4, 1], end: [4, 3] },
    ]
    edit('wall_gable', parts[0]!)
    doc.transact(local, (tx) =>
      tx.createNodes([
        {
          node: WallNode.parse({ id: 'wall_end', ...parts[1], top: under('roof_1') }),
          parentId: 'level_0' as AnyNodeId,
        },
      ]),
    )
    const merge = () =>
      planWallMerge(doc.snapshot().nodes, ['wall_gable', 'wall_end'] as AnyNodeId[])
    expect(merge).not.toThrow()
    // As high as the other piece ends, so that only what they follow sets them apart.
    const height = at(2, 30)
    edit('wall_end', { top: undefined, topProfile: undefined, height })
    expect(merge).toThrow('different')
    expect(get('wall_end').height).toBe(height)
  })

  test('is the exact top it shows, base included, however it is let go', () => {
    const { doc, get, edit } = house()
    // Its body is as high as the storey, half a metre up: read as following the storey it would drop.
    edit('wall_eave', { supportOffset: 0.5 })
    edit('roof_1', { position: [0, 0.5, 0] })
    const top = (nodes: Readonly<Record<string, AnyNode>>, wall = get('wall_eave')) =>
      getWallTop(wall, wall.parentId!, nodes, 0.5, 0.5)
    const { nodes } = doc.snapshot()
    expect(get('wall_eave').height).toBeCloseTo(2.7, 5)
    expect(top(nodes)).toBeCloseTo(3.2, 5)

    const others: Record<string, AnyNode> = {
      ...nodes,
      building_2: BuildingNode.parse({ id: 'building_2' }),
      level_2: LevelNode.parse({ id: 'level_2', parentId: 'building_2', level: 0, height: 2.7 }),
    }
    const [copy] = cloneNodesInto(
      [get('wall_eave')],
      { rootId: 'wall_eave' as AnyNodeId, parentId: 'level_2' as AnyNodeId },
      (id) => others[id],
    ).nodes as WallNode[]
    expect(copy!.top).toBeUndefined()
    expect(top({ ...others, [copy!.id]: copy! }, copy)).toBeCloseTo(3.2, 5)

    for (const letGo of [
      () => edit('wall_eave', releaseTop(get('wall_eave'), 'keep')),
      () => doc.transact(local, (tx) => tx.deleteNodes(['rseg_1', 'roof_1'] as AnyNodeId[])),
    ]) {
      letGo()
      expect(get('wall_eave').top).toBeUndefined()
      expect(top(doc.snapshot().nodes)).toBeCloseTo(3.2, 5)
      doc.history.undo()
    }
  })

  test('is never dropped by joining a wall with a plain top', () => {
    const { doc, get, edit } = kept()
    doc.transact(local, (tx) =>
      tx.createNodes([
        {
          node: WallNode.parse({
            id: 'wall_plain',
            start: [4, 3],
            end: [4, 5],
            top: { target: 'level_0', feature: 'top', offset: 0 },
          }),
          parentId: 'level_0' as AnyNodeId,
        },
      ]),
    )
    const join = () =>
      planWallMerge(doc.snapshot().nodes, ['wall_plain', 'wall_gable'] as AnyNodeId[])
    expect(join).toThrow('These walls have different tops.')
    edit('wall_plain', { top: undefined, height: 2.7 })
    expect(join).toThrow('These walls have different tops.')
    expect(get('wall_gable').topProfile).toHaveLength(3)
  })

  test('has the typed height as its highest point', () => {
    const { doc, get, edit } = kept()
    edit('wall_gable', { height: 6 })
    const { nodes } = doc.snapshot()
    const top = (t: number) => getWallTop(get('wall_gable'), 'level_0', nodes, 0, t)
    expect(top(0.5)).toBeCloseTo(6)
    expect(top(0)).toBeCloseTo(3)
  })
})

/** The scene as somebody opens it, whatever top is stored on what follows something. */
const reopened = (doc: SceneDocument, stored?: (node: AnyNode) => object) => {
  const snapshot = doc.snapshot()
  const nodes = Object.fromEntries(
    Object.values(snapshot.nodes).map((node) => [
      node.id,
      'top' in node && node.top && stored ? { ...node, ...stored(node) } : node,
    ]),
  )
  return new SceneDocument({ ...snapshot, nodes } as never).snapshot().nodes
}

describe('the top of what follows something is worked out without the one stored on it', () => {
  const add = (doc: SceneDocument, node: AnyNode, parentId: string | null = 'level_0') =>
    doc.transact(local, (tx) =>
      tx.createNodes([{ node, ...(parentId && { parentId: parentId as AnyNodeId }) }]),
    )
  const strip = (id: string, elevation: number, z = 3) =>
    SlabNode.parse({
      ...{ id, elevation, thickness: 0.012 },
      polygon: [
        [-4, z - 0.05],
        [4, z - 0.05],
        [4, z + 0.05],
        [-4, z + 0.05],
      ],
    })

  test('a cap on a wall carries it at no height of the roof', () => {
    const { doc, get, edit } = house()
    add(doc, strip('slab_cap', 2.712))
    expect(get('wall_eave').height).toBeCloseTo(2.7, 6)
    const before = doc.snapshot()
    for (const [lift, height] of [
      [0.5, 3.2],
      [-0.5, 2.2],
    ] as const) {
      edit('roof_1', { position: [0, lift, 0] })
      expect(get('wall_eave').height).toBeCloseTo(height, 6)
      expect(getWallTop(get('wall_eave'), 'level_0', doc.snapshot().nodes, 0, 0.5)).toBeCloseTo(
        height,
        6,
      )
      expect(reopened(doc)).toEqual(doc.snapshot().nodes)
      edit('wall_eave', releaseTop(get('wall_eave'), 'keep'))
      expect(getWallTop(get('wall_eave'), 'level_0', doc.snapshot().nodes, 0, 0.5)).toBeCloseTo(
        height,
        6,
      )
      doc.history.undo(2)
      expect(doc.snapshot()).toEqual(before)
    }
  })

  test('a height typed after the roof came down is the one typed, each time', () => {
    const { doc, get, edit } = house(35)
    const typed = (height: number) => {
      const { nodes } = doc.snapshot()
      const datum = resolveDatumLocalElevation(nodes, 'wall_gable', under('roof_1'))!
      edit('wall_gable', { top: { ...under('roof_1'), offset: height - datum } })
    }
    typed(1)
    edit('rseg_1', { pitch: 5 })
    for (const height of [2, 2]) {
      typed(height)
      expect(get('wall_gable').height).toBeCloseTo(height, 5)
    }
  })

  test('is the same in the scene opened with any top stored on it', () => {
    let seed = 11
    const random = () => {
      seed = (seed * 48271) % 2147483647
      return seed / 2147483647
    }
    const between = (low: number, high: number) => low + random() * (high - low)
    for (let round = 0; round < 60; round++) {
      const { doc, edit } = house(between(5, 55))
      const corner = (): [number, number] => [between(-4, 4), between(-3, 3)]
      add(doc, strip('slab_cap', between(1, 4), 3))
      const [w, d] = [between(1, 4), between(1, 3)]
      add(
        doc,
        SlabNode.parse({
          id: 'slab_floor',
          elevation: between(0, 1.5),
          polygon: [
            [-w, -d],
            [w, -d],
            [w, d],
            [-w, d],
          ],
        }),
      )
      add(
        doc,
        WallNode.parse({ id: 'wall_under', start: corner(), end: corner(), top: under('roof_1') }),
      )
      const top = {
        target: pickOne(['level_0', 'level_1'], random),
        feature: 'top',
        offset: between(-0.3, 0.3),
      }
      add(
        doc,
        WallNode.parse({
          id: 'wall_level',
          start: corner(),
          end: corner(),
          top,
          endHeightOffset: 0.2,
        }),
      )
      add(
        doc,
        ElementTypeNode.parse({
          id: 'element-type_1',
          bimClass: 'building-element-proxy',
          shapeSource: { kind: 'none' },
          paramSchema: [{ id: 'h', kind: 'number', default: 2, axis: 'y', scope: 'type' }],
        }),
        null,
      )
      add(
        doc,
        ElementNode.parse({
          id: 'element_1',
          bimClass: 'building-element-proxy',
          parentId: 'level_0',
          containedIn: 'level_0',
          typeId: 'element-type_1',
          position: [2, between(0, 1), 3],
          params: { h: 2 },
          top,
        }),
      )
      edit('roof_1', {
        position: [between(-1, 1), between(-1, 1), between(-1, 1)],
        rotation: between(0, 3),
      })
      const line = () => [0, 1].map((t) => ({ t, height: between(0, 5) }))
      const scrambled = reopened(doc, (node) => ({
        top: { ...(node as WallNode).top, value: between(-5, 5) },
        ...(isGeneralElement(node)
          ? { params: { h: between(0, 5) } }
          : {
              height: pickOne([undefined, 0.01, 1, 2.7, 3.4, 9], random),
              topProfile: pickOne([undefined, line()], random),
            }),
      }))
      const { nodes } = doc.snapshot()
      for (const id of Object.keys(nodes))
        expect({ round, node: scrambled[id as AnyNodeId] }).toEqual({
          round,
          node: nodes[id as AnyNodeId]!,
        })
    }
  })
})

describe('doors and windows in a wall under a gable', () => {
  test('are held under its top where they stand', () => {
    const { doc, get } = house(40)
    const { nodes } = doc.snapshot()
    const wall = get('wall_gable')
    expect(getWallTopOver(wall, 'level_0', nodes, 0, 0, 6)).toBeCloseTo(2.7, 4)
    const window = clampWindowToWall(wall, 0.8, 3.7, 1, 1, nodes)
    expect(window.fits).toBe(true)
    expect(window.clampedY + 0.5).toBeLessThanOrEqual(
      getWallTopOver(wall, 'level_0', nodes, 0, window.clampedX - 0.5, window.clampedX + 0.5) +
        1e-4,
    )
    // A door of 3.5 m stands about the middle only, one of 6 m nowhere.
    const door = clampDoorToWall(wall, 0.6, 1, 3.5, undefined, nodes)
    expect(door.fits).toBe(true)
    expect(Math.abs(door.clampedX - 3)).toBeLessThan(1.6)
    expect(clampDoorToWall(wall, 3, 1, 6, undefined, nodes).fits).toBe(false)
    expect(() =>
      planWallOpening(nodes, { kind: 'door', wallId: wall.id, t: 0.5, width: 1, height: 6 }),
    ).toThrow()
    const [centres] = wallOpeningCentres(
      wall,
      [
        { t: 0, height: 2.7 },
        { t: 0.5, height: 5.7 },
        { t: 1, height: 2.7 },
      ],
      1.5,
      4.2,
      0.75,
      5.25,
    )
    expect(centres![0]).toBeCloseTo(2.25, 3)
    expect(centres![1]).toBeCloseTo(3.75, 3)
  })

  /** A house with a window of 1 m by 1 m in each of these walls. */
  const withWindows = (windows: Record<string, [string, number, number]>, pitch = 40) => {
    const scene = house(pitch)
    scene.edit('wall_free', { height: 6, endHeightOffset: 0.5 })
    for (const [id, [wall, x, y]] of Object.entries(windows))
      scene.doc.transact(local, (tx) =>
        tx.createNodes([
          {
            node: WindowNode.parse({ id, position: [x, y, 0], width: 1, height: 1 }),
            parentId: wall as AnyNodeId,
          },
        ]),
      )
    scene.doc.history.clear()
    return scene
  }

  test('are not covered by a roof coming down: the edit names the one in its way', () => {
    const { doc, edit } = withWindows({ window_1: ['wall_gable', 3, 3.7] })
    const before = doc.snapshot()
    for (const [id, data] of [
      ['rseg_1', { pitch: 5 }],
      ['rseg_1', { roofType: 'hip' }],
      ['roof_1', { position: [0, -1, 0] }],
      ['wall_gable', { top: undefined, height: undefined, topProfile: undefined }],
      ['window_1', { position: [3, 5, 0] }],
    ] as const) {
      expect(() => edit(id, data)).toThrow('window_1')
      expect(doc.snapshot()).toEqual(before)
    }
    edit('rseg_1', { pitch: 38 })
    edit('rseg_1', { pitch: 50 })
    // The roof and the window in one edit are judged together, as is what undo brings back.
    doc.transact(local, (tx) => {
      tx.updateNode('rseg_1' as AnyNodeId, { pitch: 10 })
      tx.updateNode('window_1' as AnyNodeId, { position: [3, 1.5, 0] })
    })
    doc.history.undo()
    expect(
      getWallTop(doc.get('wall_gable' as AnyNodeId) as WallNode, 'level_0', {}, 0, 0.5),
    ).toBeCloseTo(at(3, 50), 4)
  })

  test('are not cut by attaching their wall: that names the one in its way', () => {
    const attach =
      (y: number, x: number, offset = 0) =>
      () =>
        withWindows({ window_1: ['wall_free', x, y] }).edit('wall_free', {
          top: { ...under('roof_1'), offset },
        })
    expect(attach(4, 3)).not.toThrow()
    expect(attach(4, 3, -1)).toThrow('window_1')
    expect(attach(4, 5)).toThrow('window_1')
  })

  test('hold a roof up over a wall whose top is level under it', () => {
    const { edit } = withWindows({ window_1: ['wall_eave', 4, 1.9] })
    expect(() => edit('rseg_1', { roofType: 'flat' })).not.toThrow()
    expect(() => edit('roof_1', { position: [0, -0.7, 0] })).toThrow('window_1')
    expect(() => edit('roof_1', { position: [0, -0.1, 0] })).not.toThrow()
  })

  test('count with all that is over a door: a roof does not come down on its transom', () => {
    const { doc, edit } = house()
    doc.transact(local, (tx) =>
      tx.createNodes([
        {
          node: DoorNode.parse({
            id: 'door_1',
            position: [4, 1, 0],
            width: 0.9,
            height: 2,
            transomHeight: 0.5,
          }),
          parentId: 'wall_eave' as AnyNodeId,
        },
      ]),
    )
    expect(() => edit('roof_1', { position: [0, -0.5, 0] })).toThrow('door_1')
    expect(() => edit('roof_1', { position: [0, -0.15, 0] })).not.toThrow()
  })

  test('are not left behind the gable a roof closes once their wall is detached', () => {
    const detach = (y: number) => {
      const { edit, get } = withWindows({ window_1: ['wall_gable', 3, y] }, 35)
      return () => edit('wall_gable', releaseTop(get('wall_gable'), 'keep'))
    }
    // The gable starts at the storey's top, 2.7 m.
    expect(detach(3.6)).toThrow('window_1')
    expect(detach(2.4)).toThrow('window_1')
    expect(detach(1.5)).not.toThrow()
  })

  test('are not closed by a roof however their wall is turned from its gable, or they are raised', () => {
    const { doc, get, edit } = withWindows({ window_1: ['wall_gable', 3, 3.6] }, 35)
    const { start, end } = get('wall_gable')
    const before = doc.snapshot()
    expect(() => edit('wall_gable', { start: [4.25, start[1]], end: [3.75, end[1]] })).toThrow(
      'window_1',
    )
    expect(doc.snapshot()).toEqual(before)

    const low = withWindows({ window_1: ['wall_gable', 3, 1.5] }, 35)
    low.edit('wall_gable', releaseTop(low.get('wall_gable'), 'keep'))
    expect(() => low.edit('window_1', { position: [3, 3.6, 0] })).toThrow('window_1')
    expect(() => low.edit('window_1', { position: [3, 1.7, 0] })).not.toThrow()
  })

  test('that two people cut between them hold up nothing that is done after', () => {
    const scene = withWindows({ window_1: ['wall_gable', 3, 1.5] }, 40)
    // As a merge leaves it: the window went up while the roof came down.
    const merged = structuredClone(scene.doc.snapshot()) as any
    merged.nodes.window_1.position = [3, 4.2, 0]
    merged.nodes.rseg_1.pitch = 5
    const doc = new SceneDocument(merged)
    const edit = (id: string, data: object) =>
      doc.transact(local, (tx) => tx.updateNode(id as AnyNodeId, data))
    expect((doc.get('wall_gable' as AnyNodeId) as WallNode).height).toBeLessThan(3.1)
    for (const [id, data] of [
      ['wall_gable', { thickness: 0.3 }],
      ['rseg_1', { pitch: 4 }],
      ['roof_1', { position: [0, -0.2, 0] }],
      ['window_1', { width: 0.9 }],
      ['rseg_1', { pitch: 45 }],
    ] as const)
      expect(() => edit(id, data)).not.toThrow()
  })

  test('are cut by no undo or redo of an edit made before them: the step is refused whole', () => {
    const { doc, get, edit } = house(30)
    edit('rseg_1', { pitch: 45 })
    const window = WindowNode.parse({ id: 'window_1', position: [3, 4.6, 0], width: 1, height: 1 })
    const drawnByAnother = (scene: typeof doc) =>
      scene.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
        tx.createNodes([{ node: window, parentId: 'wall_gable' as AnyNodeId }]),
      )
    drawnByAnother(doc)
    const before = doc.snapshot()
    expect(() => doc.history.undo()).toThrow('window_1')
    expect(doc.snapshot()).toEqual(before)
    expect(get('wall_gable').top?.target).toBe('roof_1')

    const again = house(45)
    again.edit('rseg_1', { pitch: 30 })
    again.doc.history.undo()
    drawnByAnother(again.doc)
    expect(() => again.doc.history.redo()).toThrow('window_1')
    expect(again.get<RoofSegmentNode>('rseg_1').pitch).toBe(45)
  })

  test('that stood over a plain top before their wall was attached do not hold its undo', () => {
    const { doc, edit } = withWindows({ window_1: ['wall_free', 3, 3.4] })
    edit('wall_free', { height: 2.7, endHeightOffset: undefined })
    const before = doc.snapshot()
    edit('wall_free', { top: under('roof_1') })
    doc.history.undo()
    expect(doc.snapshot()).toEqual(before)
  })
})

describe('the top a wall has, in undo and redo beside somebody else', () => {
  const another = { origin: 'remote', history: 'ignore' } as const
  const change = (doc: SceneDocument, id: string, data: object) =>
    doc.transact(another, (tx) => tx.updateNode(id as AnyNodeId, data))
  const removed = (doc: SceneDocument, id: string) =>
    doc.transact(another, (tx) => tx.deleteNode(id as AnyNodeId))
  const topOf = ({ top, height, topProfile }: WallNode) => ({ top, height, topProfile })

  test('comes back as it was shown when the roof it followed is gone', () => {
    const { doc, get, edit } = house(45)
    const { height, topProfile } = get('wall_gable')
    edit('wall_gable', { top: undefined, height: 2.5, topProfile: undefined })
    removed(doc, 'roof_1')
    doc.history.undo()
    expect(topOf(get('wall_gable'))).toEqual({ top: undefined, height, topProfile })
    doc.history.redo()
    expect(topOf(get('wall_gable'))).toEqual({
      top: undefined,
      height: 2.5,
      topProfile: undefined,
    })
  })

  test('so does the top of a deleted wall, and one its roof was moved away from', () => {
    const { doc, get } = house(45)
    const { height, topProfile } = get('wall_gable')
    doc.transact(local, (tx) => tx.deleteNode('wall_gable' as AnyNodeId))
    removed(doc, 'roof_1')
    doc.history.undo()
    expect(topOf(get('wall_gable'))).toEqual({ top: undefined, height, topProfile })

    const far = house(45)
    far.edit('wall_gable', { top: undefined, height: 2.5, topProfile: undefined })
    change(far.doc, 'roof_1', { position: [0, 0, 40] })
    far.doc.history.undo()
    expect(topOf(far.get('wall_gable'))).toEqual({ top: undefined, height, topProfile })
  })

  test('stays whole as somebody else left it, and the rest of the step goes back', () => {
    const { doc, get } = house(45)
    const step = (data: object) =>
      doc.transact(local, (tx) => tx.updateNode('wall_free' as AnyNodeId, data))
    step({ height: 3 })
    step({ top: under('roof_1'), thickness: 0.25 })
    change(doc, 'wall_free', { top: undefined, height: 8, topProfile: undefined })
    doc.history.undo()
    expect(get('wall_free')).toMatchObject({ height: 8 })
    expect(get('wall_free').thickness).not.toBe(0.25)
    doc.history.undo()
    expect(topOf(get('wall_free'))).toEqual({ top: undefined, height: 8, topProfile: undefined })
    doc.history.redo(2)
    expect(get('wall_free')).toMatchObject({ height: 8, thickness: 0.25 })
    expect(get('wall_free').top).toBeUndefined()
  })

  test('has the slope somebody else gave it since: all of it is theirs', () => {
    const { doc, get, edit } = house(45)
    edit('wall_gable', { top: { target: 'level_0', feature: 'top', offset: 0 } })
    change(doc, 'wall_gable', { endHeightOffset: 1 })
    const theirs = get('wall_gable')
    doc.history.undo()
    expect(get('wall_gable')).toEqual(theirs)
    expect(theirs).toMatchObject({ endHeightOffset: 1, top: { target: 'level_0' } })
  })

  test("is not half another person's: a height typed before they attached the wall stays undone", () => {
    const { doc, get, edit } = house(45)
    edit('wall_free', { height: 3 })
    change(doc, 'wall_free', { top: under('roof_1') })
    const attached = topOf(get('wall_free'))
    doc.history.undo()
    expect(topOf(get('wall_free'))).toEqual(attached)
  })
})

describe('top history on a post and an enclosed space', () => {
  const peer = { origin: 'remote', history: 'ignore' } as const
  function setup() {
    const { doc, edit, get } = house(45)
    doc.transact(local, (tx) =>
      tx.createNodes([
        { node: ColumnNode.parse({ id: 'column_a', height: 5.8 }), parentId: 'level_0' },
        {
          node: ZoneNode.parse({
            id: 'zone_a',
            name: 'Hall',
            polygon: [
              [-2, -2],
              [2, -2],
              [2, 2],
              [-2, 2],
            ],
            top: under('roof_1'),
          }),
          parentId: 'level_0',
        },
      ]),
    )
    return { doc, edit, get }
  }
  test('undo after a peer deletes the roof restores the mean and the independent column height', () => {
    const { doc, get } = setup()
    const mean = computeRoomVolume(get<ZoneNode>('zone_a'), doc.snapshot().nodes)!.meanTopY
    expect(
      collectVerticalDatums(doc.snapshot().nodes, 'column_a', { forField: 'top' }).some(
        (d) => d.target === 'roof_1',
      ),
    ).toBe(false)
    doc.transact(local, (tx) => {
      tx.updateNode('zone_a', { top: { value: 2.5 } })
      tx.updateNode('column_a', { height: 2.5 })
    })
    doc.transact(peer, (tx) => tx.deleteNode('roof_1'))
    doc.history.undo()
    const reloaded = new SceneDocument(JSON.parse(JSON.stringify(doc.snapshot())))
    for (const d of [doc, reloaded]) {
      expect(d.get('zone_a')).toMatchObject({ top: { value: mean } })
      expect(d.get('column_a')).toMatchObject({ height: 5.8 })
    }
    doc.history.redo()
    expect(get('column_a').height).toBe(2.5)
    expect(get('zone_a').top).toEqual({ value: 2.5 })
  })
  test('a peer’s free height survives undo and redo of an attachment and rename', () => {
    const { doc, edit, get } = setup()
    edit('zone_a', { top: { value: 3 } })
    doc.transact(local, (tx) => {
      tx.updateNode('zone_a', { name: 'Local', top: under('roof_1') })
      tx.updateNode('column_a', { name: 'Local', height: 4 })
    })
    doc.transact(peer, (tx) => {
      tx.updateNode('zone_a', { top: { value: 8 } })
      tx.updateNode('column_a', { height: 8 })
    })
    for (const undo of [true, false]) {
      if (undo) doc.history.undo()
      else doc.history.redo()
      expect(get('zone_a').top).toEqual({ value: 8 })
      expect(get('column_a').height).toBe(8)
      for (const id of ['column_a', 'zone_a']) expect(get(id).name === 'Local').toBe(!undo)
    }
  })
})
