import { expect, spyOn, test } from 'bun:test'
import type { MaterialSchema } from '@pascal-app/core'
import { CompressedTexture, type MeshStandardMaterial, NoColorSpace, SRGBColorSpace } from 'three'
import * as decoder from './ktx2-loader'
import { createMaterial, materialMapsSettled, materialTextureLoadState } from './materials'

test('native KTX2 maps wait for the renderer and use decoded textures, including normal and bump maps', async () => {
  // Only release the maps requested here. Other fixtures can be waiting on
  // the shared renderer and must not dispatch work to this test's decoder.
  const ready = Promise.withResolvers<void>()
  const support = spyOn(decoder, 'whenKtx2Ready').mockReturnValue(ready.promise)
  const decodes = new Map<string, (texture: CompressedTexture) => void>()
  const load = spyOn(decoder.ktx2Loader, 'load').mockImplementation((url, onLoad) => {
    decodes.set(url, onLoad)
  })
  const url = 'https://example.com/burj-wall.ktx2'
  const normalMap = 'https://example.com/burj-normal.ktx2'
  const bumpMap = 'https://example.com/burj-bump.ktx2'
  const source = {
    texture: { url, normalMap, bumpMap, repeat: [3, 5], offset: [0.2, 0.1] },
  } as MaterialSchema
  try {
    const pending = materialTextureLoadState().pending
    const wall = createMaterial(source) as MeshStandardMaterial
    const preview = createMaterial(source, 'solid') as MeshStandardMaterial
    expect(load).not.toHaveBeenCalled()
    expect(wall.map).toBeNull()
    expect(materialMapsSettled(wall)).toBe(false)
    expect(materialTextureLoadState().pending).toBe(pending + 3)
    await Bun.sleep(0)
    expect(support).toHaveBeenCalledTimes(3)
    expect(load).not.toHaveBeenCalled()
    ready.resolve()
    await Bun.sleep(0)
    expect(load).toHaveBeenCalledTimes(3)
    preview.dispose()
    const base = new CompressedTexture()
    decodes.get(url)!(base)
    decodes.get(normalMap)!(new CompressedTexture())
    decodes.get(bumpMap)!(new CompressedTexture())
    await Bun.sleep(0)
    expect(wall.map).toBe(base)
    expect(wall.map!.colorSpace).toBe(SRGBColorSpace)
    expect(wall.normalMap!.colorSpace).toBe(NoColorSpace)
    expect(wall.bumpMap!.colorSpace).toBe(NoColorSpace)
    expect(wall.map!.repeat.toArray()).toEqual([3, 5])
    expect(wall.normalMap!.offset.toArray()).toEqual([0.2, 0.1])
    expect(materialMapsSettled(wall)).toBe(true)
    expect(materialTextureLoadState().pending).toBe(pending)
    expect(preview.map).toBeNull()
    expect(materialMapsSettled(preview)).toBe(true)
  } finally {
    load.mockRestore()
    support.mockRestore()
  }
})
