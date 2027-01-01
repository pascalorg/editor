import { describe, expect, it } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { isolatedZoneHiddenIds } from '@pascal-app/core/agent-operations'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, Group, Matrix4, Mesh, MeshStandardMaterial } from 'three'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { registerCompiledFrameSync } from '../../lib/compiled-frame-sync'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { heldReasons, hideFromScene, sceneMaskIgnoring } from '../../lib/scene-visibility'
import useViewer from '../../store/use-viewer'
import { createRoomIsolationController, RoomIsolationSystem } from './room-isolation-system'

function twoRoomScene(): Record<AnyNodeId, AnyNode> {
  const bldg = BuildingNode.parse({ id: 'building_1', children: ['level_0', 'level_1'] })
  const lv0 = LevelNode.parse({
    id: 'level_0',
    parentId: bldg.id,
    level: 0,
    children: [
      'zone_a',
      'zone_b',
      'wall_a_left',
      'wall_mid',
      'wall_b_right',
      'item_in_a',
      'item_in_b',
    ],
  })
  const lv1 = LevelNode.parse({ id: 'level_1', parentId: bldg.id, level: 1, children: [] })
  const zoneA = ZoneNode.parse({
    id: 'zone_a',
    parentId: lv0.id,
    name: 'Living Room',
    polygon: [
      [0, 0],
      [5, 0],
      [5, 4],
      [0, 4],
    ],
  })
  const zoneB = ZoneNode.parse({
    id: 'zone_b',
    parentId: lv0.id,
    name: 'Bedroom',
    polygon: [
      [5, 0],
      [10, 0],
      [10, 4],
      [5, 4],
    ],
  })
  const wallALeft = WallNode.parse({
    id: 'wall_a_left',
    parentId: lv0.id,
    start: [0, 0],
    end: [0, 4],
  })
  const wallMid = WallNode.parse({
    id: 'wall_mid',
    parentId: lv0.id,
    start: [5, 0],
    end: [5, 4],
  })
  const wallBRight = WallNode.parse({
    id: 'wall_b_right',
    parentId: lv0.id,
    start: [10, 0],
    end: [10, 4],
  })
  const itemInA = ItemNode.parse({
    id: 'item_in_a',
    parentId: lv0.id,
    position: [2.5, 0, 2],
    asset: {
      id: 'sofa',
      category: 'furniture',
      name: 'Sofa',
      dimensions: [2, 0.8, 1],
      src: '/items/sofa.glb',
      thumbnail: '/items/sofa.png',
    },
  })
  const itemInB = ItemNode.parse({
    id: 'item_in_b',
    parentId: lv0.id,
    position: [8, 0, 2],
    asset: {
      id: 'bed',
      category: 'furniture',
      name: 'Bed',
      dimensions: [2, 0.6, 2],
      src: '/items/bed.glb',
      thumbnail: '/items/bed.png',
    },
  })
  return Object.fromEntries(
    [bldg, lv0, lv1, zoneA, zoneB, wallALeft, wallMid, wallBRight, itemInA, itemInB].map((n) => [
      n.id,
      n,
    ]),
  ) as Record<AnyNodeId, AnyNode>
}

