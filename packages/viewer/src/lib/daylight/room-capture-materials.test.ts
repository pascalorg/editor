// @ts-expect-error — Bun types are not part of the production declaration build.
import { expect, test } from 'bun:test'
import { DataTexture } from 'three'
import { materialColor, uniform, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { RoomCaptureMaterials } from './room-capture-materials'

test('capture retains authored TSL, AO, and the inputs read by materialColor', () => {
  const materials = new RoomCaptureMaterials()
  const map = new DataTexture(new Uint8Array([0, 127, 255, 255]), 1, 1)
  const source = new MeshStandardNodeMaterial({
    color: 0x448866,
    map,
    aoMap: map,
    normalMap: map,
    roughnessMap: map,
    metalnessMap: map,
    aoMapIntensity: 0.35,
  })
  source.colorNode = materialColor.mul(vec3(0.7, 0.8, 1))
  source.emissiveNode = vec3(uniform(0.3))
  const proxy = materials.get(source) as MeshStandardNodeMaterial
  expect(proxy.colorNode).toBe(source.colorNode)
  expect(proxy.emissiveNode).toBe(source.emissiveNode)
  expect(proxy.color.equals(source.color)).toBe(true)
  expect(proxy.map).toBe(map)
  expect(proxy.aoMap).toBeNull()
  expect(proxy.normalMap).toBeNull()
  expect(proxy.roughnessMap).toBeNull()
  expect(proxy.metalnessMap).toBeNull()
  expect(proxy.aoMapIntensity).toBeCloseTo(0.65)
  const version = proxy.version
  source.aoMapIntensity = 0.7
  expect(materials.get(source)).toBe(proxy)
  expect(proxy.aoMapIntensity).toBeCloseTo(0.3)
  expect(proxy.version).toBe(version)
  source.emissiveNode = null
  materials.get(source)
  expect(proxy.emissiveNode).toBeNull()
  expect(proxy.version).toBeGreaterThan(version)
  materials.dispose()
  map.dispose()
})
