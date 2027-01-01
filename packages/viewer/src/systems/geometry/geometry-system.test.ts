// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  cutterContextNodes,
  ElementNode,
  ElementTypeNode,
  LevelNode,
  nodeRegistry,
  RockNode,
  SiteNode,
  SlabNode,
  sceneRegistry,
  TreeNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  withHostedCutterHoles,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three'
import { resolveMaterialRef } from '../../lib/materials'
import {
  buildGeometryContext,
  changedSceneMaterialIds,
  disposeGeometryChildren,
  type GeometryBuildCacheEntry,
  GeometrySystem,
  markGeometryBuildOutput,
  sceneMaterialDependents,
  shouldReuseGeometryBuild,
} from './geometry-system'

test('geometry contexts resolve same-kind siblings once, on demand, with live overrides', () => {
  const site = SiteNode.parse({ id: 'site_lazy' })
  const tree = TreeNode.parse({ id: 'tree_self', parentId: site.id, heightM: 8 })
  const peer = TreeNode.parse({ id: 'tree_peer', parentId: site.id, heightM: 5 })
  let reads = 0
  const nodes: Record<string, AnyNode> = {
    [site.id]: { ...site, children: [tree.id, peer.id] },
    [tree.id]: tree,
    get [peer.id]() {
      reads++
      return peer
    },
  }
  const ctx = buildGeometryContext(tree, nodes, undefined, {})
  expect(reads).toBe(0)
  useLiveNodeOverrides.getState().set(peer.id, { heightM: 12 })
  try {
    expect(ctx.siblings).toMatchObject([{ id: peer.id, heightM: 12 }])
    expect(ctx.siblings).toBe(ctx.siblings)
    expect(reads).toBe(1)
  } finally {
    useLiveNodeOverrides.getState().clear(peer.id)
  }
})

describe('markGeometryBuildOutput', () => {
  test('glass slots in a geometry build stop casting without changing receiving', () => {
    const root = new Group()
    const panel = new Mesh(
      new BoxGeometry(),
      resolveMaterialRef('library:preset-glass', undefined)!,
    )
    const opaque = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    panel.castShadow = opaque.castShadow = true
    panel.receiveShadow = true
    opaque.receiveShadow = false
    root.add(panel, opaque)
    markGeometryBuildOutput(root)
    expect(panel.castShadow).toBe(false)
    expect(panel.receiveShadow).toBe(true)
    expect(opaque.castShadow).toBe(true)
    expect(opaque.receiveShadow).toBe(false)
  })

  test('marks nested builder meshes for slot paint preview', () => {
    const root = new Group()
    const nested = new Group()
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial())
    mesh.userData.slotId = 'appliance'
    nested.add(mesh)
    root.add(nested)

    markGeometryBuildOutput(root)

    expect(root.userData.__fromGeometry).toBe(true)
    expect(nested.userData.__fromGeometry).toBe(true)
    expect(mesh.userData.__fromGeometry).toBe(true)
    expect(mesh.userData.slotId).toBe('appliance')
  })
})

describe('shouldReuseGeometryBuild', () => {
  test('rebuilds when the same node id remounts into a new group with the same key', () => {
    const cache = new Map<string, GeometryBuildCacheEntry>()
    const firstGroup = new Group()
    const remountedGroup = new Group()

    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(false)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(true)
    disposeGeometryChildren(firstGroup)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', firstGroup, 'same-key')).toBe(false)
    expect(shouldReuseGeometryBuild(cache, 'duct_1', remountedGroup, 'same-key')).toBe(false)
  })
})

