import { afterEach, describe, expect, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import {
  BatchedMesh,
  BoxGeometry,
  BufferGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import { guardedAcceleratedRaycast } from '../scene-bvh'
import { createProbe } from './drive-probe'

const FREE = Number.POSITIVE_INFINITY
const toDispose: BufferGeometry[] = []
afterEach(() => {
  for (const geo of toDispose.splice(0)) geo.dispose()
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, rootNodeIds: [], installedPlugins: [] })
})

const track = <T extends BufferGeometry>(geo: T): T => {
  toDispose.push(geo)
  return geo
}

const probeOf = (...objects: Mesh[]) => {
  const scene = new Scene()
  scene.add(...objects)
  scene.updateMatrixWorld(true)
  return createProbe(scene, null, [], () => undefined)
}

/** Triggers a BVH plant on a throwaway dense mesh so subsequent queries start inside the 40 ms cooldown. */
async function primeBvhCooldown() {
  await Bun.sleep(50)
  const primer = new Mesh(track(new BoxGeometry(1, 1, 1, 10, 10, 10)), new MeshBasicMaterial())
  primer.position.set(0, 1, -2)
  primer.updateMatrixWorld(true)
  probeOf(primer).cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)
}

describe('drive-solids geometry, groups, materials, and private BVH invariants', () => {
  test('B1: single-material grouped dense meshes agree before and after BVH cooldown and with capsuleClear', async () => {
    const makePlain = () => {
      const geo = track(new BoxGeometry(1, 2, 1, 10, 10, 10))
      geo.clearGroups()
      geo.addGroup(0, 1200, 0)
      const mesh = new Mesh(geo, new MeshBasicMaterial())
      mesh.position.set(0, 1, -2)
      mesh.updateMatrixWorld(true)
      return mesh
    }
    const makeInst = () => {
      const geo = track(new BoxGeometry(1, 2, 1, 10, 10, 10))
      geo.clearGroups()
      geo.addGroup(0, 1200, 0)
      const inst = new InstancedMesh(geo, new MeshBasicMaterial(), 1)
      inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 1, -2))
      inst.updateMatrixWorld(true)
      return inst
    }

    for (const mesh of [makePlain(), makeInst()]) {
      await primeBvhCooldown()
      const probe = probeOf(mesh)
      const from = new Vector3(0, 1, 0)
      const dir = new Vector3(0, 0, -1)
      // Inside cooldown (native raycast path): hits the +Z front face at z = -1.5 (distance 1.5).
      expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
      expect(probe.capsuleClear(new Vector3(0, 0.7, -1.4), new Vector3(0, 1.5, -1.4), 0.28)).toBe(
        false,
      )
      // Wait past PLANT_EVERY (40 ms) so the private BVH is constructed.
      await Bun.sleep(50)
      expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
      expect(probe.capsuleClear(new Vector3(0, 0.7, -1.4), new Vector3(0, 1.5, -1.4), 0.28)).toBe(
        false,
      )
    }
  })

  test('B2: missing material slots and omitted materialIndex never crash, and cleared groups agree with capsuleClear', () => {
    const mat = new MeshBasicMaterial()
    const makePlain = () => {
      const mesh = new Mesh(track(new BoxGeometry(1, 2, 1)), [mat])
      mesh.position.set(0, 1, -2)
      mesh.updateMatrixWorld(true)
      return mesh
    }
    const makeInst = () => {
      const inst = new InstancedMesh(track(new BoxGeometry(1, 2, 1)), [mat], 1)
      inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 1, -2))
      inst.updateMatrixWorld(true)
      return inst
    }

    for (const mesh of [makePlain(), makeInst()]) {
      const probe = probeOf(mesh)
      expect(probe.cast(new Vector3(2, 1, -2), new Vector3(-1, 0, 0), 10, false)).toBeCloseTo(
        1.5,
        4,
      )
      expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBe(FREE)
      expect(probe.capsuleClear(new Vector3(0.6, 0.7, -2), new Vector3(0.6, 1.5, -2), 0.28)).toBe(
        false,
      )
      expect(probe.capsuleClear(new Vector3(0, 0.7, -1.4), new Vector3(0, 1.5, -1.4), 0.28)).toBe(
        true,
      )
      // Group with omitted materialIndex defaults to slot 0 without crashing native Three raycasting.
      mesh.geometry.clearGroups()
      mesh.geometry.groups.push({ start: 0, count: 6 } as never)
      expect(probe.cast(new Vector3(2, 1, -2), new Vector3(-1, 0, 0), 10, false)).toBeCloseTo(
        1.5,
        4,
      )
      // Clearing groups with a material array renders 0 triangles in Three.js; both cast and capsule agree.
      mesh.geometry.clearGroups()
      expect(probe.cast(new Vector3(2, 1, -2), new Vector3(-1, 0, 0), 10, false)).toBe(FREE)
      expect(probe.capsuleClear(new Vector3(0.6, 0.7, -2), new Vector3(0.6, 1.5, -2), 0.28)).toBe(
        true,
      )
    }
  })

  test('B3: private BVH construction never mutates live geometry.boundingBox', async () => {
    await Bun.sleep(50)
    const geo = track(new BoxGeometry(1, 2, 1, 16, 16, 16))
    expect(geo.boundingBox).toBeNull()
    geo.setDrawRange(0, 1536) // +X face only (>= 400 triangles)
    const mesh = new Mesh(geo, new MeshBasicMaterial())
    mesh.position.set(0, 1, -2)
    mesh.updateMatrixWorld(true)
    const probe = probeOf(mesh)
    expect(probe.cast(new Vector3(2, 1, -2), new Vector3(-1, 0, 0), 10, false)).toBeCloseTo(1.5, 4)
    expect(geo.boundingBox).toBeNull()
    geo.setDrawRange(0, Number.POSITIVE_INFINITY)
    const hits = new Raycaster(new Vector3(0, 1, 0), new Vector3(0, 0, -1)).intersectObject(mesh)
    expect(hits[0]?.distance).toBeCloseTo(1.5, 4)
  })

  test('B4: replacing geometry with identical groups and shared attributes/index never aliases cached BVH', async () => {
    const run = async (kind: 'plain' | 'guarded' | 'instanced') => {
      await Bun.sleep(50)
      const geoA = track(new BoxGeometry(1, 2, 1, 10, 10, 10))
      const geoB = track(new BufferGeometry())
      geoB.setAttribute('position', geoA.getAttribute('position'))
      geoB.setIndex(geoA.getIndex())
      for (const group of geoA.groups) geoB.addGroup(group.start, group.count, group.materialIndex)

      const mesh =
        kind === 'instanced'
          ? (() => {
              const inst = new InstancedMesh(geoA, new MeshBasicMaterial(), 1)
              inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 1, -2))
              return inst
            })()
          : new Mesh(geoA, new MeshBasicMaterial())
      if (kind !== 'instanced') mesh.position.set(0, 1, -2)
      if (kind === 'guarded') mesh.raycast = guardedAcceleratedRaycast
      mesh.updateMatrixWorld(true)

      const probe = probeOf(mesh)
      const from = new Vector3(0, 1, 0)
      const dir = new Vector3(0, 0, -1)
      expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)

      mesh.geometry = geoB
      expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
      const movedPos = geoA.getAttribute('position').clone()
      for (let i = 0; i < movedPos.count; i++) movedPos.setX(i, movedPos.getX(i) + 50)
      geoA.setAttribute('position', movedPos)

      expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
    }

    await run('plain')
    await run('guarded')
    await run('instanced')
  })

  test('Sign-Off #7 B2: unaligned drawRange stays consistent before and after BVH cooldown', async () => {
    const cases = [
      () => track(new BoxGeometry(1, 2, 1, 10, 10, 10)),
      () => track(new BoxGeometry(1, 2, 1, 10, 10, 10).toNonIndexed()),
    ]
    for (const makeGeo of cases) {
      for (const instanced of [false, true]) {
        await primeBvhCooldown()
        const geo = makeGeo()
        geo.setDrawRange(1, 1200)
        const mesh = instanced
          ? (() => {
              const inst = new InstancedMesh(geo, new MeshBasicMaterial(), 1)
              inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 1, -2))
              return inst
            })()
          : (() => {
              const m = new Mesh(geo, new MeshBasicMaterial())
              m.position.set(0, 1, -2)
              return m
            })()
        mesh.updateMatrixWorld(true)
        const probe = probeOf(mesh)
        const from = new Vector3(2, 0.05, -2.48)
        const dir = new Vector3(-1, 0, 0)
        const coldCast = probe.cast(from, dir, 10, false)
        const coldCapsule = probe.capsuleClear(
          new Vector3(0.6, 0.7, -2),
          new Vector3(0.6, 1.5, -2),
          0.28,
        )
        await Bun.sleep(50)
        const warmCast = probe.cast(from, dir, 10, false)
        const warmCapsule = probe.capsuleClear(
          new Vector3(0.6, 0.7, -2),
          new Vector3(0.6, 1.5, -2),
          0.28,
        )
        expect(warmCast).toBe(coldCast)
        expect(warmCapsule).toBe(coldCapsule)
      }
    }
  })

  test('Sign-Off #7 B3: a plain mesh sharing BatchedMesh geometry never leaks uninstantiated batch geometry via BVH', async () => {
    await Bun.sleep(50)
    const boxNear = track(new BoxGeometry(1, 2, 1, 10, 10, 10).translate(0, 1, -1.5))
    const boxFar = track(new BoxGeometry(1, 2, 1, 10, 10, 10).translate(0, 1, -2.5))
    const batch = new BatchedMesh(4, 4000, 12000, new MeshBasicMaterial())
    track(batch.geometry)
    batch.addGeometry(boxNear) // uninstantiated geometry at z = -1.5 (face at z = -1.0)
    const farId = batch.addGeometry(boxFar)
    batch.addInstance(farId) // instantiated geometry at z = -2.5 (face at z = -2.0)
    batch.updateMatrixWorld(true)

    // Separate plain mesh sharing `batch.geometry` far to the side populates `view.tree`.
    const bystander = new Mesh(batch.geometry, batch.material)
    bystander.position.set(15, 0, 0)
    bystander.updateMatrixWorld(true)

    const probe = probeOf(batch, bystander)
    const from = new Vector3(0, 1, 0)
    const dir = new Vector3(0, 0, -1)
    expect(probe.cast(from, dir, 10, false)).toBeCloseTo(2, 4)
    // Cast at the bystander to populate `view.tree` on the shared geometry.
    expect(probe.cast(new Vector3(15, 1, 0), dir, 10, false)).toBeCloseTo(1, 4)
    // Batch must STILL hit only its instantiated geometry at 2 m, never the uninstantiated one at 1 m.
    expect(probe.cast(from, dir, 10, false)).toBeCloseTo(2, 4)
  })

  test('Sign-Off #7 B4: material-array BatchedMesh agrees between cast and capsuleClear', () => {
    const mat = new MeshBasicMaterial()
    const box = track(new BoxGeometry(1, 2, 1))
    const batch = new BatchedMesh(2, 100, 200, mat)
    track(batch.geometry)
    const geoId = batch.addGeometry(box)
    const instId = batch.addInstance(geoId)
    batch.setMatrixAt(instId, new Matrix4().makeTranslation(0, 1, -2))
    batch.updateMatrixWorld(true)
    const range = batch.getGeometryRangeAt(geoId)!

    const probe = probeOf(batch)
    const from = new Vector3(0, 1, 0)
    const dir = new Vector3(0, 0, -1)
    const cap = [new Vector3(0, 0.7, -1.4), new Vector3(0, 1.5, -1.4), 0.28] as const

    // Single material: both cast and capsule detect the batch instance.
    expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
    expect(probe.capsuleClear(...cap)).toBe(false)

    // Material array with empty groups: neither cast nor capsule detects it.
    batch.material = [mat]
    batch.geometry.clearGroups()
    expect(probe.cast(from, dir, 10, false)).toBe(FREE)
    expect(probe.capsuleClear(...cap)).toBe(true)

    // Material array with an explicit valid group covering the instance range: both detect it.
    batch.geometry.addGroup(range.start, range.count, 0)
    expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
    expect(probe.capsuleClear(...cap)).toBe(false)
  })

  test('Sign-Off #8 B2: trailing incomplete vertices never form a phantom triangle before or after BVH', async () => {
    const from = new Vector3(-0.46, 1.92, 0)
    const dir = new Vector3(0, 0, -1)
    // Straddles the excluded +Z face (z = -1.5) while staying clear of the included -X (x = -0.5) and +Y (y = 2.0) faces.
    const cap = [new Vector3(-0.46, 1.91, -1.49), new Vector3(-0.46, 1.93, -1.49), 0.02] as const
    const geoMakers = [
      () => track(new BoxGeometry(1, 2, 1, 10, 10, 10)),
      () => track(new BoxGeometry(1, 2, 1, 10, 10, 10).toNonIndexed()),
    ]
    for (const makeGeo of geoMakers) {
      for (const trailing of [1, 2]) {
        for (const mode of ['plain', 'guarded', 'instanced'] as const) {
          await primeBvhCooldown()
          const geo = makeGeo()
          geo.setDrawRange(0, 2400 + trailing)
          const mesh =
            mode === 'instanced'
              ? (() => {
                  const inst = new InstancedMesh(geo, new MeshBasicMaterial(), 1)
                  inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 1, -2))
                  return inst
                })()
              : (() => {
                  const m = new Mesh(geo, new MeshBasicMaterial())
                  m.position.set(0, 1, -2)
                  if (mode === 'guarded') m.raycast = guardedAcceleratedRaycast
                  return m
                })()
          mesh.updateMatrixWorld(true)
          const probe = probeOf(mesh)
          // Before BVH cooldown: trailing incomplete vertex must not form a phantom triangle.
          expect(probe.cast(from, dir, 10, false)).toBe(FREE)
          expect(probe.capsuleClear(...cap)).toBe(true)
          await Bun.sleep(50)
          // After BVH build: still agrees 100%.
          expect(probe.cast(from, dir, 10, false)).toBe(FREE)
          expect(probe.capsuleClear(...cap)).toBe(true)
        }
      }
    }
  })
})
