// @ts-expect-error — Bun types are not part of the production declaration build.
import { expect, test } from 'bun:test'
import { DataTexture } from 'three'
import { materialColor, uniform, vec3 } from 'three/tsl'
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { applyPomFinish } from '../pbr-pom'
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

test('probe proxies omit only viewer-owned parallax while preserving the base color map', () => {
  const materials = new RoomCaptureMaterials()
  const map = new DataTexture(new Uint8Array([180, 120, 40, 255]), 1, 1)
  const source = new MeshStandardNodeMaterial({ map })
  expect(applyPomFinish(source, map, 0.03)).toBe(true)
  expect(source.colorNode).not.toBeNull()
  const proxy = materials.get(source) as MeshStandardNodeMaterial
  expect(proxy.colorNode).toBeNull()
  expect(proxy.map).toBe(map)
  source.colorNode = materialColor.mul(0.75)
  materials.get(source)
  expect(proxy.colorNode).toBe(source.colorNode)
  materials.dispose()
  source.dispose()
  map.dispose()
})

test('coated film capture reuses the albedo without POM or transmissive screen sampling', () => {
  const captures = new RoomCaptureMaterials()
  const map = new DataTexture(new Uint8Array([36, 105, 143, 255]), 1, 1)
  const material = new MeshPhysicalNodeMaterial({
    map,
    clearcoat: 1,
    iridescence: 1,
    iridescenceMap: map,
    transmission: 0.4,
  })
  applyPomFinish(material, map, 0.024)
  const proxy = captures.get(material) as MeshStandardNodeMaterial
  expect(proxy.constructor).toBe(MeshStandardNodeMaterial)
  expect(proxy.map).toBe(map)
  expect(proxy.colorNode).toBeNull()
  expect(proxy.normalNode).toBeNull()
  expect(proxy.opacity).toBeCloseTo(0.6)
  expect(proxy.transparent).toBe(true)
  expect(material.iridescenceNode).not.toBeNull()
  captures.dispose()
})
