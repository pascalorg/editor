// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, spyOn, test } from 'bun:test'
import {
  DoorNode,
  MaterialPresetPayloadSchema,
  MaterialProperties,
  type MaterialSchema,
  WindowNode,
} from '@pascal-app/core'
import { doorStyleLook } from '@pascal-app/core/building'
import {
  CompressedTexture,
  DataTexture,
  FileLoader,
  FrontSide,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  UnsignedByteType,
} from 'three'
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { WorkerPool } from 'three/examples/jsm/utils/WorkerPool.js'
import { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import {
  createMaterial as createSceneMaterial,
  materialCastsShadow,
  resolveMaterialRef as resolveSceneMaterialRef,
} from '../index'
import { buildDoorPreviewMesh } from '../systems/door/door-system'
import { buildWindowPreviewMesh } from '../systems/window/window-system'
import {
  ensureKtx2Support,
  isKtx2Url,
  ktx2Loader,
  ktx2TextureLoadState,
  resetKtx2SupportForTests,
} from './ktx2-loader'
import {
  applyMaterialPresetToMaterials,
  clearMaterialCache,
  configureMaterialAnisotropy,
  createMaterial,
  createMaterialFromPreset,
  getMaterialTextureVersion,
  getTextureKey,
  materialMapsSettled,
  materialTextureLoadState,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
  resolveTextureRepeat,
} from './materials'

function materialWithRepeat(repeat: unknown): MaterialSchema {
  return {
    texture: {
      url: 'https://example.com/texture.png',
      repeat,
    },
  } as unknown as MaterialSchema
}

describe('legacy texture repeat values', () => {
  test('normalizes tuple, scalar, and Vector2-shaped repeats', () => {
    expect(resolveTextureRepeat([2, 3], undefined)).toEqual([2, 3])
    expect(resolveTextureRepeat(2, undefined)).toEqual([2, 2])
    expect(resolveTextureRepeat({ x: 2, y: 3 }, undefined)).toEqual([2, 3])
  })

  test('falls back to scale for malformed repeats', () => {
    expect(resolveTextureRepeat({ width: 2 }, 4)).toEqual([4, 4])
  })

  test('keeps distinct Vector2-shaped repeats in distinct cache entries', () => {
    expect(getTextureKey(materialWithRepeat({ x: 2, y: 3 }))).not.toBe(
      getTextureKey(materialWithRepeat({ x: 4, y: 5 })),
    )
  })
})

describe('native texture placement', () => {
  const placed = (offset: [number, number]): MaterialSchema => ({
    texture: {
      url: 'https://example.com/tile.png',
      repeat: [2, 2],
      offset,
      normalMap: 'https://example.com/tile-normal.png',
      normalScale: 0.5,
      bumpMap: 'https://example.com/tile-height.png',
    },
  })

  // TextureLoader creates an <img>; no request is made in this runtime.
  function withImageStub<T>(run: () => T): T {
    const previous = globalThis.document
    globalThis.document = {
      createElementNS: () => ({ addEventListener() {}, removeEventListener() {} }),
    } as unknown as Document
    try {
      return run()
    } finally {
      globalThis.document = previous
    }
  }

  test('offset, normal and bump maps share the albedo placement; maps stay linear', () => {
    const material = withImageStub(() =>
      createMaterial(placed([0.25, 0.5]), 'rendered'),
    ) as MeshStandardNodeMaterial
    for (const map of [material.map, material.normalMap, material.bumpMap]) {
      expect(map?.offset.toArray()).toEqual([0.25, 0.5])
      expect(map?.repeat.toArray()).toEqual([2, 2])
      expect(map?.anisotropy).toBe(8)
    }
    expect(material.map?.colorSpace).toBe(SRGBColorSpace)
    expect(material.normalMap?.colorSpace).toBe(NoColorSpace)
    expect(material.bumpMap?.colorSpace).toBe(NoColorSpace)
    expect(material.normalScale.toArray()).toEqual([0.5, 0.5])
    expect(material.bumpScale).toBe(1)
  })

  test('cached finish maps follow hardware limits', () => {
    const mat = withImageStub(() => createMaterial(placed([0.1, 0.3]))) as MeshStandardNodeMaterial
    try {
      for (const [limit, expected] of [
        [32, 16],
        [4, 4],
        [0, 1],
        [Number.NaN, 8],
      ] as const) {
        configureMaterialAnisotropy(limit)
        expect(mat.map?.anisotropy).toBe(expected)
        expect(mat.normalMap?.anisotropy).toBe(expected)
      }
    } finally {
      configureMaterialAnisotropy()
    }
  })

  test('a different offset is a different texture and material', () => {
    expect(getTextureKey(placed([0, 0]))).not.toBe(getTextureKey(placed([0.5, 0])))
    const [first, second] = withImageStub(() => [
      createMaterial(placed([0, 0]), 'rendered') as MeshStandardNodeMaterial,
      createMaterial(placed([0.5, 0]), 'rendered') as MeshStandardNodeMaterial,
    ])
    expect(first).not.toBe(second)
    expect(first.map).not.toBe(second.map)
    expect(second.map?.offset.toArray()).toEqual([0.5, 0])
  })
})

describe('shared flat slot defaults', () => {
  test('interns colors by case, roughness, and shading with cache ownership', () => {
    const rendered = resolveSlotDefaultMaterial('#AbCdEf', 'rendered', 0.75)
    expect(rendered).toBe(resolveSlotDefaultMaterial('#abcdef', 'rendered', 0.75))
    expect(rendered.userData.__pascalCachedMaterial).toBe(true)
    expect(rendered).toBeInstanceOf(MeshStandardNodeMaterial)
    expect((rendered as MeshStandardNodeMaterial).color.getHexString()).toBe('abcdef')
    expect((rendered as MeshStandardNodeMaterial).roughness).toBe(0.75)
    expect((rendered as MeshStandardNodeMaterial).metalness).toBe(0)
    expect(rendered).not.toBe(resolveSlotDefaultMaterial('#abcdef', 'rendered', 0.9))
    const solid = resolveSlotDefaultMaterial('#ABCDEF', 'solid', 0.75)
    expect(solid).not.toBe(rendered)
    expect(solid).toBeInstanceOf(MeshLambertNodeMaterial)
    expect(solid).toBe(resolveSlotDefaultMaterial('#abcdef', 'solid', 0.75))
    expect(solid.userData.__pascalCachedMaterial).toBe(true)
  })
})

describe('material shadow policy', () => {
  test('library glass does not cast in either shading mode, independent of its name', () => {
    for (const shading of ['solid', 'rendered'] as const) {
      const glass = resolveMaterialRef('library:preset-glass', undefined, shading)!
      expect(glass.name).not.toBe('glass')
      expect(materialCastsShadow(glass)).toBe(false)
      const opaque = resolveSlotDefaultMaterial('#cccccc', shading)
      expect(materialCastsShadow(opaque)).toBe(true)
      expect(materialCastsShadow([opaque, glass])).toBe(false)
    }
  })

  test('transmission and glass opacity suppress casting, while tinted and opaque materials cast', () => {
    const transmitting = new MeshPhysicalMaterial({ transmission: 0.9 })
    const transparent = new MeshStandardMaterial({ transparent: true, opacity: 0.3 })
    const tinted = new MeshStandardMaterial({ transparent: true, opacity: 0.8 })
    const opaque = new MeshStandardMaterial()
    opaque.name = 'glass'
    expect(materialCastsShadow(transmitting)).toBe(false)
    expect(materialCastsShadow(transparent)).toBe(false)
    expect(materialCastsShadow(tinted)).toBe(true)
    expect(materialCastsShadow(opaque)).toBe(true)
  })
})

describe('authored transparency', () => {
  test('a scene material keeps its opacity and reflection intensity independently of glass styling', () => {
    const properties = MaterialProperties.parse({
      color: '#789ca2',
      roughness: 0.14,
      opacity: 0.38,
      transparent: true,
    })
    const preset = createSceneMaterial({ preset: 'glass', properties }) as MeshStandardNodeMaterial
    const materials = {
      mat_authored: {
        id: 'mat_authored' as const,
        name: 'Authored glass',
        material: { preset: 'custom' as const, properties },
      },
    }
    const authored = resolveSceneMaterialRef(
      'scene:mat_authored',
      materials,
    ) as MeshStandardNodeMaterial
    expect(authored.opacity).toBe(0.38)
    expect(authored.opacityNode).toBeNull()
    expect(authored.envMapIntensity).toBe(1)
    expect(authored.color.getHexString()).toBe('789ca2')
    expect(authored.roughness).toBe(0.14)
    expect(materialCastsShadow(authored)).toBe(false)
    expect(preset.opacityNode).not.toBeNull()
    expect(preset.envMapIntensity).toBe(1.4)
    expect(preset).not.toBe(authored)
    expect(resolveSceneMaterialRef('scene:mat_authored', materials)).toBe(authored)
  })
})

describe('plain colour material refs', () => {
  test('a #rrggbb slot value paints that colour, as material.properties.color does', () => {
    const material = resolveMaterialRef(
      '#2F5585',
      undefined,
      'rendered',
    ) as MeshStandardNodeMaterial
    expect(material).toBeInstanceOf(MeshStandardNodeMaterial)
    expect(material.color.getHexString()).toBe('2f5585')
    expect(material).toBe(
      createMaterial({ properties: MaterialProperties.parse({ color: '#2f5585' }) }, 'rendered'),
    )
  })
})

describe('catalog maps the asset CDN does not have yet', () => {
  test('a CDN miss loads the app’s own copy of the map', async () => {
    const requested: string[] = []
    const original = TextureLoader.prototype.loadAsync
    TextureLoader.prototype.loadAsync = ((url: string) => {
      requested.push(url)
      return url.startsWith('/')
        ? Promise.resolve(new Texture())
        : Promise.reject(new Error('404 on the CDN'))
    }) as typeof original
    try {
      const material = createMaterialFromPreset({
        maps: { albedoMap: '/material/test/cdn-miss_basecolor.webp' },
        mapProperties: { color: '#ffffff' },
      } as never) as MeshStandardNodeMaterial
      await Bun.sleep(0)
      await Promise.resolve()
      expect(requested).toEqual([
        expect.stringMatching(/^https?:\/\/.+\/material\/test\/cdn-miss_basecolor\.webp$/),
        '/material/test/cdn-miss_basecolor.webp',
      ])
      expect(material.map).toBeInstanceOf(Texture)
    } finally {
      TextureLoader.prototype.loadAsync = original
    }
  })
})

describe('a material settles on its own maps', () => {
  test('in flight until its map lands; another material loading does not hold it', async () => {
    const held: Array<() => void> = []
    const original = TextureLoader.prototype.loadAsync
    TextureLoader.prototype.loadAsync = ((url: string) =>
      url.includes('settle-slow')
        ? new Promise<Texture>((resolve) => held.push(() => resolve(new Texture())))
        : Promise.resolve(new Texture())) as typeof original
    try {
      const slow = createMaterialFromPreset({
        maps: { albedoMap: 'https://cdn.test/material/test/settle-slow_basecolor.webp' },
        mapProperties: { color: '#ffffff' },
      } as never) as MeshStandardNodeMaterial
      const fast = createMaterialFromPreset({
        maps: { albedoMap: 'https://cdn.test/material/test/settle-fast_basecolor.webp' },
        mapProperties: { color: '#ffffff' },
      } as never) as MeshStandardNodeMaterial
      expect(materialMapsSettled(slow)).toBe(false)
      await Bun.sleep(0)
      expect(materialMapsSettled(fast)).toBe(true)
      expect(fast.map).toBeInstanceOf(Texture)
      expect(materialMapsSettled(slow)).toBe(false)

      for (const release of held) release()
      await Bun.sleep(0)
      expect(materialMapsSettled(slow)).toBe(true)
      expect(slow.map).toBeInstanceOf(Texture)
    } finally {
      TextureLoader.prototype.loadAsync = original
    }
  })

  test('a map that fails settles the material without it', async () => {
    const original = TextureLoader.prototype.loadAsync
    TextureLoader.prototype.loadAsync = (() =>
      Promise.reject(new Error('404'))) as unknown as typeof original
    try {
      const material = createMaterialFromPreset({
        maps: { albedoMap: 'https://cdn.test/material/test/settle-missing_basecolor.webp' },
        mapProperties: { color: '#ffffff' },
      } as never) as MeshStandardNodeMaterial
      await Bun.sleep(0)
      expect(materialMapsSettled(material)).toBe(true)
      expect(material.map).toBeFalsy()
    } finally {
      TextureLoader.prototype.loadAsync = original
    }
  })
})

for (const [id, opacity, roughness] of [
  ['preset-glass-frosted', 0.6, 0.6],
  ['preset-glass-tinted', 0.45, 0.1],
] as const) {
  test(`${id} resolves through both opening glass slots without transmission or DoubleSide`, () => {
    const ref = `library:${id}`
    const expected = resolveMaterialRef(ref, undefined, 'rendered')!
    expect(expected.side).toBe(FrontSide)
    expect(expected.opacity).toBe(opacity)
    expect((expected as MeshStandardMaterial).roughness).toBe(roughness)
    expect((expected as MeshPhysicalMaterial).transmission ?? 0).toBe(0)
    for (const root of [
      buildDoorPreviewMesh(DoorNode.parse({ ...doorStyleLook('glass'), slots: { glass: ref } })),
      buildWindowPreviewMesh(WindowNode.parse({ slots: { glass: ref } })),
    ]) {
      const glass: Mesh[] = []
      root.traverse((part) => {
        if (part instanceof Mesh && part.userData.slotId === 'glass') glass.push(part)
      })
      expect(glass.length).toBeGreaterThan(0)
      for (const part of glass) expect(part.material).toBe(expected)
    }
  })
}

describe('native KTX2 scene materials', () => {
  test('isKtx2Url matches .ktx2 extensions with optional queries or fragments', () => {
    expect(isKtx2Url('/material/fabric/linen/albedo.ktx2')).toBe(true)
    expect(isKtx2Url('https://cdn.example.com/MAP.KTX2?v=2#frag')).toBe(true)
    expect(isKtx2Url('/material/tile/albedo.png')).toBe(false)
    expect(isKtx2Url('/material/ktx2-folder/albedo.webp')).toBe(false)
    expect(isKtx2Url('/image.webp?source=panel.ktx2#preview')).toBe(false)
    expect(isKtx2Url('/image.webp#panel.ktx2')).toBe(false)
    expect(isKtx2Url('https://cdn.example.com/a.ktx2.webp?v=1')).toBe(false)
  })

  test('loads .ktx2 maps via whenKtx2Ready/loadManagedAsync without crashing before wrapS configuration', async () => {
    const ktx2Proto = ktx2Loader as unknown as {
      detectSupport: (renderer: unknown) => void
    }
    let failNextLoad = false
    const detectSpy = spyOn(ktx2Proto, 'detectSupport').mockImplementation(() => {})
    const loadSpy = spyOn(KTX2Loader.prototype, 'load').mockImplementation(
      (_url, onLoad, _onProgress, onError) => {
        queueMicrotask(() => {
          if (failNextLoad) onError?.(new Error('simulated 404 ktx2 error'))
          else onLoad(new Texture() as never)
        })
      },
    )
    const sceneMaterials = {
      mat_ktx2_linen: {
        id: 'mat_ktx2_linen' as const,
        name: 'Warm Linen KTX2',
        material: {
          preset: 'custom' as const,
          texture: {
            url: '/material/test/warm_linen_basecolor_512.ktx2',
            repeat: [3, 2] as [number, number],
            offset: [0.25, 0.5] as [number, number],
            normalMap: '/material/test/warm_linen_normal_512.ktx2',
            normalScale: 0.75,
            bumpMap: '/material/test/warm_linen_bump_512.ktx2?v=1',
            bumpScale: 0.4,
          },
          properties: MaterialProperties.parse({ color: '#fff4e0', roughness: 0.85 }),
        },
      },
    }
    try {
      const startMaterialTexVer = getMaterialTextureVersion()
      // Create BEFORE ensureKtx2Support fires — must not throw synchronously!
      const mat = resolveMaterialRef(
        'scene:mat_ktx2_linen',
        sceneMaterials,
        'rendered',
      ) as MeshStandardNodeMaterial
      expect(mat).toBeInstanceOf(MeshStandardNodeMaterial)
      const initialVersion = mat.version

      expect(ensureKtx2Support({})).toBe(true)
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(mat.map).toBeInstanceOf(Texture)
      expect(mat.normalMap).toBeInstanceOf(Texture)
      expect(mat.bumpMap).toBeInstanceOf(Texture)
      expect(mat.map?.wrapS).toBe(RepeatWrapping)
      expect(mat.map?.wrapT).toBe(RepeatWrapping)
      expect(mat.map?.repeat.toArray()).toEqual([3, 2])
      expect(mat.map?.offset.toArray()).toEqual([0.25, 0.5])
      expect(mat.map?.colorSpace).toBe(SRGBColorSpace)
      expect(mat.normalMap?.colorSpace).toBe(NoColorSpace)
      expect(mat.bumpMap?.colorSpace).toBe(NoColorSpace)
      expect(mat.normalScale.toArray()).toEqual([0.75, 0.75])
      expect(mat.bumpScale).toBe(0.4)
      expect(mat.version).toBeGreaterThan(initialVersion)
      expect(getMaterialTextureVersion()).toBeGreaterThan(startMaterialTexVer)

      // Subsequent material with different base tint shares the cached KTX2 texture synchronously.
      const callsBeforeReuse = loadSpy.mock.calls.length
      const tinted = createMaterial(
        {
          ...sceneMaterials.mat_ktx2_linen.material,
          properties: MaterialProperties.parse({ color: '#e8dcc0', roughness: 0.85 }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      expect(tinted.map).toBe(mat.map)
      expect(tinted.normalMap).toBe(mat.normalMap)
      expect(tinted.bumpMap).toBe(mat.bumpMap)
      expect(loadSpy.mock.calls.length).toBe(callsBeforeReuse)

      // Failed .ktx2 fetch leaves slot null without crashing.
      failNextLoad = true
      const failedMat = createMaterial(
        {
          preset: 'custom',
          texture: { url: '/material/test/missing_512.ktx2', repeat: [1, 1] },
          properties: MaterialProperties.parse({ color: '#cccccc' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }
      expect(failedMat.map).toBeNull()
      expect(materialTextureLoadState().failed).toBeGreaterThan(0)
    } finally {
      detectSpy.mockRestore()
      loadSpy.mockRestore()
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })

  test('clones coalesced KTX2 textures across concurrent placements and presets', async () => {
    const ktx2Proto = ktx2Loader as unknown as {
      detectSupport: (renderer: unknown) => void
    }
    const detectSpy = spyOn(ktx2Proto, 'detectSupport').mockImplementation(() => {})
    const sharedDecoded = new Texture()
    const fallbackDecoded = new Texture()
    const loadSpy = spyOn(KTX2Loader.prototype, 'load').mockImplementation((url, onLoad) => {
      queueMicrotask(() => {
        onLoad((url.includes('shared_stone') ? sharedDecoded : fallbackDecoded) as never)
      })
    })
    try {
      expect(ensureKtx2Support({})).toBe(true)
      const matA = createMaterial(
        {
          preset: 'custom',
          texture: {
            url: '/material/test/shared_stone_512.ktx2',
            repeat: [2, 3],
            offset: [0.1, 0.2],
          },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      const matB = createMaterial(
        {
          preset: 'custom',
          texture: {
            url: '/material/test/shared_stone_512.ktx2',
            repeat: [5, 7],
            offset: [0.4, 0.6],
          },
          properties: MaterialProperties.parse({ color: '#eeeeee' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      const matC = createMaterial(
        {
          preset: 'custom',
          texture: {
            url: '/material/test/other_base_512.ktx2',
            normalMap: '/material/test/shared_stone_512.ktx2',
            repeat: [1, 1],
          },
          properties: MaterialProperties.parse({ color: '#dddddd' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial

      const presetA = new MeshStandardNodeMaterial()
      const presetB = new MeshStandardNodeMaterial()
      applyMaterialPresetToMaterials(
        presetA,
        MaterialPresetPayloadSchema.parse({
          maps: { albedoMap: '/material/test/shared_stone_512.ktx2' },
          mapProperties: { repeatX: 2, repeatY: 2 },
        }),
      )
      applyMaterialPresetToMaterials(
        presetB,
        MaterialPresetPayloadSchema.parse({
          maps: { albedoMap: '/material/test/shared_stone_512.ktx2' },
          mapProperties: { repeatX: 6, repeatY: 4 },
        }),
      )

      for (let i = 0; i < 6; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(matA.map).toBeInstanceOf(Texture)
      expect(matB.map).toBeInstanceOf(Texture)
      expect(matA.map).not.toBe(matB.map)
      expect(matA.map).not.toBe(sharedDecoded)
      expect(matB.map).not.toBe(sharedDecoded)
      expect(matA.map?.source).toBe(sharedDecoded.source)
      expect(matB.map?.source).toBe(sharedDecoded.source)
      expect(matA.map?.repeat.toArray()).toEqual([2, 3])
      expect(matA.map?.offset.toArray()).toEqual([0.1, 0.2])
      expect(matA.map?.colorSpace).toBe(SRGBColorSpace)
      expect(matB.map?.repeat.toArray()).toEqual([5, 7])
      expect(matB.map?.offset.toArray()).toEqual([0.4, 0.6])
      expect(matC.normalMap).toBeInstanceOf(Texture)
      expect(matC.normalMap?.colorSpace).toBe(NoColorSpace)
      expect(matA.map?.colorSpace).toBe(SRGBColorSpace)

      expect(presetA.map).toBeInstanceOf(Texture)
      expect(presetB.map).toBeInstanceOf(Texture)
      expect(presetA.map).not.toBe(presetB.map)
      expect(presetA.map?.source).toBe(sharedDecoded.source)
      expect(presetB.map?.source).toBe(sharedDecoded.source)
      expect(presetA.map?.repeat.toArray()).toEqual([2, 2])
      expect(presetB.map?.repeat.toArray()).toEqual([6, 4])
    } finally {
      detectSpy.mockRestore()
      loadSpy.mockRestore()
      sharedDecoded.dispose()
      fallbackDecoded.dispose()
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })

  test('ignores stale KTX2 completions and failures that settle after clearMaterialCache', async () => {
    const ktx2Proto = ktx2Loader as unknown as {
      detectSupport: (renderer: unknown) => void
    }
    const deferred = <T>() => {
      let resolve!: (value: T) => void
      let reject!: (reason?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    const oldOk = deferred<Texture>()
    const newOk = deferred<Texture>()
    const oldErr = deferred<Texture>()
    const oldPreset = deferred<Texture>()
    let raceOkCalls = 0
    const detectSpy = spyOn(ktx2Proto, 'detectSupport').mockImplementation(() => {})
    const loadSpy = spyOn(KTX2Loader.prototype, 'load').mockImplementation(
      (url, onLoad, _onProgress, onError) => {
        let p: Promise<Texture>
        if (url.includes('race_ok')) {
          raceOkCalls++
          p = raceOkCalls === 1 ? oldOk.promise : newOk.promise
        } else if (url.includes('race_err')) {
          p = oldErr.promise
        } else if (url.includes('race_preset')) {
          p = oldPreset.promise
        } else {
          p = Promise.resolve(new Texture())
        }
        p.then(
          (tex) => onLoad(tex as never),
          (err) => onError?.(err),
        )
      },
    )

    const oldTex = new Texture()
    const newTex = new Texture()
    const oldPresetTex = new Texture()
    try {
      clearMaterialCache()
      expect(ensureKtx2Support({})).toBe(true)

      const baseRaceConfig = {
        preset: 'custom' as const,
        texture: { url: '/material/test/race_ok_512.ktx2', repeat: [2, 2] as [number, number] },
        properties: MaterialProperties.parse({ color: '#ffffff' }),
      }
      const oldMat = createMaterial(baseRaceConfig, 'rendered') as MeshStandardNodeMaterial
      const oldErrMat = createMaterial(
        {
          preset: 'custom',
          texture: { url: '/material/test/race_err_512.ktx2', repeat: [1, 1] },
          properties: MaterialProperties.parse({ color: '#dddddd' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      const oldPresetMat = new MeshStandardNodeMaterial()
      applyMaterialPresetToMaterials(
        oldPresetMat,
        MaterialPresetPayloadSchema.parse({
          maps: { albedoMap: '/material/test/race_preset_512.ktx2' },
          mapProperties: {},
        }),
      )

      await Promise.resolve()
      await Promise.resolve()
      expect(raceOkCalls).toBe(1)

      clearMaterialCache()

      const newMat = createMaterial(baseRaceConfig, 'rendered') as MeshStandardNodeMaterial
      await Promise.resolve()
      await Promise.resolve()
      const callsBeforeSettle = raceOkCalls
      expect(callsBeforeSettle).toBe(2)

      oldErr.reject(new Error('pre-clear failure'))
      oldOk.resolve(oldTex)
      oldPreset.resolve(oldPresetTex)
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(oldMat.map).toBeNull()
      expect(oldErrMat.map).toBeNull()
      expect(oldPresetMat.map).toBeNull()
      expect(materialTextureLoadState().failed).toBe(0)
      expect(ktx2TextureLoadState().failed).toBe(0)
      expect(newMat.map).toBeNull()

      // Stale settlement must neither populate textureCache nor evict the active pending promise.
      const siblingNewMat = createMaterial(
        {
          ...baseRaceConfig,
          properties: MaterialProperties.parse({ color: '#f5f5f5' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      await Promise.resolve()
      await Promise.resolve()
      expect(siblingNewMat.map).toBeNull()
      expect(raceOkCalls).toBe(callsBeforeSettle)

      newOk.resolve(newTex)
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(oldMat.map).toBeNull()
      expect(oldPresetMat.map).toBeNull()
      expect(newMat.map?.source).toBe(newTex.source)
      expect(siblingNewMat.map?.source).toBe(newTex.source)
    } finally {
      detectSpy.mockRestore()
      loadSpy.mockRestore()
      oldTex.dispose()
      newTex.dispose()
      oldPresetTex.dispose()
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })

  test('successful KTX2 origin fallback clears material pending without leaving a shared failure', async () => {
    const ktx2Proto = ktx2Loader as unknown as {
      detectSupport: (renderer: unknown) => void
    }
    const fallbackTex = new Texture()
    const loadedUrls: string[] = []
    const detectSpy = spyOn(ktx2Proto, 'detectSupport').mockImplementation(() => {})
    const loadSpy = spyOn(KTX2Loader.prototype, 'load').mockImplementation(
      (url, onLoad, _onProgress, onError) => {
        loadedUrls.push(url)
        queueMicrotask(() => {
          if (!url.startsWith('/')) {
            onError?.(new Error('CDN miss'))
          } else {
            onLoad(fallbackTex as never)
          }
        })
      },
    )

    try {
      clearMaterialCache()
      resetKtx2SupportForTests()
      expect(ensureKtx2Support({})).toBe(true)

      const mat = createMaterial(
        {
          preset: 'custom',
          texture: { url: '/material/test/origin_fallback_512.ktx2', repeat: [2, 2] },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial

      for (let i = 0; i < 8; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(loadedUrls).toEqual([
        expect.stringMatching(/^https?:\/\/.+\/material\/test\/origin_fallback_512\.ktx2$/),
        '/material/test/origin_fallback_512.ktx2',
      ])
      expect(mat.map).toBeInstanceOf(Texture)
      expect(mat.map?.source).toBe(fallbackTex.source)
      expect(materialTextureLoadState()).toEqual({ pending: 0, failed: 0 })
      expect(ktx2TextureLoadState()).toEqual({ pending: 0, failed: 0 })
    } finally {
      detectSpy.mockRestore()
      loadSpy.mockRestore()
      fallbackTex.dispose()
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })

  test('preserves GLTF KTX2 failures across clearMaterialCache and late completions', async () => {
    const ktx2Proto = ktx2Loader as unknown as {
      detectSupport: (renderer: unknown) => void
    }
    const callbacks = new Map<string, (err: unknown) => void>()
    const detectSpy = spyOn(ktx2Proto, 'detectSupport').mockImplementation(() => {})
    const superLoadSpy = spyOn(KTX2Loader.prototype, 'load').mockImplementation(
      (url, _onLoad, _onProgress, onError) => {
        callbacks.set(url, (err) => onError?.(err))
      },
    )

    try {
      clearMaterialCache()
      resetKtx2SupportForTests()
      expect(ensureKtx2Support({})).toBe(true)

      ktx2Loader.load(
        '/gltf/hero_immediate_fail.ktx2',
        () => {},
        undefined,
        () => {},
      )
      ktx2Loader.load(
        '/gltf/hero_late_fail.ktx2',
        () => {},
        undefined,
        () => {},
      )
      expect(ktx2TextureLoadState().pending).toBe(2)

      callbacks.get('/gltf/hero_immediate_fail.ktx2')?.(new Error('404 gltf immediate'))
      expect(ktx2TextureLoadState()).toEqual({ pending: 1, failed: 1 })

      clearMaterialCache()
      expect(ktx2TextureLoadState()).toEqual({ pending: 1, failed: 1 })

      callbacks.get('/gltf/hero_late_fail.ktx2')?.(new Error('404 gltf late'))
      expect(materialTextureLoadState().failed).toBe(0)
      expect(ktx2TextureLoadState()).toEqual({ pending: 0, failed: 2 })
    } finally {
      detectSpy.mockRestore()
      superLoadSpy.mockRestore()
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })

  test('pending native KTX2 load cannot overwrite a newer map-free preset', async () => {
    const ktx2Proto = ktx2Loader as unknown as {
      detectSupport: (renderer: unknown) => void
    }
    const nativeResolvers: Array<(tex: Texture) => void> = []
    const detectSpy = spyOn(ktx2Proto, 'detectSupport').mockImplementation(() => {})
    const loadSpy = spyOn(KTX2Loader.prototype, 'load').mockImplementation((_url, onLoad) => {
      nativeResolvers.push((tex) => onLoad(tex as never))
    })
    const lateTex = new Texture()

    try {
      clearMaterialCache()
      expect(ensureKtx2Support({})).toBe(true)

      const mat = createMaterial(
        {
          preset: 'custom',
          texture: {
            url: '/material/test/native_overwritten_albedo_512.ktx2',
            normalMap: '/material/test/native_overwritten_normal_512.ktx2',
            repeat: [1, 1],
          },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial

      await Promise.resolve()
      await Promise.resolve()
      expect(mat.map).toBeNull()
      expect(mat.normalMap).toBeNull()
      expect(nativeResolvers.length).toBe(2)

      applyMaterialPresetToMaterials(
        mat,
        MaterialPresetPayloadSchema.parse({
          maps: {},
          mapProperties: { color: '#334455', roughness: 0.7 },
        }),
      )
      expect(mat.map).toBeNull()
      expect(mat.normalMap).toBeNull()

      for (const resolve of nativeResolvers) resolve(lateTex)
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(mat.map).toBeNull()
      expect(mat.normalMap).toBeNull()
    } finally {
      detectSpy.mockRestore()
      loadSpy.mockRestore()
      lateTex.dispose()
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })

  test('concurrent loads of a block-misaligned KTX2 share the converted DataTexture instead of leaking raw CompressedTexture', async () => {
    const makeMisalignedKtx2Buffer = () => {
      const buf = new ArrayBuffer(144)
      const bytes = new Uint8Array(buf)
      bytes.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0)
      const v = new DataView(buf)
      v.setUint32(12, 0, true) // vkFormat = 0 (Basis)
      v.setUint32(16, 1, true)
      v.setUint32(20, 511, true)
      v.setUint32(24, 512, true)
      v.setUint32(36, 1, true)
      v.setUint32(40, 1, true)
      v.setUint32(44, 0, true)
      v.setUint32(48, 104, true)
      v.setUint32(52, 28, true)
      v.setBigUint64(80, 132n, true)
      v.setBigUint64(88, 8n, true)
      v.setBigUint64(96, 8n, true)
      v.setUint32(104, 28, true)
      v.setUint16(108, 0, true)
      v.setUint16(110, 0, true)
      v.setUint16(112, 2, true)
      v.setUint16(114, 24, true)
      return buf
    }

    const buffersByUrl = new Map<string, ArrayBuffer>([
      ['/material/test/odd_511x512.ktx2', makeMisalignedKtx2Buffer()],
      ['/material/test/odd_511x512_placement.ktx2', makeMisalignedKtx2Buffer()],
    ])
    const pendingFetches = new Map<string, Array<(buf: ArrayBuffer) => void>>()
    const fileLoadSpy = spyOn(FileLoader.prototype, 'load').mockImplementation((url, onLoad) => {
      const buf = buffersByUrl.get(url)
      if (!buf) throw new Error(`Unexpected FileLoader URL in test: ${url}`)
      const existing = pendingFetches.get(url)
      if (existing) {
        existing.push((loaded) => onLoad?.(loaded))
        return undefined as never
      }
      const callbacks: Array<(loaded: ArrayBuffer) => void> = [(loaded) => onLoad?.(loaded)]
      pendingFetches.set(url, callbacks)
      queueMicrotask(() => {
        pendingFetches.delete(url)
        for (const cb of callbacks) cb(buf)
      })
      return undefined as never
    })
    const initSpy = spyOn(KTX2Loader.prototype, 'init').mockImplementation(() => Promise.resolve())
    const postMessageSpy = spyOn(WorkerPool.prototype, 'postMessage').mockImplementation(
      () =>
        new Promise((resolve) => {
          queueMicrotask(() => {
            resolve({
              data: {
                type: 'transcode',
                data: {
                  faces: [
                    {
                      mipmaps: [
                        // Three.js KTX2Loader single-level Basis worker reports block-padded
                        // mip dimensions (512x512) while allocating unpadded RGBA32 pixels.
                        { data: new Uint8Array(511 * 512 * 4), width: 512, height: 512 },
                      ],
                    },
                  ],
                  width: 511,
                  height: 512,
                  format: RGBAFormat,
                  type: UnsignedByteType,
                  dfdFlags: 0,
                },
              },
            } as never)
          })
        }),
    )

    const disposedTextures: Texture[] = []
    const disposedMaterials: MeshStandardNodeMaterial[] = []
    try {
      clearMaterialCache()
      expect(ensureKtx2Support({ isWebGPURenderer: true, hasFeature: () => false })).toBe(true)

      const [texA, texB] = await Promise.all([
        ktx2Loader.loadManagedAsync('/material/test/odd_511x512.ktx2'),
        ktx2Loader.loadManagedAsync('/material/test/odd_511x512.ktx2'),
      ])
      disposedTextures.push(texA, texB)
      expect(texA).toBeInstanceOf(DataTexture)
      expect(texB).toBeInstanceOf(DataTexture)
      expect(texA).not.toBeInstanceOf(CompressedTexture)
      expect(texB).not.toBeInstanceOf(CompressedTexture)
      expect(texA).toBe(texB)
      const imgA = texA.image as { width: number; height: number; data: Uint8Array }
      expect(imgA.width).toBe(511)
      expect(imgA.height).toBe(512)
      expect(imgA.data.byteLength).toBe(511 * 512 * 4)
      expect(imgA.width * imgA.height * 4).toBe(imgA.data.byteLength)
      expect(postMessageSpy.mock.calls.length).toBe(1)

      const mat1 = createMaterial(
        {
          preset: 'custom',
          texture: { url: '/material/test/odd_511x512_placement.ktx2', repeat: [2, 2] },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      const mat2 = createMaterial(
        {
          preset: 'custom',
          texture: { url: '/material/test/odd_511x512_placement.ktx2', repeat: [4, 4] },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      disposedMaterials.push(mat1, mat2)

      for (let i = 0; i < 8; i++) {
        await Bun.sleep(0)
        await Promise.resolve()
      }

      expect(mat1.map).toBeInstanceOf(DataTexture)
      expect(mat2.map).toBeInstanceOf(DataTexture)
      expect(mat1.map).not.toBeInstanceOf(CompressedTexture)
      expect(mat2.map).not.toBeInstanceOf(CompressedTexture)
      expect(mat1.map).not.toBe(mat2.map)
      for (const map of [mat1.map, mat2.map]) {
        const img = map!.image as { width: number; height: number; data: Uint8Array }
        expect(img.width).toBe(511)
        expect(img.height).toBe(512)
        expect(img.data.byteLength).toBe(511 * 512 * 4)
        expect(img.width * img.height * 4).toBe(img.data.byteLength)
      }
      expect(mat1.map?.repeat.toArray()).toEqual([2, 2])
      expect(mat2.map?.repeat.toArray()).toEqual([4, 4])
      expect(postMessageSpy.mock.calls.length).toBe(2)
      expect(ktx2TextureLoadState().pending).toBe(0)
    } finally {
      fileLoadSpy.mockRestore()
      initSpy.mockRestore()
      postMessageSpy.mockRestore()
      for (const tex of disposedTextures) tex.dispose()
      for (const mat of disposedMaterials) {
        mat.map?.dispose()
        mat.dispose()
      }
      clearMaterialCache()
      resetKtx2SupportForTests()
    }
  })
})

test.each(['alphaMap', 'displacementMap'])(
  'late %s assignment invalidates settled shadows',
  async (slot) => {
    const { DirectionalLight, Scene } = await import('three')
    const { renderWithSceneMatrices } = await import('./scene-matrices')
    const { opaqueShadowState } = await import('./material-shadow')
    const original = TextureLoader.prototype.loadAsync
    let resolve!: (texture: Texture) => void
    TextureLoader.prototype.loadAsync = () =>
      new Promise((done) => {
        resolve = done
      })
    const scene = new Scene()
    const sun = new DirectionalLight()
    sun.castShadow = true
    sun.shadow.autoUpdate = false
    scene.add(sun, sun.target)
    const frame = () =>
      renderWithSceneMatrices(scene, () => {
        const drew = sun.shadow.needsUpdate
        sun.shadow.needsUpdate = false
        return drew
      })
    try {
      const m = createMaterialFromPreset({
        maps: { [slot]: `/material/test/late-${slot}.png` },
        mapProperties: { color: '#ffffff' },
      } as never) as MeshStandardNodeMaterial
      expect(m.userData.pendingTextures).toBe(1)
      expect(opaqueShadowState(m)).toBeNull()
      frame()
      expect(frame()).toBe(false)
      resolve(new Texture())
      await Bun.sleep(0)
      expect(m.userData.pendingTextures).toBe(0)
      expect((m as unknown as Record<string, unknown>)[slot]).toBeInstanceOf(Texture)
      expect(frame()).toBe(true)
    } finally {
      TextureLoader.prototype.loadAsync = original
    }
  },
)

test.each([
  ['normalMap', 'normalMap'],
  ['roughnessMap', 'roughnessMap'],
  ['metalnessMap', 'metalnessMap'],
  ['aoMap', 'aoMap'],
  ['bumpMap', 'bumpMap'],
  ['lightMap', 'lightMap'],
  ['emissiveMap', 'emissiveMap'],
  ['albedoMap', 'map'],
] as const)(
  'late %s assignment on an opaque material keeps settled shadows',
  async (presetKey, slot) => {
    const { DirectionalLight, Scene } = await import('three')
    const { renderWithSceneMatrices } = await import('./scene-matrices')
    const original = TextureLoader.prototype.loadAsync
    let resolve!: (texture: Texture) => void
    TextureLoader.prototype.loadAsync = () =>
      new Promise((done) => {
        resolve = done
      })
    const scene = new Scene()
    const sun = new DirectionalLight()
    sun.castShadow = true
    sun.shadow.autoUpdate = false
    scene.add(sun, sun.target)
    const frame = () =>
      renderWithSceneMatrices(scene, () => {
        const drew = sun.shadow.needsUpdate
        sun.shadow.needsUpdate = false
        return drew
      })
    try {
      const m = createMaterialFromPreset({
        maps: { [presetKey]: `/material/test/late-opaque-${presetKey}.png` },
        mapProperties: { color: '#ffffff' },
      } as never) as MeshStandardNodeMaterial
      expect(m.userData.pendingTextures).toBe(1)
      frame()
      expect(frame()).toBe(false)
      resolve(new Texture())
      await Bun.sleep(0)
      expect(m.userData.pendingTextures).toBe(0)
      expect((m as unknown as Record<string, unknown>)[slot]).toBeInstanceOf(Texture)
      expect(frame()).toBe(false)
    } finally {
      TextureLoader.prototype.loadAsync = original
    }
  },
)

test('late albedoMap assignment on a transparent material still invalidates settled shadows', async () => {
  const { DirectionalLight, Scene } = await import('three')
  const { renderWithSceneMatrices } = await import('./scene-matrices')
  const original = TextureLoader.prototype.loadAsync
  let resolve!: (texture: Texture) => void
  TextureLoader.prototype.loadAsync = () =>
    new Promise((done) => {
      resolve = done
    })
  const scene = new Scene()
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(sun, sun.target)
  const frame = () =>
    renderWithSceneMatrices(scene, () => {
      const drew = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return drew
    })
  try {
    const m = createMaterialFromPreset({
      maps: { albedoMap: '/material/test/late-transparent-albedo.png' },
      mapProperties: { color: '#ffffff', transparent: true, opacity: 0.7 },
    } as never) as MeshStandardNodeMaterial
    expect(m.userData.pendingTextures).toBe(1)
    frame()
    expect(frame()).toBe(false)
    resolve(new Texture())
    await Bun.sleep(0)
    expect(m.userData.pendingTextures).toBe(0)
    expect(m.map).toBeInstanceOf(Texture)
    expect(frame()).toBe(true)
  } finally {
    TextureLoader.prototype.loadAsync = original
  }
})

test('material preset zeros legacy vertex displacementScale while preserving displacementMap', async () => {
  const original = TextureLoader.prototype.loadAsync
  TextureLoader.prototype.loadAsync = () => Promise.resolve(new Texture())
  try {
    const m = createMaterialFromPreset({
      maps: { displacementMap: '/material/test/legacy-height.png' },
      mapProperties: { color: '#ffffff', displacementScale: 0.02 },
    } as never) as MeshStandardNodeMaterial
    await Bun.sleep(0)
    expect(m.displacementScale).toBe(0)
    expect(m.displacementMap).toBeInstanceOf(Texture)
  } finally {
    TextureLoader.prototype.loadAsync = original
    clearMaterialCache()
  }
})
