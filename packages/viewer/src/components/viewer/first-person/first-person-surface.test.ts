import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import * as THREE from 'three'
import { createFirstPersonBodyRig, type FirstPersonBodyRig } from './first-person-body'
import { createSurfaces } from './first-person-surface'

const { document: before } = globalThis
const rigs: FirstPersonBodyRig[] = []
afterEach(() => {
  Object.assign(globalThis, { document: before })
  for (const rig of rigs.splice(0)) rig.dispose()
})

const cloth = { color: '#2B2D33', roughness: 0.82 }
type Cloth = THREE.MeshPhysicalMaterial

/** Every texture that is asked for, answered by hand. */
function network() {
  Object.assign(globalThis, { document: {} })
  const asked: { url: string; land: () => void; fail: () => void }[] = []
  const spy = spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockImplementation(
    (url: string) =>
      new Promise((resolve, reject) => {
        const image = { width: 4, height: 4 } as HTMLImageElement
        const land = () => resolve(new THREE.Texture(image) as THREE.Texture<HTMLImageElement>)
        asked.push({ url, land, fail: () => reject(new Error('gone')) })
      }),
  )
  return { asked, restore: () => spy.mockRestore() }
}
const settle = () => new Promise((resolve) => setTimeout(resolve))

describe('the surfaces of the body', () => {
  test('without its maps, a cloth has the colour and roughness that it was given', () => {
    const material = createSurfaces().make('jacket', cloth) as Cloth
    const { data } = material.map!.image as { data: Uint8Array }
    const texel = new THREE.Color().setRGB(data[0]! / 255, data[1]! / 255, data[2]! / 255)
    const seen = texel.convertSRGBToLinear().multiply(material.color)
    const asked = new THREE.Color(cloth.color)
    for (const channel of ['r', 'g', 'b'] as const)
      expect(seen[channel]).toBeCloseTo(asked[channel], 2)
    const rough = (material.roughnessMap!.image as { data: Uint8Array }).data[1]! / 255
    expect(rough * material.roughness).toBeCloseTo(cloth.roughness, 2)
  })

  test('its maps take their places without another shader, and are freed with the body', async () => {
    const { asked, restore } = network()
    const surfaces = createSurfaces()
    const material = surfaces.make('shirt', cloth) as Cloth
    const [plain, version] = [material.normalMap!, material.version]
    for (let i = 0; i < 2; i++) {
      for (const { land } of asked.splice(0)) land()
      await settle()
    }
    const { normalMap } = material
    expect(normalMap).not.toBe(plain)
    expect(material.version).toBe(version)
    for (const key of ['wrapS', 'wrapT', 'minFilter', 'magFilter', 'channel', 'mapping'] as const)
      expect(normalMap![key]).toBe(plain[key])
    expect(normalMap!.colorSpace).toBe(THREE.NoColorSpace)
    expect(material.map!.colorSpace).toBe(THREE.SRGBColorSpace)
    let freed = 0
    for (const map of [plain, normalMap!]) map.addEventListener('dispose', () => freed++)
    surfaces.dispose()
    expect(freed).toBe(2)
    restore()
  })

  test('a map that cannot be loaded leaves the plain surface', async () => {
    const { asked, restore } = network()
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const material = createSurfaces().make('leather', cloth) as Cloth
    const plain = material.map
    for (let i = 0; i < 3; i++) {
      for (const { fail } of asked.splice(0)) fail()
      await settle()
    }
    expect(material.map).toBe(plain)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    restore()
  })

  test('the app ships every map that the body asks for', () => {
    const { asked, restore } = network()
    const surfaces = createSurfaces()
    for (const part of ['trousers', 'jacket', 'shirt', 'leather', 'skin'])
      surfaces.make(part, cloth)
    const paths = new Set(asked.map(({ url }) => new URL(url).pathname))
    expect(paths.size).toBeGreaterThan(0)
    const app = `${import.meta.dir}/../../../../../../apps/editor/public`
    for (const path of paths) expect(existsSync(app + path)).toBe(true)
    restore()
  })

  test('cloth keeps its scale all along a limb: a metre of uv is a metre of cloth', () => {
    const rig = createFirstPersonBodyRig()
    rigs.push(rig)
    const jacket = rig.root.getObjectByName('first-person-body-jacket') as THREE.SkinnedMesh
    const { position, uv } = jacket.geometry.attributes
    const index = jacket.geometry.index!
    const at = [0, 1, 2].map(() => new THREE.Vector3())
    const on = [0, 1, 2].map(() => new THREE.Vector2())
    let [close, all] = [0, 0]
    for (let i = 0; i < index.count; i += 3) {
      for (const k of [0, 1, 2]) {
        at[k]!.fromBufferAttribute(position!, index.getX(i + k))
        on[k]!.fromBufferAttribute(uv!, index.getX(i + k))
      }
      const area = at[1]!.sub(at[0]!).cross(at[2]!.sub(at[0]!)).length()
      const laid = Math.abs(on[1]!.sub(on[0]!).cross(on[2]!.sub(on[0]!)))
      all += area
      if (Math.abs(laid / area - 1) < 0.15) close += area
    }
    expect(close / all).toBeGreaterThan(0.9)
  })
})
