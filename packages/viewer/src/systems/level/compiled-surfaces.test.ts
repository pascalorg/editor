import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  LevelNode,
  SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import * as THREE from 'three'
import { CEILING_CAP_MESH } from '../ceiling/ceiling-recipe'
import { compiledParts } from './__tests__/compiled-parts.fixture'
import { compiledPlane, compiledSurfaces } from './compiled-surfaces'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'

const polygon: [number, number][] = [
  [-5, -5],
  [5, -5],
  [5, 5],
  [-5, 5],
]
const slab = SlabNode.parse({
  id: 'slab_a',
  parentId: 'level_a',
  polygon,
  elevation: 0.05,
  thickness: 0.25,
})
const ceiling = CeilingNode.parse({ id: 'ceiling_a', parentId: 'level_a', polygon, height: 2.5 })
const opaque = (material: THREE.Material) => !material.transparent
let storey: THREE.Group
let building: THREE.Group
let compiled: ReturnType<typeof compiledParts>
let previous: ReturnType<typeof useScene.getState>

beforeEach(() => {
  previous = useScene.getState()
  sceneRegistry.clear()
  const level = { parentId: 'building_a', height: 3 }
  const proto = { ...level, id: 'level_a', level: 0, children: [slab.id, ceiling.id] }
  const instanceOf = { prototypeLevelId: 'level_a', rotationDeg: 0, mirrorAxis: 'none' }
  const nodes = [
    BuildingNode.parse({ id: 'building_a', children: ['level_a', 'level_b'] }),
    LevelNode.parse(proto),
    LevelNode.parse({ ...level, id: 'level_b', level: 1, children: [], instanceOf }),
    slab,
    ceiling,
  ]
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>,
  })
  useScene.setState({ dirtyNodes: new Set() })
  building = new THREE.Group()
  storey = new THREE.Group()
  storey.position.y = 3
  const link = new THREE.Group()
  link.position.y = 6
  building.add(storey, link)
  sceneRegistry.nodes.set('building_a', building)
  sceneRegistry.nodes.set('level_a', storey)
  sceneRegistry.nodes.set('level_b', link)
  sceneRegistry.byType.level!.add('level_a')
  sceneRegistry.byType.level!.add('level_b')
  building.updateMatrixWorld(true)
  compiled = compiledParts('level_a')
})
afterEach(() => {
  compiled.disconnect()
  sceneRegistry.clear()
  useScene.setState(previous)
})

const plate = (node: SlabNode | CeilingNode, material: THREE.Material, y: number, slot?: string) =>
  compiled.part(
    node.id,
    node.type,
    new THREE.BoxGeometry(10, 0.25, 10).translate(0, y, 0),
    material,
    new THREE.Group(),
    { slot },
  )

test('a compiled plate certifies its floor while all of it is drawn, opaque and in place', () => {
  const material = new THREE.MeshStandardMaterial()
  const floor = plate(slab, material, -0.075)
  expect(compiledPlane(slab, floor, opaque)).toBeCloseTo(-0.2)
  const cap = plate(ceiling, material, 2.5, CEILING_CAP_MESH)
  expect(compiledPlane(ceiling, cap, opaque)).toBeCloseTo(2.5)

  material.transparent = true
  expect(compiledPlane(slab, floor, opaque)).toBeUndefined()
  expect(compiledPlane(ceiling, cap, opaque)).toBeUndefined()
  material.transparent = false

  floor.visible = false
  expect(compiledSurfaces(floor)).toEqual([])
  expect(compiledPlane(slab, floor, opaque)).toBeUndefined()
})

test('a compiled plate away from its place, or a ceiling without its cap, certifies nothing', () => {
  const material = new THREE.MeshStandardMaterial()
  const moved = new THREE.Group()
  moved.position.y = 1
  const geometry = new THREE.BoxGeometry(10, 0.25, 10)
  const floor = compiled.part(slab.id, 'slab', geometry, material, moved)
  expect(compiledPlane(slab, floor, opaque)).toBeUndefined()
  expect(compiledPlane(ceiling, plate(ceiling, material, 2.5), opaque)).toBeUndefined()
})

test('a linked floor reads what its compiled slab hides from the slab, not from the pages', () => {
  const material = new THREE.MeshStandardMaterial()
  plate(slab, material, -0.075)
  const state = createLinkedLevelSyncState(true)
  try {
    syncLinkedLevels(state)
    const { faces } = [...state.prototypes.values()][0]!.snapshot
    expect(faces.length).toBe(2)
    for (const { triangle } of faces) expect(triangle.a.y).toBeCloseTo(-0.2)
    expect(faces[0]!.material).toBe(material)
  } finally {
    sceneRegistry.clear()
    syncLinkedLevels(state)
  }
})