test('geometry level work starts on mount and leaves compiler backlog dirty', async () => {
  const original = useScene.getState()
  const restore = nodeRegistry._snapshot()
  let groups = 0
  nodeRegistry._register({
    kind: 'wall',
    elementBase: true,
    schemaVersion: 13,
    computeLevelData: () => groups++,
    geometry: () => new Group(),
  } as never)
  const walls = Array.from({ length: 128 }, (_, i) =>
    WallNode.parse({ id: `wall_backlog_${i}`, start: [0, i], end: [5, i] }),
  )
  const first = walls[0]!.id
  const standIn = new Group()
  standIn.userData.compilerStandIn = true
  sceneRegistry.nodes.set(first, standIn)
  useScene.setState({
    nodes: Object.fromEntries(walls.map((wall) => [wall.id, wall])),
    rootNodeIds: walls.map((wall) => wall.id),
    dirtyNodes: new Set(walls.map((wall) => wall.id)),
  })
  const cancel = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame ??= () => {}
  // A frame builds for a few milliseconds and leaves the rest to the next: here none pass.
  const clock = spyOn(performance, 'now').mockReturnValue(0)
  const view = await create(createElement(GeometrySystem))
  try {
    await view.advanceFrames(5, 0.016)
    expect(groups).toBe(0)
    expect(useScene.getState().dirtyNodes.has(first)).toBe(true)
    sceneRegistry.nodes.set(first, new Group())
    await view.advanceFrames(1, 0.016)
    expect(groups).toBe(1)
    expect(useScene.getState().dirtyNodes.has(first)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(walls[1]!.id)).toBe(true)
  } finally {
    clock.mockRestore()
    await view.unmount()
    if (!cancel) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
    sceneRegistry.nodes.delete(first)
    restore()
    useScene.setState(original, true)
  }
})

describe('disposeGeometryChildren', () => {
  test('a disposed builder child is left detached, and a React-managed child stays', () => {
    const group = new Group()
    const built = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    markGeometryBuildOutput(built)
    const managed = new Group()
    group.add(built, managed)

    disposeGeometryChildren(group)

    // A builder frees a shared lease once its output has no parent: it must not keep one.
    expect(built.parent).toBeNull()
    expect(group.children).toEqual([managed])
  })
})

describe('buildGeometryContext', () => {
  const site = SiteNode.parse({ id: 'site_frame_record' })
  const tree = TreeNode.parse({ id: 'tree_frame_record', parentId: site.id, heightM: 8 })
  const nodes = {
    [site.id]: { ...site, children: [tree.id] },
    [tree.id]: tree,
  } as Record<string, AnyNode>

  test('offers the frame record only while no override is in flight', () => {
    const calm = buildGeometryContext(tree, nodes, undefined, {} as never)
    expect(calm.frameNodes).toBe(nodes)
    expect(calm.sceneNodes).toBe(nodes)

    useLiveNodeOverrides.getState().set(tree.id, { heightM: 12 })
    try {
      const dragging = buildGeometryContext(tree, nodes, undefined, {} as never)
      // `resolve` now answers with the dragged node, which the record does not hold.
      expect(dragging.resolve<TreeNode>(tree.id)?.heightM).toBe(12)
      expect(dragging.frameNodes).toBeUndefined()
      expect(dragging.sceneNodes).toBe(nodes)
    } finally {
      useLiveNodeOverrides.getState().clearAll()
    }
  })

  test('byKind follows the supplied record, also while a live override withholds frameNodes', () => {
    const site = SiteNode.parse({})
    const building = BuildingNode.parse({ parentId: site.id })
    const level = LevelNode.parse({ parentId: building.id, level: 0 })
    const rock = RockNode.parse({
      parentId: site.id,
      polygon: [
        [6, 6],
        [10, 6],
        [10, 10],
        [6, 10],
      ],
      height: 2.4,
    })
    const slab = (elevation: number) =>
      SlabNode.parse({
        parentId: level.id,
        polygon: [
          [4, 4],
          [12, 4],
          [12, 12],
          [4, 12],
        ],
        elevation,
      })
    const low = slab(1)
    const high = slab(6)
    const nodes: Record<string, AnyNode> = {
      [site.id]: { ...site, children: [building.id, rock.id] } as AnyNode,
      [building.id]: { ...building, children: [level.id] } as AnyNode,
      [level.id]: { ...level, children: [low.id, high.id] } as AnyNode,
      [low.id]: low,
      [high.id]: high,
      [rock.id]: rock,
    }
    // The active document holds none of it.
    const snapshot = useScene.document.snapshot()
    useScene.document.load({
      ...snapshot,
      nodes: { [site.id]: site } as never,
      rootNodeIds: [site.id],
    })
    useLiveNodeOverrides.getState().set(rock.id, { height: 2.4 })
    try {
      const context = (node: AnyNode) => buildGeometryContext(node, nodes, undefined, {} as never)
      expect(context(low).frameNodes).toBeUndefined()
      expect(context(low).byKind?.('rock')).toEqual([rock])
      const holes = (node: SlabNode) =>
        withHostedCutterHoles(node, cutterContextNodes(node, context(node))).holes
      expect(holes(low)).toHaveLength(1)
      expect(holes(high)).toHaveLength(0)
    } finally {
      useLiveNodeOverrides.getState().clearAll()
      useScene.document.load(snapshot)
    }
  })
})

