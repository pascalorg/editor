import { afterEach, describe, expect, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import {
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
      const probe = probeOf(mesh)
      const from = new Vector3(0, 1, 0)
      const dir = new Vector3(0, 0, -1)
      // Before BVH cooldown: hits the +Z front face at z = -1.5 (distance 1.5).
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

  test('B2: missing material slots never crash, and cleared groups on material arrays leave no phantom capsule block', () => {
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
      // BoxGeometry group 0 is the +X face (x = +0.5); slots 1..5 are undefined.
      // Casting from +X hits group 0; casting from +Z misses because group 4 (+Z) has no material.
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
    // Trigger private BVH construction on the restricted drawRange.
    expect(probe.cast(new Vector3(2, 1, -2), new Vector3(-1, 0, 0), 10, false)).toBeCloseTo(1.5, 4)
    expect(geo.boundingBox).toBeNull()
    // Expanding drawRange back to full box still works with ordinary Three.js raycasting.
    geo.setDrawRange(0, Number.POSITIVE_INFINITY)
    const hits = new Raycaster(new Vector3(0, 1, 0), new Vector3(0, 0, -1)).intersectObject(mesh)
    expect(hits[0]?.distance).toBeCloseTo(1.5, 4)
  })

  test('B4: replacing geometry with another sharing attributes/index never aliases the cached BVH', async () => {
    const run = async (kind: 'plain' | 'guarded' | 'instanced') => {
      await Bun.sleep(50)
      const geoA = track(new BoxGeometry(1, 2, 1, 10, 10, 10))
      const geoB = track(new BufferGeometry())
      geoB.setAttribute('position', geoA.getAttribute('position'))
      geoB.setIndex(geoA.getIndex())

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

      // Swap mesh to geoB (sharing position + index with geoA), then detach & translate geoA's position.
      mesh.geometry = geoB
      expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
      const movedPos = geoA.getAttribute('position').clone()
      for (let i = 0; i < movedPos.count; i++) movedPos.setX(i, movedPos.getX(i) + 50)
      geoA.setAttribute('position', movedPos)

      // Live mesh still uses unchanged geoB and must still hit at 1.5 m on the warm probe.
      expect(probe.cast(from, dir, 10, false)).toBeCloseTo(1.5, 4)
    }

    await run('plain')
    await run('guarded')
    await run('instanced')
  })
})
