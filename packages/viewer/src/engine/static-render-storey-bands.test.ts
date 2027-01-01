import { afterEach, expect, test } from 'bun:test'
import {
  Frustum,
  Group,
  type InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  SphereGeometry,
} from 'three'
import { closeWorlds, STOREY_M, world } from './__tests__/transversal-world'
import { BAND_STOREYS, MAX_EXTRA_POOLS, MIN_BAND_TRIANGLES } from './static-render-storey-bands'

afterEach(closeWorlds)

const STOREYS = 28

/** A tower whose storeys repeat `kinds` meshes, `each` times. */
function tower(kinds: number, each: number, segments: number, storeys = STOREYS) {
  const shapes = Array.from({ length: kinds }, () => ({
    geometry: new SphereGeometry(0.4, segments, segments),
    material: new MeshStandardMaterial(),
  }))
  const levels = Array.from({ length: storeys }, () => new Group())
  for (const level of levels) {
    for (const { geometry, material } of shapes) {
      for (let i = 0; i < each; i++) {
        const mesh = new Mesh(geometry, material)
        mesh.position.set(i * 2 - 2, 1, -6)
        level.add(mesh)
      }
    }
  }
  const t = world([], levels)
  const triangles = shapes[0]!.geometry.index!.count / 3
  /** The pools the renderer would draw from `camera`, or all of them. */
  const pools = (camera?: PerspectiveCamera) => {
    const { baked, scene, guard } = t
    const ready = baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving: true,
      walkActive: true,
      shadowsEnabled: true,
      guard,
    })
    expect(ready).toBe(true)
    return baked.render(
      scene,
      () => {
        if (camera) scene.onBeforeRender(null!, scene, camera, null!, null!, null!)
        const drawn = scene.children.filter(
          ({ name, visible }) => visible && name === 'static-scene-instanced-pool',
        )
        if (camera) scene.onAfterRender(null!, scene, camera, null!, null!, null!)
        return drawn as InstancedMesh[]
      },
      true,
    )
  }
  return { ...t, levels, triangles, pools }
}

const matrix = new Matrix4()
const heightsOf = (pools: InstancedMesh[]) =>
  pools.flatMap((pool) =>
    Array.from({ length: pool.count }, (_, i) => {
      pool.getMatrixAt(i, matrix)
      return matrix.elements[13]!
    }),
  )

function lookFrom(storey: number, pitch: number) {
  const camera = new PerspectiveCamera(60, 1.6, 0.1, 500)
  camera.position.y = storey * STOREY_M + 1.6
  camera.rotation.x = pitch
  camera.updateMatrixWorld()
  return camera
}

test('a heavy pool is split by storey, and every instance stays in exactly one band', () => {
  const t = tower(1, 3, 56)
  const pools = t.pools()
  expect(pools.length).toBeGreaterThan(1)
  expect(pools.length).toBeLessThanOrEqual(Math.ceil(STOREYS / BAND_STOREYS))
  for (const pool of pools) {
    expect(pool.count * t.triangles).toBeGreaterThanOrEqual(MIN_BAND_TRIANGLES)
  }
  const expected = t.levels.flatMap(({ position }) => [0, 1, 2].map(() => position.y + 1))
  expect(heightsOf(pools).sort((a, b) => a - b)).toEqual(expected)
})

test('a view up the tower drops the bands behind it and no instance it can see', () => {
  const t = tower(1, 3, 56)
  const all = heightsOf(t.pools()).length
  for (const [storey, pitch] of [
    [0, 0],
    [0, 1.2],
    [14, 1.2],
    [14, -1.2],
    [24, 1],
  ] as const) {
    const camera = lookFrom(storey, pitch)
    const shown = heightsOf(t.pools(camera))
    const frustum = new Frustum().setFromProjectionMatrix(
      new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    )
    for (const level of t.levels) {
      for (const mesh of level.children as Mesh[]) {
        if (frustum.intersectsObject(mesh)) expect(shown).toContain(level.position.y + 1)
      }
    }
    if (storey === 14) expect(shown.length).toBeLessThan(all * 0.7)
  }
})

test('hiding a storey tightens its band only', () => {
  const t = tower(1, 3, 56)
  const before = t.pools().map(({ count }) => count)
  t.levels[0]!.visible = false
  const after = t.pools().map(({ count }) => count)
  expect(after).toEqual([before[0]! - 3, ...before.slice(1)])
})

test('light pools keep one draw, and heavy ones share a fixed number of extra draws', () => {
  expect(tower(1, 3, 16).pools()).toHaveLength(1)
  const kinds = 12
  const pools = tower(kinds, 3, 56).pools()
  expect(pools.length).toBeGreaterThan(kinds)
  expect(pools.length).toBeLessThanOrEqual(kinds + MAX_EXTRA_POOLS)
})