describe('scene material invalidation', () => {
  const paint = (color: string) => ({ material: { properties: { color } } })
  const shelf = (id: string, slots?: Record<string, string>) =>
    ({ id, type: 'shelf', slots }) as unknown as AnyNode
  const nodes = [
    shelf('shelf_a', { board: 'scene:mat_a' }),
    shelf('shelf_b', { board: 'scene:mat_b' }),
    shelf('shelf_both', { board: 'scene:mat_b', trim: 'scene:mat_a' }),
    shelf('shelf_library', { board: 'library:preset-glass' }),
    shelf('shelf_colour', { board: '#cccccc' }),
    shelf('shelf_bare'),
  ]

  test('repainting scene:mat_a rebuilds only the nodes that reference it', () => {
    const before = { mat_a: paint('#aa0000'), mat_b: paint('#0000aa') }
    const after = { ...before, mat_a: paint('#00aa00') }
    const changed = changedSceneMaterialIds(before, after)
    expect([...changed]).toEqual(['mat_a'])
    expect(sceneMaterialDependents(nodes, changed)).toEqual(['shelf_a', 'shelf_both'])
  })

  test('a record replaced without a changed material rebuilds nothing', () => {
    const before = { mat_a: paint('#aa0000'), mat_b: paint('#0000aa') }
    const changed = changedSceneMaterialIds(before, { ...before })
    expect(changed.size).toBe(0)
    expect(sceneMaterialDependents(nodes, changed)).toEqual([])
  })

  test('adding and removing a material reach its references and no other', () => {
    const mat_b = paint('#0000aa')
    const added = changedSceneMaterialIds({ mat_b }, { mat_b, mat_a: paint('#aa0000') })
    expect(sceneMaterialDependents(nodes, added)).toEqual(['shelf_a', 'shelf_both'])
    const removed = changedSceneMaterialIds({ mat_b, mat_c: paint('#ffffff') }, { mat_b })
    expect([...removed]).toEqual(['mat_c'])
    expect(sceneMaterialDependents(nodes, removed)).toEqual([])
  })

  test('an id that prefixes another is not mistaken for it', () => {
    const changed = changedSceneMaterialIds({ mat: paint('#111111') }, { mat: paint('#222222') })
    expect(sceneMaterialDependents(nodes, changed)).toEqual([])
  })

  describe('stored element meshes', () => {
    const mesh = (slot: { materialRef?: string; fallbackRef?: string }) => ({
      kind: 'mesh' as const,
      plainGeometry: {
        geometryHash: 'mesh',
        bounds: [0, 0, 0, 1, 1, 1],
        materialSlots: [{ slotId: 'body', ...slot }],
        parts: [],
      },
    })
    const box = { kind: 'recipe' as const, recipeId: 'pascal:box', version: 1 }
    const element = (input: Record<string, unknown>) =>
      ElementNode.parse({ bimClass: 'column', containedIn: null, ...input })
    const elementType = (id: string, input: Record<string, unknown>) =>
      ElementTypeNode.parse({ id: `element-type_${id}`, bimClass: 'column', ...input })
    const mat_a = new Set(['mat_a'])

    test('a mesh painted through its own material slots follows that material', () => {
      const own = element({ shapeSource: mesh({ materialRef: 'scene:mat_a' }) })
      const fallback = element({
        shapeSource: mesh({ materialRef: 'library:preset-glass', fallbackRef: 'scene:mat_a' }),
      })
      const other = element({ shapeSource: mesh({ materialRef: 'scene:mat_b' }) })
      expect(sceneMaterialDependents([own, fallback, other], mat_a)).toEqual([own.id, fallback.id])
    })

    test('an element follows the mesh of its type, of a part, and of a part type', () => {
      const painted = mesh({ materialRef: 'scene:mat_a' })
      const typed = elementType('typed', { shapeSource: painted })
      const partType = elementType('part', { shapeSource: painted })
      const part = {
        bimClass: 'column',
        namePattern: 'Pier',
        localPosition: [0, 0, 0],
        localRotation: [0, 0, 0],
      }
      const inline = elementType('inline', {
        shapeSource: box,
        parts: [{ ...part, partId: 'pier', shape: painted }],
      })
      const assembled = elementType('assembled', {
        shapeSource: box,
        parts: [{ ...part, partId: 'pier', typeId: partType.id }],
      })
      const plain = elementType('plain', { shapeSource: box })
      const of = (type: { id: string }) => element({ typeId: type.id })
      const elements = [of(typed), of(inline), of(assembled), of(plain)]
      // Types travel with the scanned record: nothing here is in the active document.
      const record = [...elements, typed, partType, inline, assembled, plain]
      expect(sceneMaterialDependents(record, mat_a)).toEqual(
        elements.slice(0, 3).map((node) => node.id),
      )
      expect(sceneMaterialDependents(elements, mat_a)).toEqual([])
    })
  })
})

