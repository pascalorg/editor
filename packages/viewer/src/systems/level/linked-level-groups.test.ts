import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Object3D } from 'three'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'

import { shadowOnlyLevels } from './shadow-only-levels'

test('equal shapes reuse comparisons across placement edits and recheck same-version replacements', () => {
  const first = LevelNode.parse({ id: 'level_shapes', level: 0, children: [] })
  const copy = LevelNode.parse({
    id: 'level_shapes_copy',
    level: 1,
    children: [],
    instanceOf: { prototypeLevelId: first.id, rotationDeg: 0 },
  })
  const nodes = useScene.getState().nodes
  const prototype = new Group()
  const linked = new Group()
  const root = new Group().add(prototype, linked)
  const material = new MeshStandardMaterial()
  const a = new Mesh(new BoxGeometry(), material)
  const b = new Mesh(new BoxGeometry(), material)
  prototype.add(a, b)
  let comparisons = 0
  const position = a.geometry.attributes.position!
  const get = position.getComponent.bind(position)
  position.getComponent = (index, component) => {
    comparisons++
    return get(index, component)
  }
  useScene.setState({ nodes: { [first.id]: first, [copy.id]: copy } })
  sceneRegistry.nodes.set(first.id, prototype)
  sceneRegistry.nodes.set(copy.id, linked)
  sceneRegistry.byType.level!.add(first.id)
  sceneRegistry.byType.level!.add(copy.id)
  const state = createLinkedLevelSyncState(true)
  const shapes = () =>
    [...state.prototypes.values()][0]!.snapshot.template!.parts.map((p) => p.shapeKey)
  try {
    expect(syncLinkedLevels(state)).toBe(true)
    expect(new Set(shapes()).size).toBe(1)
    expect(comparisons).toBeGreaterThan(0)
    comparisons = 0
    for (let i = 0; i < 5; i++) {
      a.position.x++
      expect(syncLinkedLevels(state)).toBe(true)
    }
    expect(comparisons).toBe(0)
    const replacement = b.geometry.attributes.position!.clone()
    replacement.setX(0, 5)
    b.geometry.setAttribute('position', replacement)
    expect(syncLinkedLevels(state)).toBe(true)
    expect(new Set(shapes()).size).toBe(2)
    replacement.setX(0, position.getX(0))
    replacement.needsUpdate = true
    expect(syncLinkedLevels(state)).toBe(true)
    expect(new Set(shapes()).size).toBe(1)
    const index = b.geometry.index!.clone()
    index.setX(0, 3)
    b.geometry.setIndex(index)
    expect(syncLinkedLevels(state)).toBe(true)
    expect(new Set(shapes()).size).toBe(2)
    expect(root.children.some((c) => c.userData.linkedTemplate)).toBe(true)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    useScene.setState({ nodes })
    material.dispose()
    a.geometry.dispose()
    b.geometry.dispose()
  }
})

test('linked frame, glass and cutout have disjoint owners across palette edits and cutaway', () => {
  const building = BuildingNode.parse({
    id: 'building_groups',
    children: ['level_first', 'level_second'],
  })
  const level = LevelNode.parse({
    id: 'level_first',
    level: 0,
    parentId: building.id,
    height: 4,
    children: [],
  })
  const copy = LevelNode.parse({
    id: 'level_second',
    level: 1,
    parentId: building.id,
    height: 4,
    children: [],
    instanceOf: { prototypeLevelId: level.id, rotationDeg: 0 },
  })
  const original = useScene.getState().nodes
  const root = new Group(),
    prototype = new Group(),
    linked = new Group()
  linked.position.y = 4
  root.add(prototype, linked)
  const frame = new MeshStandardMaterial(),
    glass = new MeshStandardMaterial({ transparent: true }),
    mask = new MeshStandardMaterial({ alphaTest: 0.25 })
  glass.userData.isOpeningGlass = true
  const geometry = new BoxGeometry()
  for (const [i, g] of geometry.groups.entries()) g.materialIndex = i % 3
  const mesh = new Mesh(geometry, [frame, glass, mask])
  mesh.castShadow = true
  prototype.add(mesh)
  useScene.setState({
    nodes: Object.fromEntries([building, level, copy].map((n) => [n.id, n])) as Record<
      AnyNodeId,
      AnyNode
    >,
  })
  sceneRegistry.nodes.set(level.id, prototype)
  sceneRegistry.nodes.set(copy.id, linked)
  sceneRegistry.byType.level!.add(level.id)
  sceneRegistry.byType.level!.add(copy.id)
  const state = createLinkedLevelSyncState(true)
  const local = () =>
    linked
      .getObjectByName('linked-level-structure')!
      .children.filter((child): child is Mesh => child instanceof Mesh)
  const pooled = (material: MeshStandardMaterial) =>
    root.children.filter(
      (o: Object3D) => o.userData.linkedTemplate && (o as Mesh).material === material,
    )
  try {
    syncLinkedLevels(state)
    expect(pooled(frame)).toHaveLength(1)
    expect(pooled(glass)).toHaveLength(0)
    expect(pooled(mask)).toHaveLength(0)
    expect(local()).toHaveLength(1)
    expect(local()[0]!.geometry.groups.map((g) => g.start)).toEqual([6, 12, 24, 30])
    expect(local()[0]!.material).toBe(mesh.material)
    expect(local()[0]!.castShadow).toBe(true)
    expect(geometry.groups).toHaveLength(6)
    shadowOnlyLevels.add(linked)
    syncLinkedLevels(state)
    const starts: number[] = []
    linked.traverse((child) => {
      if (child instanceof Mesh) for (const g of child.geometry.groups) starts.push(g.start)
    })
    expect(starts.sort((a, b) => a - b)).toEqual([0, 6, 12, 18, 24, 30])
    shadowOnlyLevels.delete(linked)
    syncLinkedLevels(state)
    expect(local()[0]!.geometry.groups.map((g) => g.start)).toEqual([6, 12, 24, 30])
    mask.alphaTest = 0
    syncLinkedLevels(state)
    expect(local()[0]!.geometry.groups.map((g) => g.start)).toEqual([6, 24])
    expect(pooled(mask)).toHaveLength(1)
    frame.depthWrite = false
    syncLinkedLevels(state)
    expect(pooled(frame)).toHaveLength(0)
    expect(local()[0]!.geometry.groups.map((g) => g.start)).toEqual([0, 6, 18, 24])
  } finally {
    shadowOnlyLevels.delete(linked)
    sceneRegistry.clear()
    syncLinkedLevels(state)
    useScene.setState({ nodes: original })
    geometry.dispose()
    for (const material of mesh.material) material.dispose()
  }
})
