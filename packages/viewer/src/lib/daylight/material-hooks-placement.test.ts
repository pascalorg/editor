import { afterEach, expect, test } from 'bun:test'
import { type Mesh, PlaneGeometry, Texture, TextureLoader } from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import { drawMaterials } from '../__tests__/recorded-materials'
import { clearMaterialCache, createMaterial } from '../materials'
import { installDaylightMaterialHooks } from './material-hooks'
import { setDaylightRenderer } from './runtime'

const { load } = TextureLoader.prototype
const [WIDTH, HEIGHT] = [512, 256]

afterEach(() => {
  TextureLoader.prototype.load = load
  clearMaterialCache()
})

function placed(repeat: [number, number], antiTiling?: 'hex') {
  const url = (map: string) => `https://cdn.test/project/slab_${map}.png`
  const material = createMaterial({
    texture: {
      url: url('albedo'),
      normalMap: url('normal'),
      roughnessMap: url('roughness'),
      repeat,
      offset: [0.125, 0.25],
    },
  }) as MeshStandardNodeMaterial
  if (antiTiling) material.userData.antiTiling = antiTiling
  return material
}

for (const finish of [undefined, 'hex'] as const) {
  test(`${finish ?? 'plain'} placements of one image keep their own footprint and transform`, async () => {
    TextureLoader.prototype.load = ((_url, onLoad) => {
      const texture = new Texture({ complete: true, width: WIDTH, height: HEIGHT } as never)
      texture.needsUpdate = true
      onLoad?.(texture as never)
      return texture
    }) as typeof load
    const placements: [number, number][] = [
      [4, 6],
      [24, 3],
    ]
    const materials = placements.map((repeat) => placed(repeat, finish))
    installDaylightMaterialHooks()
    const view = await drawMaterials(
      materials,
      new PlaneGeometry(),
      { width: WIDTH, height: HEIGHT },
      (renderer) => setDaylightRenderer(renderer, true),
    )
    setDaylightRenderer(view.renderer, false)
    // Albedo, normal and roughness: once each for the two materials.
    expect(view.uploads().created).toBe(3)
    const [a, b] = view.meshes as [Mesh, Mesh]
    expect(view.fragmentOf(a)).toBe(view.fragmentOf(b))
    expect(view.fragmentOf(a).includes('textureSampleGrad')).toBe(finish === 'hex')
    for (const [i, mesh] of view.meshes.entries()) {
      const [x, y] = placements[i]!
      const [otherX, otherY] = placements[1 - i]!
      const matrices = view.mat3sOf(mesh).map(({ elements }) => elements)
      // Texels per UV unit, which the specular filter compares with a pixel.
      expect(view.vec4sOf(mesh)).toContainEqual([x * WIDTH, 0, 0, y * HEIGHT])
      expect(matrices).toContainEqual([x, 0, 0, 0, y, 0, 0.125, 0.25, 1])
      expect(view.vec4sOf(mesh)).not.toContainEqual([otherX * WIDTH, 0, 0, otherY * HEIGHT])
      expect(matrices).not.toContainEqual([otherX, 0, 0, 0, otherY, 0, 0.125, 0.25, 1])
    }
  })
}
