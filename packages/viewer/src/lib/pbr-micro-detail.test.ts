// @ts-expect-error — bun:test comes from the test runtime.
import { expect, test } from 'bun:test'
import { MaterialProperties } from '@pascal-app/core'
import { DataTexture, FrontSide, RedFormat, Texture } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { createMaterial, materialCastsShadow } from './materials'
import {
  applyFinishDetail,
  createRefractiveGlass,
  isContinuousFinish,
  packRoughnessMap,
} from './pbr-micro-detail'

test('only continuous finishes receive world-space variation', () => {
  for (const finish of ['concrete', 'plaster', 'white_stucco', 'ground_earth', 'rough-stone']) {
    expect(isContinuousFinish('custom', `/material/${finish}/color.ktx2`)).toBe(true)
  }
  for (const finish of [
    'tile_stone',
    'plaster_tiles',
    'wood_plank',
    'stone_mosaic',
    'concrete_paver',
  ]) {
    expect(isContinuousFinish(undefined, `/material/${finish}/color.webp`)).toBe(false)
  }
  expect(isContinuousFinish(undefined, 'https://stone.test/unknown.jpg?finish=concrete')).toBe(
    false,
  )
  expect(isContinuousFinish('wood', '/material/concrete/color.png')).toBe(false)
})

test('cache identity includes finish treatment even when every scalar matches', () => {
  const properties = MaterialProperties.parse({ color: '#aaaabb' })
  const plaster = createMaterial({ preset: 'plaster', properties }) as MeshStandardNodeMaterial
  const tile = createMaterial({ preset: 'tile', properties }) as MeshStandardNodeMaterial
  expect(plaster).not.toBe(tile)
  expect(plaster.colorNode).not.toBeNull()
  expect(plaster.roughnessNode).not.toBeNull()
  expect(tile.colorNode).toBeNull()
  expect(tile.roughnessNode).toBeNull()
})

test('a patterned finish can filter normals independently of its color', () => {
  const material = new MeshStandardNodeMaterial({ normalMap: new Texture() })
  applyFinishDetail(material, false, true)
  expect(material.colorNode).toBeNull()
  expect(material.roughnessNode).not.toBeNull()
  applyFinishDetail(material, false, false)
  expect(material.roughnessNode).toBeNull()
})

test('unreadable and compressed sources keep the original sampling path', () => {
  expect(packRoughnessMap(new Texture())).toBeUndefined()
})

test('opt-in architectural glass transmits through a single front-facing pane', () => {
  const glass = createRefractiveGlass()
  expect(glass.side).toBe(FrontSide)
  expect(glass.transmission).toBe(1)
  expect(glass.ior).toBe(1.52)
  expect(materialCastsShadow(glass)).toBe(false)
})

test('the R8 upload releases its staging plane and can replay the original green channel', () => {
  const savedImage = globalThis.HTMLImageElement
  const savedCanvas = globalThis.OffscreenCanvas
  let alpha = 255
  let readbacks = 0
  class TestImage {
    complete = true
    naturalWidth = 2
    naturalHeight = 1
  }
  class TestCanvas {
    getContext() {
      return {
        drawImage() {},
        getImageData() {
          readbacks++
          return { data: Uint8Array.of(17, 81, 92, alpha, 99, 143, 12, 255) }
        },
      }
    }
  }
  try {
    globalThis.HTMLImageElement = TestImage as unknown as typeof HTMLImageElement
    globalThis.OffscreenCanvas = TestCanvas as unknown as typeof OffscreenCanvas
    const map = new Texture(new HTMLImageElement())
    const packed = packRoughnessMap(map)!
    const first = packed.image.data
    expect(first).toEqual(Uint8Array.of(81, 143))
    expect(packed.image.data).toBe(first)
    packed.onUpdate!(packed)
    expect(readbacks).toBe(1)
    expect(packed.image.data).toEqual(first)
    expect(packed.image.data).not.toBe(first)
    expect(readbacks).toBe(2)
    alpha = 128
    expect(packRoughnessMap(map)).toBeUndefined()
  } finally {
    globalThis.HTMLImageElement = savedImage
    globalThis.OffscreenCanvas = savedCanvas
  }
})

test('packed R8 roughness graphs are shared across materials with identical structural flags', () => {
  const packedA = new DataTexture(new Uint8Array([120]), 1, 1, RedFormat)
  const packedB = new DataTexture(new Uint8Array([210]), 1, 1, RedFormat)
  const matA = new MeshStandardNodeMaterial({
    roughnessMap: new Texture(),
    normalMap: new Texture(),
  })
  const matB = new MeshStandardNodeMaterial({
    roughnessMap: new Texture(),
    normalMap: new Texture(),
  })

  applyFinishDetail(matA, false, true, packedA)
  applyFinishDetail(matB, false, true, packedB)

  expect(matA.roughnessNode).toBe(matB.roughnessNode)
  expect(matA.customProgramCacheKey()).toBe(matB.customProgramCacheKey())
  expect(matA.userData.__packedRoughnessId).toBe(packedA.id)
  expect(matB.userData.__packedRoughnessId).toBe(packedB.id)

  const texNodes: Array<{ update?: (frame: unknown) => unknown; value: unknown }> = []
  matA.roughnessNode!.traverse(
    (n: { type?: string; update?: (frame: unknown) => unknown; value?: unknown }) => {
      if (n.type === 'TextureNode' && typeof n.update === 'function') texNodes.push(n)
    },
  )
  expect(texNodes.length).toBeGreaterThan(0)
  for (const n of texNodes) n.update?.({ material: matA })
  expect(texNodes[0]!.value).toBe(packedA)
  for (const n of texNodes) n.update?.({ material: matB })
  expect(texNodes[0]!.value).toBe(packedB)

  const cloned = matA.clone()
  expect(cloned.userData.__packedRoughnessId).toBe(packedA.id)
  for (const n of texNodes) n.update?.({ material: cloned })
  expect(texNodes[0]!.value).toBe(packedA)

  applyFinishDetail(matA, false, false)
  expect(matA.userData.__packedRoughnessId).toBeUndefined()
  expect(matA.roughnessNode).toBeNull()
})