describe('RoomIsolationSystem & useViewer.isolatedZoneId', () => {
  it('hides ordinary and compiled objects/storeys via room-isolated holds, caches membership, and restores cleanly', () => {
    const nodes = twoRoomScene()
    const hidden = isolatedZoneHiddenIds(nodes, 'level_0', 'zone_a')
    expect(hidden).toContain('level_1')
    expect(hidden).toContain('zone_b')
    expect(hidden).toContain('wall_b_right')
    expect(hidden).toContain('item_in_b')
    expect(hidden).not.toContain('zone_a')
    expect(hidden).not.toContain('wall_a_left')
    expect(hidden).not.toContain('wall_mid')
    expect(hidden).not.toContain('item_in_a')

    const lv0Obj = new Group()

    // Wire a real RenderCompiler for compiled item_in_b and the walls on level_0, and a compiled
    // node on level_1.
    const compiledRoot = new Group()
    const compiler = new RenderCompiler(compiledRoot)
    const disconnectCompiler = compiler.connectRegistry(sceneRegistry)
    const box = new BoxGeometry(1, 1, 1)
    const pos = box.getAttribute('position')
    const norm = box.getAttribute('normal')
    const idx = box.getIndex()
    const mat = new MeshStandardMaterial()
    const revision = { epoch: 'iso', sequence: 1 }
    compiler.expectRevision(revision)
    compiler.apply({
      revision,
      upsert: [
        {
          key: 'item_in_b#0',
          nodeId: 'item_in_b',
          nodeType: 'item',
          storeyId: 'level_0',
          address: 'body',
          geometryHash: 'unit-box',
          material: mat,
          matrix: new Matrix4(),
          part: {
            positions: new Float32Array(pos.array),
            normals: new Float32Array(norm.array),
            indices: idx ? new Uint16Array(idx.array) : undefined,
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            castShadow: true,
            receiveShadow: true,
          },
        },
        ...['wall_a_left', 'wall_mid', 'wall_b_right'].map((nodeId) => ({
          key: `${nodeId}#0`,
          nodeId,
          nodeType: 'wall',
          storeyId: 'level_0',
          address: 'body',
          geometryHash: 'unit-box',
          material: mat,
          matrix: new Matrix4(),
          part: {
            positions: new Float32Array(pos.array),
            normals: new Float32Array(norm.array),
            indices: idx ? new Uint16Array(idx.array) : undefined,
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            castShadow: true,
            receiveShadow: true,
          },
        })),
        {
          key: 'upper_compiled#0',
          nodeId: 'upper_compiled',
          nodeType: 'item',
          storeyId: 'level_1',
          address: 'body',
          geometryHash: 'unit-box',
          material: mat,
          matrix: new Matrix4(),
          part: {
            positions: new Float32Array(pos.array),
            normals: new Float32Array(norm.array),
            indices: idx ? new Uint16Array(idx.array) : undefined,
            bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
            castShadow: true,
            receiveShadow: true,
          },
        },
      ],
    })

    const objects = new Map<string, Group>()
    for (const id of Object.keys(nodes)) {
      if (compiler.standIns.has(id)) continue
      const g = id === 'level_0' ? lv0Obj : new Group()
      objects.set(id, g)
      sceneRegistry.nodes.set(id, g)
    }

    const stopSync = registerCompiledFrameSync({
      pending: () => 0,
      settle: async () => {},
      sync: () => {
        for (const [storeyId] of compiler.storeys) {
          const source = sceneRegistry.nodes.get(storeyId)
          if (!source) continue
          compiler.setVisibility('storey', storeyId, {
            visible: source.visible,
            mask: sceneMaskIgnoring(source, ['isolated', 'xray']),
          })
        }
      },
      storeyGroup: (id) => compiler.storeys.get(id),
      compiledRoot: () => compiledRoot,
    })

    const walls = {
      left: compiler.standIns.get('wall_a_left')!,
      mid: compiler.standIns.get('wall_mid')!,
      right: compiler.standIns.get('wall_b_right')!,
    }
    // Another live hold on a retained wall must be preserved.
    hideFromScene(walls.mid, 'shadow-only')

    let computeCalls = 0
    const controller = createRoomIsolationController({
      computeHiddenIds: (n, l, z) => {
        computeCalls++
        return isolatedZoneHiddenIds(n, l, z)
      },
    })
    try {
      expect(controller.reconcile('zone_a', nodes)).toBe(true)
      expect(computeCalls).toBe(1)

      // Repeated reconcile with identical (isolatedZoneId, nodes) uses cached semantic membership.
      controller.reconcile('zone_a', nodes)
      expect(computeCalls).toBe(1)

      // Ordinary objects are hidden via 'room-isolated' without mutating authored `.visible`.
      expect(objects.get('level_1')!.visible).toBe(true)
      expect(objects.get('level_1')!.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(objects.get('zone_b')!.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(walls.right.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(objects.get('item_in_a')!.layers.isEnabled(SCENE_LAYER)).toBe(true)

      // Compiled stand-in on level_0 AND compiled storey for level_1 are hidden in RenderCompiler.
      const standInB = compiler.standIns.get('item_in_b')!
      expect(standInB.layers.isEnabled(SCENE_LAYER)).toBe(false)
      const visibility = compiler as unknown as {
        nodeVisibility: Map<string, { mask?: number }>
        storeyVisibility: Map<string, { mask?: number }>
      }
      expect(visibility.nodeVisibility.get('item_in_b')?.mask).toBe(0)
      expect(visibility.storeyVisibility.get('level_1')?.mask).toBe(0)

      expect(walls.left.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(heldReasons(walls.mid)?.has('shadow-only')).toBe(true)
      expect(walls.mid.layers.isEnabled(SHADOW_ONLY_LAYER)).toBe(true)

      // Switching from zone_a -> zone_b hides the wall of the first room and shows the second's.
      expect(controller.reconcile('zone_b', nodes)).toBe(true)
      expect(computeCalls).toBe(2)
      expect(heldReasons(walls.left)?.has('room-isolated')).toBe(true)
      expect(walls.right.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(standInB.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(visibility.nodeVisibility.get('item_in_b')?.mask).toBe(1 << SCENE_LAYER)

      controller.reconcile(null, nodes)
      expect(objects.get('level_1')!.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(objects.get('zone_b')!.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(objects.get('item_in_a')!.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(standInB.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(visibility.storeyVisibility.get('level_1')?.mask).toBe(1 << SCENE_LAYER)
      expect(walls.left.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(walls.right.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(heldReasons(walls.mid)?.has('shadow-only')).toBe(true)
    } finally {
      controller.restoreAll()
      stopSync()
      compiler.clear()
      disconnectCompiler()
      for (const id of objects.keys()) sceneRegistry.nodes.delete(id)
    }
  })

  it('toggles isolatedZoneId from selection.zoneId in useViewer', () => {
    useViewer.setState({
      isolatedZoneId: null,
      selection: {
        buildingId: 'building_1',
        levelId: 'level_0',
        zoneId: 'zone_a',
        selectedIds: [],
      },
    })
    useViewer.getState().toggleIsolateSelectedZone()
    expect(useViewer.getState().isolatedZoneId).toBe('zone_a')
    useViewer.getState().toggleIsolateSelectedZone()
    expect(useViewer.getState().isolatedZoneId).toBeNull()
  })

  it('renders on a scene edit only while a room is isolated', async () => {
    const scene = useScene.getState()
    const viewer = useViewer.getState()
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    env.IS_REACT_ACT_ENVIRONMENT = true
    let renders = 0
    const nodes = twoRoomScene()
    useScene.setState({ nodes })
    useViewer.setState({ isolatedZoneId: null })
    const renderer = await create(
      // Its hooks run as this component's own, so a render of one is a render of the other.
      createElement(function Counted() {
        renders++
        return RoomIsolationSystem()
      }),
    )
    let edits = 0
    const edit = () =>
      act(async () => {
        const { nodes: now } = useScene.getState()
        const item = { ...now['item_in_a' as AnyNodeId]!, name: `Edit ${++edits}` } as AnyNode
        useScene.setState({ nodes: { ...now, [item.id]: item } })
      })
    try {
      renders = 0
      await edit()
      expect(renders).toBe(0)
      await act(async () => useViewer.setState({ isolatedZoneId: 'zone_a' }))
      renders = 0
      await edit()
      expect(renders).toBe(1)
    } finally {
      await renderer.unmount()
      delete env.IS_REACT_ACT_ENVIRONMENT
      useViewer.setState(viewer, true)
      useScene.setState(scene, true)
    }
  })

  it('isolates a custom-outline plugin room without clearing isolatedZoneId', () => {
    const restoreRegistry = nodeRegistry._snapshot()
    const viewerBefore = useViewer.getState()
    const customRoom = {
      id: 'plugin_room_a',
      object: 'node',
      type: 'custom:room',
      name: 'Studio',
      parentId: 'level_0',
      visible: true,
      outline: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    } as unknown as AnyNode
    const base = twoRoomScene()
    const nodes: Record<string, AnyNode> = {
      ...base,
      [customRoom.id]: customRoom,
    }
    const levelObj = new Group()
    const roomObj = new Group()
    const itemA = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
    const itemB = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
    const level1Obj = new Group()
    sceneRegistry.nodes.set('level_0', levelObj)
    sceneRegistry.nodes.set(customRoom.id, roomObj)
    sceneRegistry.nodes.set('item_in_a', itemA)
    sceneRegistry.nodes.set('item_in_b', itemB)
    sceneRegistry.nodes.set('level_1', level1Obj)

    const controller = createRoomIsolationController()
    try {
      nodeRegistry._register({
        kind: 'custom:room',
        schemaVersion: 1,
        capabilities: {
          encloses: (node: AnyNode) => ({
            part: 'room',
            polygon: (node as unknown as { outline: [number, number][] }).outline,
            holes: [],
            open: false,
            floored: true,
          }),
        },
      } as never)
      useViewer.setState({ isolatedZoneId: customRoom.id as ZoneNode['id'] })
      expect(controller.reconcile(customRoom.id, nodes)).toBe(true)
      expect(useViewer.getState().isolatedZoneId).toBe(customRoom.id as ZoneNode['id'])
      expect(itemA.layers.isEnabled(SCENE_LAYER)).toBe(true)
      expect(itemB.layers.isEnabled(SCENE_LAYER)).toBe(false)
      expect(level1Obj.layers.isEnabled(SCENE_LAYER)).toBe(false)
    } finally {
      controller.restoreAll()
      restoreRegistry()
      useViewer.setState(viewerBefore, true)
      for (const id of ['level_0', customRoom.id, 'item_in_a', 'item_in_b', 'level_1']) {
        sceneRegistry.nodes.delete(id)
      }
    }
  })
})