test('computeLevelData is reused across drain frames and invalidated by a changed sibling', async () => {
  const previous = useScene.getState()
  const level = LevelNode.parse({ id: 'level_batch_cache' })
  const ids = Array.from({ length: 8 }, (_, i) => `batch_${i}` as AnyNodeId)
  level.children = ids as typeof level.children
  const nodes = {
    ...Object.fromEntries(ids.map((id) => [id, { id, type: 'cached:shape', parentId: level.id }])),
    [level.id]: level,
  }
  let now = 0
  const inputs: unknown[][] = []
  const def = {
    kind: 'cached:shape',
    schemaVersion: 1,
    geometry() {
      now += 4
      return new Group()
    },
    computeLevelData(siblings: AnyNode[]) {
      inputs.push(siblings)
      return siblings.length
    },
  }
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const restore = nodeRegistry._snapshot()
  nodeRegistry._register(def as never)
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  try {
    useScene.setState({ nodes: nodes as never, dirtyNodes: new Set(ids) })
    for (const id of ids) sceneRegistry.nodes.set(id, new Group())
    renderer = await create(createElement(GeometrySystem))
    await renderer.advanceFrames(1, 0.016)
    expect(useScene.getState().dirtyNodes.size).toBeGreaterThan(0)
    for (let i = 0; i < 8; i++) await renderer.advanceFrames(1, 0.016)
    expect(inputs.length).toBe(1)
    expect(inputs[0]?.length).toBe(8)
    const id = ids[0]!
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [id]: { ...useScene.getState().nodes[id], name: 'changed' },
      } as never,
      dirtyNodes: new Set([id]),
    })
    await renderer.advanceFrames(1, 0.016)
    expect(inputs.length).toBe(2)
  } finally {
    await renderer?.unmount()
    for (const id of ids) sceneRegistry.nodes.delete(id)
    useScene.setState(previous, true)
    restore()
    clock.mockRestore()
  }
})
