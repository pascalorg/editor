import { afterEach, describe, expect, test } from 'bun:test'
import { Group, type Mesh, MeshStandardMaterial, type Object3D } from 'three'
import { positionLocal } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { box, closeWorlds, world } from './__tests__/transversal-world'

afterEach(closeWorlds)

/** Longer than the steady replay needs to settle, and than its pose rotation. */
const FRAMES = 24

/** What `buildLawnGeometry` of the nodes package mounts, beside a wall of the same storey. */
function garden() {
  const blade = (name: string, x: number) => {
    const material = new MeshStandardNodeMaterial({ alphaTest: 0.32 })
    material.positionNode = positionLocal
    const mesh = box(material, x)
    mesh.name = name
    mesh.castShadow = false
    mesh.visible = false
    return mesh
  }
  const near = blade('lawn-blades-near-0,0', 2)
  const far = blade('lawn-blades-near-0,1', 10)
  const flowers = blade('lawn-flowers', 2)
  const ground = box(new MeshStandardMaterial())
  ground.name = 'lawn-ground'
  const detail = new Group().add(ground, near, far, flowers)
  detail.name = 'lawn-detail'
  const lawn = new Group().add(detail)
  const level = new Group().add(lawn, box(new MeshStandardMaterial(), -4))
  const t = world([], [level], false)
  t.guard.interactiveObjects = undefined
  return { ...t, lawn, detail, ground, near, far, flowers }
}

const times = (drawn: Object3D[], ...meshes: Mesh[]) =>
  meshes.map((mesh) => drawn.filter((object) => object === mesh).length)

describe('the grass and the flowers of a lawn that the bake found hidden', () => {
  test('are drawn once the camera comes near, with nothing hovered and nothing baked again', () => {
    const { frame, baked, guard, near, far, flowers } = garden()
    for (let i = 0; i < FRAMES; i++) expect(times(frame(), near, far, flowers)).toEqual([0, 0, 0])
    const { bakes, levelRebakes } = baked.getStats()

    near.visible = flowers.visible = true
    for (let i = 0; i < FRAMES; i++) expect(times(frame(), near, far, flowers)).toEqual([1, 0, 1])

    // The level of detail renames a chunk as it changes its tier.
    near.name = 'lawn-blades-mid-0,0'
    near.visible = flowers.visible = false
    far.visible = true
    for (let i = 0; i < FRAMES; i++) expect(times(frame(), near, far, flowers)).toEqual([0, 1, 0])
    expect(guard.interactiveObjects).toBeUndefined()
    expect(baked.getStats()).toMatchObject({ bakes, levelRebakes })
  })

  test('are the same with the lawn hovered, and after it', () => {
    const { frame, guard, lawn, near, far, flowers } = garden()
    frame()
    near.visible = flowers.visible = true
    for (const interactiveObjects of [undefined, [lawn], undefined]) {
      guard.interactiveObjects = interactiveObjects
      for (let i = 0; i < 4; i++) expect(times(frame(), near, far, flowers)).toEqual([1, 0, 1])
    }
  })

  test('go with their lawn when it is hidden', () => {
    const { frame, lawn, near, flowers } = garden()
    frame()
    near.visible = flowers.visible = true
    expect(times(frame(), near, flowers)).toEqual([1, 1])
    lawn.visible = false
    expect(times(frame(), near, flowers)).toEqual([0, 0])
  })

  test('leave their ground in the merged draws, and portable lawns too', () => {
    const { frame, baked, ground } = garden()
    expect(frame()).not.toContain(ground)
    expect(baked.getStats().liveObjects).toBe(3)
    const portable = new Group()
    portable.name = 'lawn-geometry'
    for (const name of ['lawn-ground', 'lawn-flowers', 'lawn-blades-static-0-0']) {
      const mesh = box(new MeshStandardMaterial(), 2)
      mesh.name = name
      portable.add(mesh)
    }
    const other = world([], [new Group().add(portable, box(new MeshStandardMaterial()))], false)
    const drawn = other.frame()
    for (const mesh of portable.children) expect(drawn).not.toContain(mesh)
    expect(other.baked.getStats().liveObjects).toBe(0)
  })
})
