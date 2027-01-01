import { afterEach, expect, spyOn, test } from 'bun:test'
import { Group, Mesh, MeshStandardMaterial, PlaneGeometry, Scene } from 'three'
import * as backgroundPipelines from '../lib/background-pipelines'
import { BakeAhead } from './static-render-ahead'
import { StaticRenderScene } from './static-render-scene'

/** Storeys that share a finish, which the bake merges into one draw across them. */
function restingHouse() {
  const scene = new Scene()
  const material = new MeshStandardMaterial()
  const guard = {
    nodesRef: {},
    geometryRevision: 1,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: false,
  }
  for (const y of [0, 4, 8, 12]) {
    const level = new Group()
    level.userData.kind = 'level'
    level.userData.pascalId = `L${y}`
    level.position.y = y
    for (const x of [0, 3]) {
      const mesh = new Mesh(new PlaneGeometry(), material)
      mesh.position.x = x
      level.add(mesh)
    }
    scene.add(level)
  }
  scene.updateMatrixWorld(true)
  const baked = StaticRenderScene.create(true)!
  const prepare = (moving = false) =>
    baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving,
      walkActive: false,
      shadowsEnabled: false,
      guard,
    })
  return { scene, baked, prepare }
}

let built: ReturnType<typeof spyOn> | undefined
afterEach(() => built?.mockRestore())

test('a bake made at rest is submitted once, beside the scene, and leaves no trace', () => {
  const { scene, baked, prepare } = restingHouse()
  const seen: { array: boolean; ranges: number; visible: boolean; culled: boolean }[][] = []
  built = spyOn(backgroundPipelines, 'buildPipelinesAhead').mockImplementation(((
    _renderer: unknown,
    objects: Set<Mesh>,
    render: () => unknown,
    submit: () => () => void,
  ) => {
    const draws = [...objects]
    const state = () =>
      draws.map((draw) => [draw.visible, draw.frustumCulled, draw.geometry.groups, draw.parent])
    const before = state()
    const withdraw = submit()
    const result = render()
    withdraw()
    expect(state()).toEqual(before)
    return result
  }) as never)
  const children = [...scene.children]
  const frame = () => {
    expect(prepare()).toBe(false)
    return baked.ahead.render({}, scene, () => {
      const extra = scene.children.slice(children.length).flatMap((group) => group.children)
      seen.push(
        extra.map((draw) => ({
          array: Array.isArray((draw as Mesh).material),
          ranges: (draw as Mesh).geometry.groups.length,
          visible: draw.visible,
          culled: draw.frustumCulled,
        })),
      )
      return seen.length
    })
  }
  try {
    for (let i = 1; i <= 5; i++) expect(frame()).toBe(i)
    expect(baked.getStats().bakes).toBe(1)
    const submissions = seen.filter((draws) => draws.length)
    expect(submissions).toHaveLength(1)
    // Its ranges are published by the first baked frame. Without one it would not be taken up.
    expect(submissions[0]!.length).toBeGreaterThan(0)
    expect(submissions[0]!.some((draw) => draw.array)).toBe(true)
    for (const { array, ranges, visible, culled } of submissions[0]!)
      expect([ranges, visible, culled]).toEqual([array ? 1 : 0, true, false])
    expect(scene.children).toEqual(children)
  } finally {
    baked.dispose()
  }
})

test('a bake dropped before a frame submitted it is not submitted', () => {
  const { scene, baked, prepare } = restingHouse()
  built = spyOn(backgroundPipelines, 'buildPipelinesAhead')
  prepare()
  prepare()
  expect(baked.ahead.bake).not.toBeNull()
  baked.invalidate('edit')
  expect(new BakeAhead().render({}, scene, () => 'frame')).toBe('frame')
  expect(baked.ahead.render({}, scene, () => 'frame')).toBe('frame')
  expect(built).not.toHaveBeenCalled()
  baked.dispose()
})
