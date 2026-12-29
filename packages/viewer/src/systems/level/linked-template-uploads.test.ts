import { afterEach, expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, sceneRegistry, useScene } from '@pascal-app/core'
import {
  BoxGeometry,
  type BufferAttribute,
  type BufferGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Scene,
} from 'three'
import { FrameWorkBudget } from '../../engine/frame-work-budget'
import { attachGeometryUploads, geometryUploads } from '../../engine/geometry-uploads'
import { beginFrameWork, endFrameWork } from '../../lib/frame-work'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'

const MIB = 1024 ** 2
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

const buffersOf = ({ index, attributes }: BufferGeometry) => [
  index!,
  attributes.position as BufferAttribute,
  attributes.normal as BufferAttribute,
]

/** A prototype storey of `large` finishes of about 1.4 MB and one merged page, linked twice. */
function setup({ large = 6, attached = true } = {}) {
  const building = BuildingNode.parse({
    id: 'building_pre',
    children: ['level_source', 'level_left', 'level_right'],
  })
  const levels = building.children.map((id, level) =>
    LevelNode.parse({
      id,
      level,
      height: 4,
      parentId: building.id,
      children: [],
      ...(level ? { instanceOf: { prototypeLevelId: 'level_source', rotationDeg: 0 } } : {}),
    }),
  )
  const before = useScene.getState().nodes
  sceneRegistry.clear()
  useScene.setState({
    nodes: Object.fromEntries([building, ...levels].map((node) => [node.id, node])) as Record<
      string,
      AnyNode
    >,
  })
  const scene = new Scene()
  const root = new Group()
  scene.add(root)
  const sources = Array.from(
    { length: large },
    (_, i) => new Mesh(new PlaneGeometry(1 + i, 1, 200, 200), new MeshStandardMaterial()),
  )
  const trim = new MeshStandardMaterial()
  sources.push(new Mesh(new BoxGeometry(1, 1, 1), trim), new Mesh(new BoxGeometry(2, 1, 1), trim))
  const groups = levels.map((level) => {
    const group = new Group()
    group.position.y = level.level * 4
    if (!level.level) group.add(...sources)
    root.add(group)
    sceneRegistry.nodes.set(level.id, group)
    sceneRegistry.byType.level!.add(level.id)
    return group
  })
  const resident = new Set<unknown>()
  const known = new Set<BufferGeometry>()
  let copies = 0
  if (attached)
    attachGeometryUploads(scene, {
      _attributes: {
        has: (attribute: unknown) => resident.has(attribute),
        update(attribute: unknown) {
          resident.add(attribute)
          copies++
        },
      },
      _geometries: {
        has: (geometry: BufferGeometry) => known.has(geometry),
        initGeometry(geometry: BufferGeometry) {
          known.add(geometry)
          geometry.addEventListener('dispose', () => {
            known.delete(geometry)
            for (const buffer of buffersOf(geometry)) resident.delete(buffer)
          })
        },
      },
    })
  const state = createLinkedLevelSyncState(true)
  const drain = () => {
    const frameBudget = new FrameWorkBudget()
    beginFrameWork({ scene, frameBudget })
    try {
      geometryUploads(scene)!.drain(false)
    } finally {
      endFrameWork()
    }
    return frameBudget.spentBytes
  }
  const pools = () => root.children.filter(({ name }) => name === 'linked-template') as Mesh[]
  cleanup.push(() => {
    sceneRegistry.clear()
    syncLinkedLevels(state)
    useScene.setState({ nodes: before })
    for (const { geometry, material } of sources) {
      geometry.dispose()
      material.dispose()
    }
  })
  return {
    scene,
    sources,
    groups,
    resident,
    copies: () => copies,
    tick: () => syncLinkedLevels(state),
    drain,
    pools,
  }
}

test('the pools of hidden linked storeys are copied over frames, and none is left when they show', () => {
  const { scene, resident, copies, groups, tick, drain, pools } = setup()
  for (const group of groups.slice(1)) group.visible = false
  tick()
  expect(pools()).toHaveLength(7)
  expect(resident.size).toBe(0)
  expect(geometryUploads(scene)!.pending).toBe(7)

  const frames: number[] = []
  while (geometryUploads(scene)!.pending && frames.length < 50) frames.push(drain())
  expect(frames.length).toBeGreaterThanOrEqual(4)
  expect(Math.max(...frames)).toBeLessThanOrEqual(2 * MIB)

  for (const group of groups.slice(1)) group.visible = true
  const published = pools()
  tick()
  expect(pools()).toEqual(published)
  for (const { geometry } of published)
    for (const buffer of buffersOf(geometry)) expect(resident.has(buffer)).toBe(true)
  expect(copies()).toBe(7 * 3)
})

test('a storey that moves keeps its pools and copies nothing again', () => {
  const { scene, copies, groups, tick, drain } = setup({ large: 1 })
  tick()
  while (geometryUploads(scene)!.pending) drain()
  const before = copies()
  groups[2]!.position.y += 1
  tick()
  while (geometryUploads(scene)!.pending) drain()
  expect(copies()).toBe(before)
})

test('a pool retired while it waits is not copied', () => {
  const { scene, sources, resident, tick, drain, pools } = setup({ large: 0 })
  tick()
  const [retired] = pools()
  const old = buffersOf(retired!.geometry)
  expect(geometryUploads(scene)!.pending).toBe(1)
  sources[0]!.geometry = new BoxGeometry(3, 1, 1)
  tick()
  expect(pools()).not.toContain(retired)
  expect(geometryUploads(scene)!.pending).toBe(1)
  drain()
  for (const buffer of old) expect(resident.has(buffer)).toBe(false)
  for (const buffer of buffersOf(pools()[0]!.geometry)) expect(resident.has(buffer)).toBe(true)
})

test('without a renderer attached the pools are published all the same', () => {
  const { tick, pools } = setup({ large: 1, attached: false })
  expect(tick()).toBe(true)
  expect(pools()).toHaveLength(2)
})
