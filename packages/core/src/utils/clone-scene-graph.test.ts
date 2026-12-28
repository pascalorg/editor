import { describe, expect, test } from 'bun:test'
import { cloneNodesInto } from '../registry/subtree'
import { BuildingNode, LevelNode, UnitNode, ZoneNode } from '../schema'
import type { CollectionId } from '../schema/collections'
import type { SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { planNodeDeletion } from '../store/actions/node-actions'
import {
  cloneLevelSubtree,
  cloneSceneGraph,
  forkSceneGraph,
  remapNodeReferences,
  type SceneGraph,
} from './clone-scene-graph'

function makeNode(id: string, type: string, extra: Record<string, unknown> = {}): AnyNode {
  return {
    object: 'node',
    id,
    type,
    parentId: null,
    visible: true,
    metadata: {},
    ...extra,
  } as unknown as AnyNode
}

function makeSceneGraph(): SceneGraph {
  const site = makeNode('site_1', 'site', { children: ['level_1'] })
  const level = makeNode('level_1', 'level', {
    parentId: 'site_1',
    children: ['wall_1', 'scan_1', 'guide_1'],
  })
  const wall = makeNode('wall_1', 'wall', { parentId: 'level_1' })
  const scan = makeNode('scan_1', 'scan', { parentId: 'level_1', url: 'scan.glb' })
  const guide = makeNode('guide_1', 'guide', { parentId: 'level_1', url: 'guide.png' })

  return {
    nodes: {
      ['site_1' as AnyNodeId]: site,
      ['level_1' as AnyNodeId]: level,
      ['wall_1' as AnyNodeId]: wall,
      ['scan_1' as AnyNodeId]: scan,
      ['guide_1' as AnyNodeId]: guide,
    },
    rootNodeIds: ['site_1' as AnyNodeId],
    collections: {
      ['collection_1' as CollectionId]: {
        id: 'collection_1' as CollectionId,
        name: 'References',
        nodeIds: ['scan_1', 'guide_1'] as AnyNodeId[],
      },
    },
    materials: {
      ['mat_1' as SceneMaterialId]: {
        id: 'mat_1',
        name: 'Oak',
        material: { preset: 'wood' },
      },
    },
    installedPlugins: ['pascal:trees'],
  }
}

describe('scene material palette', () => {
  // Nodes reference materials through `slots` values shaped `scene:mat_…`.
  // Those are opaque strings to the node remapping, so the ids they point at
  // have to survive a clone unchanged or every reference dangles.
  test('cloneSceneGraph carries materials over with their ids intact', () => {
    const source = makeSceneGraph()
    const cloned = cloneSceneGraph(source)

    expect(cloned.materials).toEqual(source.materials)
  })

  test('cloneSceneGraph deep-copies materials', () => {
    const source = makeSceneGraph()
    const cloned = cloneSceneGraph(source)
    const material = cloned.materials?.['mat_1' as SceneMaterialId]
    expect(material).toBeDefined()
    if (!material) return

    material.name = 'Mutated'
    expect(source.materials?.['mat_1' as SceneMaterialId]?.name).toBe('Oak')
  })

  // A palette entry is authored content in its own right. Stripping the scan
  // node that happened to use it must not take the material with it.
  test('forkSceneGraph keeps materials when stripping scans', () => {
    const source = makeSceneGraph()
    const forked = forkSceneGraph(source)

    expect(forked.materials).toEqual(source.materials)
  })
})

describe('forkSceneGraph', () => {
  test('strips scan and guide nodes by default', () => {
    const forked = forkSceneGraph(makeSceneGraph())
    const nodes = Object.values(forked.nodes)

    expect(nodes.some((node) => node.type === 'scan')).toBe(false)
    expect(nodes.some((node) => node.type === 'guide')).toBe(false)
    expect(nodes.some((node) => node.type === 'wall')).toBe(true)
    expect(forked.collections).toEqual({})
    expect(forked.installedPlugins).toEqual(['pascal:trees'])
  })

  test('preserves scan and guide nodes when requested', () => {
    const forked = forkSceneGraph(makeSceneGraph(), { preserveScans: true })
    const nodes = Object.values(forked.nodes)

    expect(nodes.some((node) => node.type === 'scan')).toBe(true)
    expect(nodes.some((node) => node.type === 'guide')).toBe(true)
    expect(nodes.map((node) => node.id)).not.toContain('scan_1')
    expect(nodes.map((node) => node.id)).not.toContain('guide_1')
    expect(
      Object.values(forked.collections ?? {}).flatMap((collection) => collection.nodeIds),
    ).toHaveLength(2)
    expect(forked.installedPlugins).toEqual(['pascal:trees'])
  })

  test('an item in several collections keeps every membership on both sides', () => {
    const level = makeNode('level_1', 'level', { children: ['item_1'] })
    const item = makeNode('item_1', 'item', {
      parentId: 'level_1',
      collectionIds: ['collection_a', 'collection_b'],
    })
    const collection = (id: string) => ({
      id: id as CollectionId,
      name: id,
      nodeIds: ['item_1' as AnyNodeId],
    })
    const forked = forkSceneGraph({
      nodes: { ['level_1' as AnyNodeId]: level, ['item_1' as AnyNodeId]: item },
      rootNodeIds: ['level_1' as AnyNodeId],
      collections: {
        ['collection_a' as CollectionId]: collection('collection_a'),
        ['collection_b' as CollectionId]: collection('collection_b'),
      },
    })
    const forkedItem = Object.values(forked.nodes).find((node) => node.type === 'item')!
    const collections = Object.values(forked.collections ?? {})

    expect('collectionIds' in forkedItem && forkedItem.collectionIds).toEqual(
      collections.map((entry) => entry.id),
    )
    expect(collections.map((entry) => entry.nodeIds)).toEqual([[forkedItem.id], [forkedItem.id]])
  })
})

describe('construction-dimension clone references', () => {
  function sceneWithControlledDimensions(): SceneGraph {
    const site = makeNode('site_1', 'site', { children: ['level_1'] })
    const level = makeNode('level_1', 'level', {
      parentId: 'site_1',
      children: ['construction-dimension_foundation', 'construction-dimension_floor'],
    })
    const controller = makeNode('construction-dimension_foundation', 'construction-dimension', {
      name: 'Foundation controller',
      parentId: 'level_1',
      anchors: [
        [0, 0, 0],
        [4, 0, 0],
      ],
      controllingDimensionId: null,
    })
    const dependent = makeNode('construction-dimension_floor', 'construction-dimension', {
      name: 'Floor dependent',
      parentId: 'level_1',
      anchors: [
        [0, 0, 0],
        [4, 0, 0],
      ],
      controllingDimensionId: controller.id,
    })
    return {
      nodes: {
        [site.id]: site,
        [level.id]: level,
        [controller.id]: controller,
        [dependent.id]: dependent,
      },
      rootNodeIds: [site.id],
    }
  }

  test('remaps controller IDs in whole-scene clones', () => {
    const cloned = cloneSceneGraph(sceneWithControlledDimensions())
    const dimensions = Object.values(cloned.nodes).filter(
      (node) => node.type === 'construction-dimension',
    )
    const controller = dimensions.find((node) => node.name === 'Foundation controller')
    const dependent = dimensions.find((node) => node.name === 'Floor dependent')

    expect(controller?.type).toBe('construction-dimension')
    expect(dependent?.type).toBe('construction-dimension')
    if (
      controller?.type === 'construction-dimension' &&
      dependent?.type === 'construction-dimension'
    ) {
      expect(dependent.controllingDimensionId).toBe(controller.id)
    }
  })

  test('remaps controller IDs in level-subtree clones', () => {
    const scene = sceneWithControlledDimensions()
    const cloned = cloneLevelSubtree(scene.nodes, 'level_1' as AnyNodeId)
    const dimensions = cloned.clonedNodes.filter((node) => node.type === 'construction-dimension')
    const controller = dimensions.find((node) => node.name === 'Foundation controller')
    const dependent = dimensions.find((node) => node.name === 'Floor dependent')

    expect(controller?.type).toBe('construction-dimension')
    expect(dependent?.type).toBe('construction-dimension')
    if (
      controller?.type === 'construction-dimension' &&
      dependent?.type === 'construction-dimension'
    ) {
      expect(dependent.controllingDimensionId).toBe(controller.id)
    }
  })
})

describe('supportSlabId remap', () => {
  test('cloneSceneGraph remaps supportSlabId to the cloned slab id', () => {
    const level = makeNode('level_1', 'level', { children: ['slab_1', 'item_1'] })
    const slab = makeNode('slab_1', 'slab', { parentId: 'level_1' })
    const item = makeNode('item_1', 'item', { parentId: 'level_1', supportSlabId: 'slab_1' })

    const cloned = cloneSceneGraph({
      nodes: {
        ['level_1' as AnyNodeId]: level,
        ['slab_1' as AnyNodeId]: slab,
        ['item_1' as AnyNodeId]: item,
      },
      rootNodeIds: ['level_1' as AnyNodeId],
    })

    const clonedSlab = Object.values(cloned.nodes).find((node) => node.type === 'slab')!
    const clonedItem = Object.values(cloned.nodes).find((node) => node.type === 'item')!
    expect(clonedSlab.id).not.toBe('slab_1')
    expect((clonedItem as { supportSlabId?: string }).supportSlabId).toBe(clonedSlab.id)
  })

  test('cloneLevelSubtree remaps in-subtree hosts and preserves external references', () => {
    const level = makeNode('level_1', 'level', { children: ['slab_1', 'item_1', 'item_2'] })
    const slab = makeNode('slab_1', 'slab', { parentId: 'level_1' })
    const hosted = makeNode('item_1', 'item', { parentId: 'level_1', supportSlabId: 'slab_1' })
    const external = makeNode('item_2', 'item', {
      parentId: 'level_1',
      supportSlabId: 'slab_external',
    })

    const { clonedNodes, idMap } = cloneLevelSubtree(
      {
        ['level_1' as AnyNodeId]: level,
        ['slab_1' as AnyNodeId]: slab,
        ['item_1' as AnyNodeId]: hosted,
        ['item_2' as AnyNodeId]: external,
      },
      'level_1' as AnyNodeId,
    )

    const clonedHosted = clonedNodes.find((node) => node.id === idMap.get('item_1'))!
    const clonedExternal = clonedNodes.find((node) => node.id === idMap.get('item_2'))!
    expect((clonedHosted as { supportSlabId?: string }).supportSlabId).toBe(idMap.get('slab_1')!)
    expect((clonedExternal as { supportSlabId?: string }).supportSlabId).toBe('slab_external')
  })
})

test("a plugin's node, declaring nothing, goes with its wall and support when the storey is copied", () => {
  const nodes = {
    level_1: makeNode('level_1', 'level', { children: ['wall_1', 'slab_1', 'device_1'] }),
    wall_1: makeNode('wall_1', 'wall', { parentId: 'level_1' }),
    slab_1: makeNode('slab_1', 'slab', { parentId: 'level_1' }),
    device_1: makeNode('device_1', 'some-plugin:device', {
      parentId: 'level_1',
      wallId: 'wall_1',
      supportSlabId: 'slab_1',
    }),
  } as Record<AnyNodeId, AnyNode>
  const { clonedNodes, idMap } = cloneLevelSubtree(nodes, 'level_1' as AnyNodeId)
  const device = clonedNodes.find(({ id }) => id === idMap.get('device_1'))
  expect(device).toMatchObject({
    wallId: idMap.get('wall_1')!,
    supportSlabId: idMap.get('slab_1')!,
  })
  const left = planNodeDeletion({ nodes, rootNodeIds: ['level_1'], collections: {} } as never, [
    'slab_1' as AnyNodeId,
  ]).nodes['device_1' as AnyNodeId]!
  expect(left).toMatchObject({ wallId: 'wall_1' })
  expect('supportSlabId' in left).toBe(false)
})

describe('lean-to roof attachment remap', () => {
  test('remaps both host roof references in whole-scene and level clones', () => {
    const level = makeNode('level_1', 'level', {
      children: ['roof_1', 'leanto_1'],
    })
    const roof = makeNode('roof_1', 'roof', {
      parentId: 'level_1',
      children: ['roofseg_1'],
    })
    const segment = makeNode('roofseg_1', 'roof-segment', {
      parentId: 'roof_1',
    })
    const leanTo = makeNode('leanto_1', 'lean-to-extension', {
      parentId: 'level_1',
      hostRoofId: 'roof_1',
      hostRoofSegmentId: 'roofseg_1',
    })
    const nodes = {
      ['level_1' as AnyNodeId]: level,
      ['roof_1' as AnyNodeId]: roof,
      ['roofseg_1' as AnyNodeId]: segment,
      ['leanto_1' as AnyNodeId]: leanTo,
    }

    const whole = cloneSceneGraph({ nodes, rootNodeIds: ['level_1' as AnyNodeId] })
    const wholeRoof = Object.values(whole.nodes).find((node) => node.type === 'roof')!
    const wholeSegment = Object.values(whole.nodes).find((node) => node.type === 'roof-segment')!
    const wholeLeanTo = Object.values(whole.nodes).find(
      (node) => node.type === 'lean-to-extension',
    )! as unknown as { hostRoofId: string; hostRoofSegmentId: string }
    expect(wholeLeanTo.hostRoofId).toBe(wholeRoof.id)
    expect(wholeLeanTo.hostRoofSegmentId).toBe(wholeSegment.id)

    const levelClone = cloneLevelSubtree(nodes, 'level_1' as AnyNodeId)
    const levelLeanTo = levelClone.clonedNodes.find(
      (node) => node.type === 'lean-to-extension',
    )! as unknown as { hostRoofId: string; hostRoofSegmentId: string }
    expect(levelLeanTo.hostRoofId).toBe(levelClone.idMap.get('roof_1'))
    expect(levelLeanTo.hostRoofSegmentId).toBe(levelClone.idMap.get('roofseg_1'))
  })
})

describe('roof surface support remap', () => {
  test('remaps a mounted roof support segment in whole-scene and level clones', () => {
    const level = makeNode('level_1', 'level', {
      children: ['roof_host', 'roof_mounted'],
    })
    const host = makeNode('roof_host', 'roof', {
      parentId: 'level_1',
      children: ['rseg_host'],
    })
    const hostSegment = makeNode('rseg_host', 'roof-segment', {
      parentId: 'roof_host',
    })
    const mounted = makeNode('roof_mounted', 'roof', {
      parentId: 'level_1',
      support: {
        kind: 'roof',
        roofSegmentId: 'rseg_host',
        localPosition: [1, 2],
        curbHeight: 0.5,
      },
    })
    const nodes = {
      ['level_1' as AnyNodeId]: level,
      ['roof_host' as AnyNodeId]: host,
      ['rseg_host' as AnyNodeId]: hostSegment,
      ['roof_mounted' as AnyNodeId]: mounted,
    }

    const whole = cloneSceneGraph({ nodes, rootNodeIds: ['level_1' as AnyNodeId] })
    const wholeHostSegment = Object.values(whole.nodes).find(
      (node) => node.type === 'roof-segment',
    )!
    const wholeMounted = Object.values(whole.nodes).find(
      (node) => node.type === 'roof' && node.support?.kind === 'roof',
    )!
    expect(wholeMounted.type).toBe('roof')
    if (wholeMounted.type === 'roof' && wholeMounted.support.kind === 'roof') {
      expect(wholeMounted.support.roofSegmentId).toBe(wholeHostSegment.id)
    }

    const levelClone = cloneLevelSubtree(nodes, 'level_1' as AnyNodeId)
    const levelMounted = levelClone.clonedNodes.find(
      (node) => node.type === 'roof' && node.support?.kind === 'roof',
    )!
    expect(levelMounted.type).toBe('roof')
    if (levelMounted.type === 'roof' && levelMounted.support.kind === 'roof') {
      expect(levelMounted.support.roofSegmentId).toBe(levelClone.idMap.get('rseg_host'))
    }
  })
})

describe('unit member remap', () => {
  function unitScene(): SceneGraph {
    const building = BuildingNode.parse({})
    const lower = LevelNode.parse({ parentId: building.id })
    const upper = LevelNode.parse({ parentId: building.id, level: 1 })
    const first = ZoneNode.parse({ parentId: lower.id, name: 'Lower', polygon: [] })
    const second = ZoneNode.parse({ parentId: upper.id, name: 'Upper', polygon: [] })
    const unit = UnitNode.parse({
      parentId: building.id,
      members: [first.id, second.id, 'zone_missing'],
    })
    building.children = [lower.id, upper.id, unit.id]
    lower.children = [first.id]
    upper.children = [second.id]
    return {
      nodes: Object.fromEntries(
        [building, lower, upper, first, second, unit].map((node) => [node.id, node]),
      ),
      rootNodeIds: [building.id],
    }
  }

  for (const clone of [cloneSceneGraph, forkSceneGraph]) {
    test(`${clone.name} remaps member ids across levels and drops missing references`, () => {
      const source = unitScene()
      const before = structuredClone(source)
      const cloned = clone(source)
      const unit = Object.values(cloned.nodes).find((node) => node.type === 'unit')!
      const zones = Object.values(cloned.nodes).filter((node) => node.type === 'zone')
      const building = Object.values(cloned.nodes).find((node) => node.type === 'building')!
      expect(unit.members).toEqual(zones.map((zone) => zone.id))
      expect(unit.parentId).toBe(building.id)
      expect(building.children).toContain(unit.id)
      expect(unit.members.every((id) => source.nodes[id] === undefined)).toBe(true)
      expect(source).toEqual(before)
    })
  }

  test('level subtree clones expose the member id map without cloning building units', () => {
    const source = unitScene()
    const level = Object.values(source.nodes).find((node) => node.type === 'level')!
    const zone = Object.values(source.nodes).find(
      (node) => node.type === 'zone' && node.parentId === level.id,
    )!
    const clone = cloneLevelSubtree(source.nodes, level.id)
    expect(clone.clonedNodes.some((node) => node.type === 'unit')).toBe(false)
    expect(
      clone.clonedNodes.some(
        (node) => node.type === 'zone' && node.id === clone.idMap.get(zone.id),
      ),
    ).toBe(true)
  })
})

// A level duplicated kept its corner windows naming the originals: the copies rendered as two plain
// windows and could not be joined while the originals stood.
describe('corner window partner remap', () => {
  test('a level clone joins the copied sides to each other', () => {
    const level = makeNode('level_1', 'level', { children: ['wall_a', 'wall_b'] })
    const wallA = makeNode('wall_a', 'wall', { parentId: 'level_1', children: ['window_a'] })
    const wallB = makeNode('wall_b', 'wall', { parentId: 'level_1', children: ['window_b'] })
    const windowA = makeNode('window_a', 'window', {
      parentId: 'wall_a',
      corner: { end: 'end', partnerId: 'window_b', post: 'none' },
    })
    const windowB = makeNode('window_b', 'window', {
      parentId: 'wall_b',
      corner: { end: 'start', partnerId: 'window_a', post: 'none' },
    })
    const nodes = Object.fromEntries(
      [level, wallA, wallB, windowA, windowB].map((node) => [node.id, node]),
    ) as Record<AnyNodeId, AnyNode>

    const { clonedNodes, idMap } = cloneLevelSubtree(nodes, 'level_1' as AnyNodeId)
    const copyOf = (id: string) => clonedNodes.find((node) => node.id === idMap.get(id))
    expect(copyOf('window_a')).toMatchObject({ corner: { partnerId: idMap.get('window_b') } })
    expect(copyOf('window_b')).toMatchObject({ corner: { partnerId: idMap.get('window_a') } })
  })
})

test('whole-scene and level clones remap railing supports and stair destinations', () => {
  const level = makeNode('level_surface', 'level', {
    children: ['slab_surface', 'fence_surface', 'stair_surface'],
  })
  const slab = makeNode('slab_surface', 'slab', { parentId: level.id })
  const fence = makeNode('fence_surface', 'fence', {
    parentId: level.id,
    supportSurfaceNodeId: slab.id,
  })
  const stair = makeNode('stair_surface', 'stair', {
    parentId: level.id,
    destinationSurfaceId: slab.id,
  })
  const nodes = Object.fromEntries([level, slab, fence, stair].map((node) => [node.id, node]))
  for (const copy of [
    cloneSceneGraph({ nodes, rootNodeIds: [level.id] }).nodes,
    cloneLevelSubtree(nodes, level.id).clonedNodes,
  ]) {
    const entries = Object.values(copy)
    const copiedSlab = entries.find((node) => node.type === 'slab')!
    const copiedFence = entries.find((node) => node.type === 'fence')!
    const copiedStair = entries.find((node) => node.type === 'stair')!
    expect((copiedFence as unknown as { supportSurfaceNodeId: string }).supportSurfaceNodeId).toBe(
      copiedSlab.id,
    )
    expect((copiedStair as unknown as { destinationSurfaceId: string }).destinationSurfaceId).toBe(
      copiedSlab.id,
    )
    expect(copiedSlab.id).not.toBe(slab.id)
  }
})

test('fork updates internal BIM links in typed occurrences but keeps source identity', () => {
  const g = makeSceneGraph()
  const host = makeNode('furniture_a', 'furniture', {
    parentId: 'level_1',
    containedIn: 'level_1',
    children: [],
  })
  const tail = makeNode('outlet_b', 'outlet', {
    parentId: 'level_1',
    containedIn: 'level_1',
    children: [],
    metadata: {
      bim: {
        host: host.id,
        serves: host.id,
        deviceRef: host.id,
        importRoom: { zoneId: host.id, basis: 'import' },
        sourceId: host.id,
        ports: [{ connections: [{ nodeId: host.id, guid: 'external' }] }],
      },
    },
  })
  g.nodes[host.id] = host
  g.nodes[tail.id] = tail
  const level = g.nodes['level_1']
  if (level?.type === 'level') level.children.push(host.id, tail.id)
  const copies = Object.values(cloneSceneGraph(g).nodes)
  const newId = copies.find((n) => n.type === 'furniture')!.id
  expect(newId).not.toBe(host.id)
  expect(copies.find((n) => n.type === 'outlet')?.metadata.bim).toEqual({
    host: newId,
    serves: newId,
    deviceRef: newId,
    importRoom: { zoneId: newId, basis: 'import' },
    sourceId: host.id,
    ports: [{ connections: [{ nodeId: newId, guid: 'external' }] }],
  })
  expect(tail.metadata.bim).toMatchObject({ host: host.id })
})

test('legacy null metadata survives node remapping', () => {
  const node = makeNode('site_1', 'site', { metadata: null })
  expect(remapNodeReferences(node, new Map([['site_1', 'site_2']]))).toMatchObject({
    id: 'site_2',
    metadata: null,
  })
})

test('a whole copy follows every link, whatever is loaded, and copied nodes keep their text', () => {
  const level = LevelNode.parse({ id: 'level_a', children: ['page_a', 'symbol_a'] })
  const own = { object: 'node', parentId: level.id, visible: true, metadata: {} }
  const view = { ...own, id: 'view_a', type: 'test:view', parentId: 'page_a', subject: level.id }
  const lamp = { ...own, id: 'lamp_a', type: 'test:lamp' }
  const nodes = [
    level,
    { ...own, id: 'page_a', type: 'test:page', items: ['view_a'], children: ['view_a'] },
    view,
    lamp,
    { ...own, id: 'symbol_a', type: 'test:symbol', fixture: lamp.id, text: 'symbol_a' },
  ] as unknown as AnyNode[]
  const graph = {
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: [level.id],
  } as unknown as SceneGraph
  const copied = Object.values(cloneSceneGraph(graph).nodes) as never as Record<string, unknown>[]
  const one = (type: string) => copied.find((node) => node.type === type)!
  expect(one('test:page').items).toEqual([one('test:view').id])
  expect(one('test:view').subject).toBe(one('level').id)
  expect(one('test:symbol').fixture).toBe(one('test:lamp').id)

  // Nodes copied out of it follow the links that are declared, and no text that reads like an id.
  const symbol = { ...nodes.at(-1)!, lines: [level.id] } as AnyNode
  const { nodes: copies } = cloneNodesInto([symbol, lamp as unknown as AnyNode], {
    rootId: symbol.id,
    parents: new Map([symbol.id, lamp.id].map((id) => [id, 'level_b'])) as never,
  })
  for (const copy of copies) expect(copy.parentId).toBe('level_b')
  const kept = { fixture: lamp.id, text: 'symbol_a', lines: [level.id] }
  expect(copies[0]).toMatchObject(kept as object)
})

test('a copy of an object of an unknown kind stays on its wall and on its roof', () => {
  const own = { object: 'node', parentId: 'level_a', visible: true, metadata: {} }
  const device = { wallId: 'wall_a', wallT: 0.25, side: 'b', position: [0, 0, 0] }
  const nodes = [
    LevelNode.parse({ id: 'level_a', children: ['wall_a', 'device_a', 'vent_a'] }),
    { ...own, id: 'wall_a', type: 'test:wall' },
    { ...own, ...device, id: 'device_a', type: 'test:device' },
    { ...own, id: 'vent_a', type: 'test:vent', roofSegmentId: 'wall_a', roofFace: 'front' },
    { ...own, ...device, id: 'left_a', type: 'test:left', wallId: 'wall_gone' },
  ] as unknown as AnyNode[]
  const graph = {
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: ['level_a'],
  } as unknown as SceneGraph
  const [, wall, copy, vent, left] = Object.values(cloneSceneGraph(graph).nodes)
  expect(copy).toMatchObject({ wallId: wall!.id, wallT: 0.25, side: 'b' } as object)
  expect(vent).toMatchObject({ roofSegmentId: wall!.id, roofFace: 'front' } as object)
  expect(left).not.toHaveProperty('wallId')
})

test('a pipe drawn on a wall is on the copy of that wall in a copied storey', () => {
  const own = { object: 'node', parentId: 'level_a', visible: true, metadata: {} }
  const nodes = {
    level_a: LevelNode.parse({ id: 'level_a', children: ['wall_a', 'pipe_a'] }),
    wall_a: { ...own, id: 'wall_a', type: 'wall', start: [0, 0], end: [4, 0] },
    pipe_a: { ...own, id: 'pipe_a', type: 'pipe-segment', wallAttachment: { wallId: 'wall_a' } },
  } as unknown as Record<AnyNodeId, AnyNode>
  const { clonedNodes, idMap } = cloneLevelSubtree(nodes, 'level_a' as AnyNodeId)
  expect(clonedNodes.at(-1)).toMatchObject({
    wallAttachment: { wallId: idMap.get('wall_a') },
  } as object)
})
