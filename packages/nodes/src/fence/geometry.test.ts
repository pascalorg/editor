import { describe, expect, spyOn, test } from 'bun:test'
import { FenceNode, MaterialProperties } from '@pascal-app/core'
import { clearMaterialCache, ensureKtx2Support, resetKtx2SupportForTests } from '@pascal-app/viewer'
import { type Mesh, type MeshStandardMaterial, Texture } from 'three'
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { buildFenceGeometry } from './geometry'

describe('legacy inline fence KTX2 materials', () => {
  test('legacy inline material receives cold async KTX2 normalMap directly on the built mesh', async () => {
    let resolveNormal!: (tex: Texture) => void
    let normalLoadCount = 0
    const detectSpy = spyOn(KTX2Loader.prototype, 'detectSupport').mockImplementation(
      () => undefined as unknown as KTX2Loader,
    )
    const loadSpy = spyOn(KTX2Loader.prototype, 'load').mockImplementation((url, onLoad) => {
      if (url.includes('oak_normal')) {
        normalLoadCount++
        resolveNormal = (tex) => onLoad(tex as never)
      } else {
        onLoad(new Texture() as never)
      }
    })
    const decodedNormal = new Texture()

    try {
      clearMaterialCache()
      resetKtx2SupportForTests()
      expect(ensureKtx2Support({})).toBe(true)

      const fence = FenceNode.parse({
        id: 'fence_legacy_ktx2',
        type: 'fence',
        start: [0, 0],
        end: [3, 0],
        material: {
          preset: 'custom',
          properties: MaterialProperties.parse({ color: '#c4b8a6' }),
          texture: {
            url: '/material/fence/oak_albedo.ktx2',
            normalMap: '/material/fence/oak_normal.ktx2',
            repeat: [1, 1],
          },
        },
      })

      const group = buildFenceGeometry(fence, undefined, 'rendered', true)
      const meshes: Mesh[] = []
      group.traverse((obj) => {
        if ((obj as Mesh).isMesh) meshes.push(obj as Mesh)
      })
      expect(meshes.length).toBeGreaterThan(0)

      const firstMat = meshes[0]!.material as MeshStandardMaterial
      expect(firstMat.transparent).toBe(false)
      expect(firstMat.opacity).toBe(1)
      expect(firstMat.normalMap ?? null).toBeNull()
      await Promise.resolve()
      await Promise.resolve()
      expect(normalLoadCount).toBe(1)

      resolveNormal(decodedNormal)
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(firstMat.normalMap).not.toBeNull()
      expect(firstMat.normalMap?.source).toBe(decodedNormal.source)
    } finally {
      detectSpy.mockRestore()
      loadSpy.mockRestore()
      decodedNormal.dispose()
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })
})
