// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test'
import {
  DoorNode,
  MaterialPresetPayloadSchema,
  MaterialProperties,
  type MaterialSchema,
  OPTICAL_PBR_PRESET_IDS,
  resolveOpticalMaterialProperties,
  WindowNode,
} from '@pascal-app/core'
import { doorStyleLook } from '@pascal-app/core/building'
import {
  Color,
  DataTexture,
  DirectionalLight,
  FileLoader,
  FrontSide,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  UnsignedByteType,
} from 'three'
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { WorkerPool } from 'three/examples/jsm/utils/WorkerPool.js'
import {
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/webgpu'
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
import { opaqueShadowState } from './material-shadow'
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
import { renderWithSceneMatrices } from './scene-matrices'
import { SHADOW_SETTLE_FRAMES } from './shadow-cache'

/** Lets loads already answered pass through every promise between the loader and the material. */
async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Bun.sleep(0)
    await Promise.resolve()
  }
}

const finish = (texture: MaterialSchema['texture'], color = '#ffffff') =>
  createMaterial(
    { preset: 'custom', texture, properties: MaterialProperties.parse({ color }) },
    'rendered',
  ) as MeshStandardNodeMaterial

const presetMaterial = (maps: Record<string, string>, mapProperties: object = {}) =>
  createMaterialFromPreset(
    MaterialPresetPayloadSchema.parse({
      maps,
      mapProperties: { color: '#ffffff', ...mapProperties },
    }),
  ) as MeshStandardNodeMaterial

async function withImageLoads(answer: (url: string) => Promise<Texture>, run: () => Promise<void>) {
  const load = spyOn(TextureLoader.prototype, 'loadAsync').mockImplementation(answer)
  try {
    await run()
  } finally {
    load.mockRestore()
    clearMaterialCache()
  }
}

/** A sun that draws its shadow on request only; each frame tells whether it was asked to. */
function shadowFrames() {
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
  const rest = () => {
    for (let i = 0; i <= SHADOW_SETTLE_FRAMES; i++) frame()
    expect(frame()).toBe(false)
  }
  return { frame, rest }
}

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
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
    globalThis.document = {
      createElementNS: () => ({ addEventListener() {}, removeEventListener() {} }),
    } as unknown as Document
    try {
      return run()
    } finally {
      // Left behind as `undefined`, it would pass for a document in the files that run after this.
      if (previous) Object.defineProperty(globalThis, 'document', previous)
      else Reflect.deleteProperty(globalThis, 'document')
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
    expect(resolveSlotDefaultMaterial('scene:mat_authored', 'rendered', 0.9, materials)).toBe(
      authored,
    )
    expect(resolveSlotDefaultMaterial('scene:mat_authored')).toBe(
      resolveSlotDefaultMaterial('#ffffff'),
    )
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
    await withImageLoads(
      async (url) => {
        requested.push(url)
        if (!url.startsWith('/')) throw new Error('404 on the CDN')
        return new Texture()
      },
      async () => {
        const material = presetMaterial({ albedoMap: '/material/test/cdn-miss_basecolor.webp' })
        await settle()
        expect(requested).toEqual([
          expect.stringMatching(/^https?:\/\/.+\/material\/test\/cdn-miss_basecolor\.webp$/),
          '/material/test/cdn-miss_basecolor.webp',
        ])
        expect(material.map).toBeInstanceOf(Texture)
      },
    )
  })
})

describe('a material settles on its own maps', () => {
  test('in flight until its map lands; another material loading does not hold it', async () => {
    const slowMap = Promise.withResolvers<Texture>()
    await withImageLoads(
      async (url) => (url.includes('settle-slow') ? slowMap.promise : new Texture()),
      async () => {
        const slow = presetMaterial({ albedoMap: 'https://cdn.test/settle-slow_basecolor.webp' })
        const fast = presetMaterial({ albedoMap: 'https://cdn.test/settle-fast_basecolor.webp' })
        expect(materialMapsSettled(slow)).toBe(false)
        await settle()
        expect(materialMapsSettled(fast)).toBe(true)
        expect(fast.map).toBeInstanceOf(Texture)
        expect(materialMapsSettled(slow)).toBe(false)

        slowMap.resolve(new Texture())
        await settle()
        expect(materialMapsSettled(slow)).toBe(true)
        expect(slow.map).toBeInstanceOf(Texture)
      },
    )
  })

  test('a map that fails settles the material without it', async () => {
    await withImageLoads(
      () => Promise.reject(new Error('404')),
      async () => {
        const material = presetMaterial({ albedoMap: 'https://cdn.test/settle-missing.webp' })
        await settle()
        expect(materialMapsSettled(material)).toBe(true)
        expect(material.map).toBeFalsy()
      },
    )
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
  let detectSupport: Mock<(renderer: unknown) => void>
  let load: Mock<KTX2Loader['load']>

  beforeEach(() => {
    detectSupport = spyOn(
      ktx2Loader as unknown as { detectSupport: (renderer: unknown) => void },
      'detectSupport',
    ).mockImplementation(() => {})
    load = spyOn(KTX2Loader.prototype, 'load')
    clearMaterialCache()
    resetKtx2SupportForTests()
  })

  afterEach(() => {
    detectSupport.mockRestore()
    load.mockRestore()
    clearMaterialCache()
    resetKtx2SupportForTests()
  })

  test('isKtx2Url matches .ktx2 extensions with optional queries or fragments', () => {
    expect(isKtx2Url('/material/fabric/linen/albedo.ktx2')).toBe(true)
    expect(isKtx2Url('https://cdn.example.com/MAP.KTX2?v=2#frag')).toBe(true)
    expect(isKtx2Url('/material/tile/albedo.png')).toBe(false)
    expect(isKtx2Url('/material/ktx2-folder/albedo.webp')).toBe(false)
    expect(isKtx2Url('/image.webp?source=panel.ktx2#preview')).toBe(false)
    expect(isKtx2Url('/image.webp#panel.ktx2')).toBe(false)
    expect(isKtx2Url('https://cdn.example.com/a.ktx2.webp?v=1')).toBe(false)
  })

  test('a KTX2 finish can be made before support is known, shares its maps and survives a miss', async () => {
    let failNextLoad = false
    load.mockImplementation((_url, onLoad, _onProgress, onError) => {
      queueMicrotask(() => {
        if (failNextLoad) onError?.(new Error('simulated 404 ktx2 error'))
        else onLoad(new Texture() as never)
      })
    })
    const linen = {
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
    }
    const startMaterialTexVer = getMaterialTextureVersion()
    // Create BEFORE ensureKtx2Support fires — must not throw synchronously!
    const mat = resolveMaterialRef(
      'scene:mat_ktx2_linen',
      { mat_ktx2_linen: { id: 'mat_ktx2_linen', name: 'Warm Linen KTX2', material: linen } },
      'rendered',
    ) as MeshStandardNodeMaterial
    expect(mat).toBeInstanceOf(MeshStandardNodeMaterial)
    const initialVersion = mat.version

    expect(ensureKtx2Support({})).toBe(true)
    await settle()

    for (const map of [mat.map, mat.normalMap, mat.bumpMap]) {
      expect(map).toBeInstanceOf(Texture)
      expect(map?.wrapS).toBe(RepeatWrapping)
      expect(map?.wrapT).toBe(RepeatWrapping)
      expect(map?.repeat.toArray()).toEqual([3, 2])
      expect(map?.offset.toArray()).toEqual([0.25, 0.5])
    }
    expect(mat.map?.colorSpace).toBe(SRGBColorSpace)
    expect(mat.normalMap?.colorSpace).toBe(NoColorSpace)
    expect(mat.bumpMap?.colorSpace).toBe(NoColorSpace)
    expect(mat.normalScale.toArray()).toEqual([0.75, 0.75])
    expect(mat.bumpScale).toBe(0.4)
    expect(mat.version).toBeGreaterThan(initialVersion)
    expect(getMaterialTextureVersion()).toBeGreaterThan(startMaterialTexVer)

    // Subsequent material with different base tint shares the cached KTX2 texture synchronously.
    const callsBeforeReuse = load.mock.calls.length
    const tinted = finish(linen.texture, '#e8dcc0')
    expect(tinted.map).toBe(mat.map)
    expect(tinted.normalMap).toBe(mat.normalMap)
    expect(tinted.bumpMap).toBe(mat.bumpMap)
    expect(load.mock.calls.length).toBe(callsBeforeReuse)

    // Failed .ktx2 fetch leaves slot null without crashing.
    failNextLoad = true
    const failedMat = finish({ url: '/material/test/missing_512.ktx2', repeat: [1, 1] })
    await settle()
    expect(failedMat.map).toBeNull()
    expect(materialTextureLoadState().failed).toBeGreaterThan(0)
  })

  test('clones coalesced KTX2 textures across concurrent placements and presets', async () => {
    const url = '/material/test/shared_stone_512.ktx2'
    const sharedDecoded = new Texture()
    load.mockImplementation((requested, onLoad) => {
      const decoded = requested.includes('shared_stone') ? sharedDecoded : new Texture()
      queueMicrotask(() => onLoad(decoded as never))
    })
    expect(ensureKtx2Support({})).toBe(true)
    const presetMat = (repeatX: number, repeatY: number) => {
      const material = new MeshStandardNodeMaterial()
      applyMaterialPresetToMaterials(
        material,
        MaterialPresetPayloadSchema.parse({
          maps: { albedoMap: url },
          mapProperties: { repeatX, repeatY },
        }),
      )
      return material
    }
    const matA = finish({ url, repeat: [2, 3], offset: [0.1, 0.2] })
    const matB = finish({ url, repeat: [5, 7], offset: [0.4, 0.6] }, '#eeeeee')
    const matC = finish(
      { url: '/material/test/other_base_512.ktx2', normalMap: url, repeat: [1, 1] },
      '#dddddd',
    )
    const presetA = presetMat(2, 2)
    const presetB = presetMat(6, 4)
    await settle()

    for (const material of [matA, matB, presetA, presetB]) {
      expect(material.map?.source).toBe(sharedDecoded.source)
      expect(material.map).not.toBe(sharedDecoded)
    }
    expect(matA.map?.repeat.toArray()).toEqual([2, 3])
    expect(matA.map?.offset.toArray()).toEqual([0.1, 0.2])
    expect(matB.map?.repeat.toArray()).toEqual([5, 7])
    expect(matB.map?.offset.toArray()).toEqual([0.4, 0.6])
    expect(presetA.map?.repeat.toArray()).toEqual([2, 2])
    expect(presetB.map?.repeat.toArray()).toEqual([6, 4])
    // One decoded image serves a colour slot and a data slot.
    expect(matA.map?.colorSpace).toBe(SRGBColorSpace)
    expect(matC.normalMap).toBeInstanceOf(Texture)
    expect(matC.normalMap?.colorSpace).toBe(NoColorSpace)
  })

  test('ignores stale KTX2 completions and failures that settle after clearMaterialCache', async () => {
    const oldOk = Promise.withResolvers<Texture>()
    const newOk = Promise.withResolvers<Texture>()
    const oldErr = Promise.withResolvers<Texture>()
    const oldPreset = Promise.withResolvers<Texture>()
    let raceOkCalls = 0
    load.mockImplementation((url, onLoad, _onProgress, onError) => {
      const held = url.includes('race_ok')
        ? ++raceOkCalls === 1
          ? oldOk
          : newOk
        : url.includes('race_err')
          ? oldErr
          : oldPreset
      held.promise.then((tex) => onLoad(tex as never), onError)
    })
    expect(ensureKtx2Support({})).toBe(true)

    const raceOk = { url: '/material/test/race_ok_512.ktx2', repeat: [2, 2] as [number, number] }
    const oldMat = finish(raceOk)
    const oldErrMat = finish({ url: '/material/test/race_err_512.ktx2', repeat: [1, 1] })
    const oldPresetMat = new MeshStandardNodeMaterial()
    applyMaterialPresetToMaterials(
      oldPresetMat,
      MaterialPresetPayloadSchema.parse({
        maps: { albedoMap: '/material/test/race_preset_512.ktx2' },
        mapProperties: {},
      }),
    )
    await settle(2)
    expect(load).toHaveBeenCalledTimes(3)

    clearMaterialCache()

    const newMat = finish(raceOk)
    await settle(2)
    expect(raceOkCalls).toBe(2)

    oldErr.reject(new Error('pre-clear failure'))
    oldOk.resolve(new Texture())
    oldPreset.resolve(new Texture())
    await settle()

    expect(oldMat.map).toBeNull()
    expect(oldErrMat.map).toBeNull()
    expect(oldPresetMat.map).toBeNull()
    expect(materialTextureLoadState().failed).toBe(0)
    expect(ktx2TextureLoadState().failed).toBe(0)
    expect(newMat.map).toBeNull()

    // Stale settlement must neither populate textureCache nor evict the active pending promise.
    const siblingNewMat = finish(raceOk, '#f5f5f5')
    await settle(2)
    expect(siblingNewMat.map).toBeNull()
    expect(raceOkCalls).toBe(2)

    const newTex = new Texture()
    newOk.resolve(newTex)
    await settle()

    expect(oldMat.map).toBeNull()
    expect(oldPresetMat.map).toBeNull()
    expect(newMat.map?.source).toBe(newTex.source)
    expect(siblingNewMat.map?.source).toBe(newTex.source)
  })

  test('successful KTX2 origin fallback clears material pending without leaving a shared failure', async () => {
    const fallbackTex = new Texture()
    load.mockImplementation((url, onLoad, _onProgress, onError) => {
      queueMicrotask(() => {
        if (url.startsWith('/')) onLoad(fallbackTex as never)
        else onError?.(new Error('CDN miss'))
      })
    })
    expect(ensureKtx2Support({})).toBe(true)

    const mat = finish({ url: '/material/test/origin_fallback_512.ktx2', repeat: [2, 2] })
    await settle()

    expect(load.mock.calls.map(([url]) => url)).toEqual([
      expect.stringMatching(/^https?:\/\/.+\/material\/test\/origin_fallback_512\.ktx2$/),
      '/material/test/origin_fallback_512.ktx2',
    ])
    expect(mat.map?.source).toBe(fallbackTex.source)
    expect(materialTextureLoadState()).toEqual({ pending: 0, failed: 0 })
    expect(ktx2TextureLoadState()).toEqual({ pending: 0, failed: 0 })
  })

  test('preserves GLTF KTX2 failures across clearMaterialCache and late completions', () => {
    const failures: Array<() => void> = []
    load.mockImplementation((_url, _onLoad, _onProgress, onError) => {
      failures.push(() => onError?.(new Error('404 gltf')))
    })
    const ignore = () => {}
    expect(ensureKtx2Support({})).toBe(true)

    ktx2Loader.load('/gltf/hero_immediate_fail.ktx2', ignore, undefined, ignore)
    ktx2Loader.load('/gltf/hero_late_fail.ktx2', ignore, undefined, ignore)
    expect(ktx2TextureLoadState().pending).toBe(2)

    failures[0]!()
    expect(ktx2TextureLoadState()).toEqual({ pending: 1, failed: 1 })

    clearMaterialCache()
    expect(ktx2TextureLoadState()).toEqual({ pending: 1, failed: 1 })

    failures[1]!()
    expect(materialTextureLoadState().failed).toBe(0)
    expect(ktx2TextureLoadState()).toEqual({ pending: 0, failed: 2 })
  })

  test('native KTX2 cache keys distinguish omitted flipY from explicit flipY: true', async () => {
    load.mockImplementation((_url, onLoad) => {
      queueMicrotask(() => onLoad(new Texture() as never))
    })
    expect(ensureKtx2Support({})).toBe(true)
    // With an explicit wrapS the outer material key does not alias an omitted flipY either.
    for (const texture of [
      { url: '/material/test/flipy_check_512.ktx2' },
      { url: '/material/test/flipy_repeat_512.ktx2', wrapS: 'Repeat' as const },
    ]) {
      load.mockClear()
      const plain = finish({ ...texture, repeat: [1, 1] })
      const flipped = finish({ ...texture, repeat: [1, 1], flipY: true })
      await settle()
      expect(load).toHaveBeenCalledTimes(2)
      expect(flipped).not.toBe(plain)
      expect(flipped.map).not.toBe(plain.map)
      expect(flipped.map?.flipY).toBe(true)
    }
  })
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

  const expectUnpaddedPixels = (map: Texture | null) => {
    expect(map).toBeInstanceOf(DataTexture)
    const image = map!.image as { width: number; height: number; data: Uint8Array }
    expect([image.width, image.height]).toEqual([511, 512])
    expect(image.data.byteLength).toBe(511 * 512 * 4)
  }
  try {
    clearMaterialCache()
    expect(ensureKtx2Support({ isWebGPURenderer: true, hasFeature: () => false })).toBe(true)

    const [texA, texB] = await Promise.all([
      ktx2Loader.loadManagedAsync('/material/test/odd_511x512.ktx2'),
      ktx2Loader.loadManagedAsync('/material/test/odd_511x512.ktx2'),
    ])
    expectUnpaddedPixels(texA)
    expect(texB).toBe(texA)
    expect(postMessageSpy).toHaveBeenCalledTimes(1)

    const url = '/material/test/odd_511x512_placement.ktx2'
    const mat1 = finish({ url, repeat: [2, 2] })
    const mat2 = finish({ url, repeat: [4, 4] })
    await settle()

    expectUnpaddedPixels(mat1.map)
    expectUnpaddedPixels(mat2.map)
    expect(mat1.map?.repeat.toArray()).toEqual([2, 2])
    expect(mat2.map?.repeat.toArray()).toEqual([4, 4])
    expect(postMessageSpy).toHaveBeenCalledTimes(2)
    expect(ktx2TextureLoadState().pending).toBe(0)
  } finally {
    fileLoadSpy.mockRestore()
    initSpy.mockRestore()
    postMessageSpy.mockRestore()
    clearMaterialCache()
    resetKtx2SupportForTests()
  }
})

test('a preset cuts its surface out at its alpha test, and one without it cuts nothing', () => {
  const material = createMaterialFromPreset({
    maps: {},
    mapProperties: { color: '#ffffff', alphaTest: 0.5, side: 2 },
  } as never)
  expect(material.alphaTest).toBe(0.5)
  // The scene pass takes no two-sided material.
  expect(material.side).toBe(FrontSide)
  applyMaterialPresetToMaterials(material, {
    maps: {},
    mapProperties: { color: '#ffffff' },
  } as never)
  expect(material.alphaTest).toBe(0)
})

test.each([
  ['alphaMap', 'alphaMap', {}, true],
  ['displacementMap', 'displacementMap', {}, true],
  ['albedoMap', 'map', { transparent: true, opacity: 0.7 }, true],
  ['albedoMap', 'map', {}, false],
  ['normalMap', 'normalMap', {}, false],
  ['roughnessMap', 'roughnessMap', {}, false],
  ['metalnessMap', 'metalnessMap', {}, false],
  ['aoMap', 'aoMap', {}, false],
  ['bumpMap', 'bumpMap', {}, false],
  ['lightMap', 'lightMap', {}, false],
  ['emissiveMap', 'emissiveMap', {}, false],
] as const)(
  'a late %s in slot %s of a finish with %o redraws settled shadows: %p',
  async (presetKey, slot, properties, redraws) => {
    const map = Promise.withResolvers<Texture>()
    await withImageLoads(
      () => map.promise,
      async () => {
        const { frame, rest } = shadowFrames()
        const m = presetMaterial(
          { [presetKey]: `/material/test/late-${presetKey}-${redraws}.png` },
          properties,
        )
        expect(m.userData.pendingTextures).toBe(1)
        expect(opaqueShadowState(m) === null).toBe(redraws)
        rest()
        map.resolve(new Texture())
        await settle()
        expect(m.userData.pendingTextures).toBe(0)
        expect(m[slot]).toBeInstanceOf(Texture)
        expect(frame()).toBe(redraws)
      },
    )
  },
)

test('fitted roof finish stays outside the room map without darkening or relighting shared indoor paint', async () => {
  const { materialForGeometrySlot } = await import('./plain-geometry')
  const { roofMaterialSlots } = await import('../systems/roof/roof-slot-descriptors')
  const { RoofSegmentNode } = await import('@pascal-app/core')
  const materials = {
    mat_finish: {
      id: 'mat_finish' as const,
      name: 'Finish',
      material: {
        preset: 'custom' as const,
        properties: MaterialProperties.parse({ color: '#756756' }),
      },
    },
  }
  const node = RoofSegmentNode.parse({ topMaterialPreset: 'scene:mat_finish' })
  const slot = roofMaterialSlots({
    ...node,
    fittedSurface: {
      width: 1,
      depth: 1,
      positions: [0, 0, 0, 1, 0, 0, 0, 0, 1],
      indices: [0, 2, 1],
    },
  })[3]!
  const paint = () => materialForGeometrySlot(slot, 'front', { materials })
  const indoor = resolveMaterialRef('scene:mat_finish', materials)!
  expect(paint().userData.noRooms).toBe(true)
  expect(paint()).not.toBe(indoor)
  expect(paint()).toBe(paint())
  expect(indoor.userData.noRooms).toBeUndefined()
  expect(materialForGeometrySlot(roofMaterialSlots(node)[3]!, 'front', { materials })).toBe(indoor)
})

test('opaque native image map load does not invalidate settled shadows while displacementMap and transparent map do', () => {
  const pending: Array<() => void> = []
  const load = spyOn(TextureLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
    const texture = new Texture<HTMLImageElement>()
    pending.push(() => onLoad?.(texture))
    return texture
  })
  const { frame, rest } = shadowFrames()
  const landNext = () => {
    pending.shift()!()
    return frame()
  }
  try {
    clearMaterialCache()
    finish({ url: '/material/test/opaque-native-albedo.png' })
    rest()
    expect(landNext()).toBe(false)

    finish({
      url: '/material/test/disp-native-albedo.png',
      displacementMap: '/material/test/disp-native-height.png',
    })
    rest()
    // The opaque albedo lands first, then the displacement map.
    expect(landNext()).toBe(false)
    expect(landNext()).toBe(true)
  } finally {
    load.mockRestore()
    clearMaterialCache()
  }
})

test('Tier-4 scalar gloss uses shared distance filtering and releases it on repaint', () => {
  const preset = MaterialPresetPayloadSchema.parse({
    maps: {},
    mapProperties: {
      roughness: 0.07,
      clearcoat: 1,
      clearcoatRoughness: 0.04,
      anisotropy: 0.8,
      iridescence: 1,
    },
  })
  const a = new MeshPhysicalNodeMaterial()
  const b = new MeshPhysicalNodeMaterial()
  applyMaterialPresetToMaterials([a, b], preset)
  expect(a.roughness).toBe(0.07)
  expect(a.clearcoatRoughness).toBe(0.04)
  expect(a.roughnessNode).not.toBeNull()
  expect(a.clearcoatRoughnessNode).not.toBeNull()
  expect(a.roughnessNode).toBe(b.roughnessNode)
  expect(a.clearcoatRoughnessNode).toBe(b.clearcoatRoughnessNode)
  applyMaterialPresetToMaterials(a, preset)
  expect(a.roughnessNode).toBe(b.roughnessNode)
  applyMaterialPresetToMaterials(
    a,
    MaterialPresetPayloadSchema.parse({ maps: {}, mapProperties: { roughness: 0.5 } }),
  )
  expect(a.roughnessNode).toBeNull()
  expect(a).not.toBeInstanceOf(MeshPhysicalNodeMaterial)
})

describe('Tier-4 physical materials', () => {
  test('constructs MeshPhysicalNodeMaterial for all Tier-4 optical presets with forwarded physical properties and separated cache entries', () => {
    const plain = createSceneMaterial(
      { properties: MaterialProperties.parse({ color: '#5b2c36', roughness: 0.9, metalness: 0 }) },
      'rendered',
    )
    expect(plain).toBeInstanceOf(MeshStandardNodeMaterial)
    expect(plain).not.toBeInstanceOf(MeshPhysicalNodeMaterial)

    for (const id of OPTICAL_PBR_PRESET_IDS) {
      const properties = resolveOpticalMaterialProperties(id)
      const mat = createSceneMaterial({ properties }, 'rendered')
      expect(mat).toBeInstanceOf(MeshPhysicalNodeMaterial)
      const physical = mat as MeshPhysicalNodeMaterial
      expect(mat).not.toBe(plain)
      if (id === 'velvet') {
        expect(physical.sheen).toBeCloseTo(properties.sheen ?? 0, 5)
        expect(physical.sheenColor).toBeInstanceOf(Color)
        expect(`#${physical.sheenColor.getHexString()}`).toBe(properties.sheenColor)
      }
      if (id === 'brushed_metal') {
        expect(physical.anisotropy).toBeCloseTo(properties.anisotropy ?? 0, 5)
      }
      if (id === 'polished_marble') {
        expect(physical.clearcoat).toBeCloseTo(properties.clearcoat ?? 0, 5)
      }
      if (id === 'nacre') {
        expect(physical.iridescence).toBeCloseTo(properties.iridescence ?? 0, 5)
        expect(physical.iridescenceThicknessMinimum).toBe(properties.iridescenceThicknessMinimum)
        expect(physical.iridescenceThicknessMaximum).toBe(properties.iridescenceThicknessMaximum)
      }
    }
  })

  test('library presets with physical mapProperties construct MeshPhysicalNodeMaterial and forward them', () => {
    const mat = createMaterialFromPreset(
      {
        maps: {},
        mapProperties: {
          color: '#224466',
          clearcoat: 0.8,
          clearcoatRoughness: 0.12,
          sheen: 0.5,
          sheenColor: '#aabbcc',
          iridescence: 0.6,
          iridescenceIOR: 1.4,
          iridescenceThicknessMinimum: 120,
          iridescenceThicknessMaximum: 480,
          specularColor: '#ffeedd',
          attenuationColor: '#112233',
          dispersion: 0.4,
        },
      } as never,
      'rendered',
    )
    expect(mat).toBeInstanceOf(MeshPhysicalNodeMaterial)
    const physical = mat as MeshPhysicalNodeMaterial
    expect(physical.clearcoat).toBeCloseTo(0.8, 5)
    expect(physical.clearcoatRoughness).toBeCloseTo(0.12, 5)
    expect(physical.sheen).toBeCloseTo(0.5, 5)
    expect(`#${physical.sheenColor.getHexString()}`).toBe('#aabbcc')
    expect(physical.iridescence).toBeCloseTo(0.6, 5)
    expect(physical.iridescenceIOR).toBeCloseTo(1.4, 5)
    expect(physical.iridescenceThicknessMinimum).toBe(120)
    expect(physical.iridescenceThicknessMaximum).toBe(480)
    expect(`#${physical.specularColor.getHexString()}`).toBe('#ffeedd')
    expect(`#${physical.attenuationColor.getHexString()}`).toBe('#112233')
    expect(physical.dispersion).toBeCloseTo(0.4, 5)
  })
})

test('material preset zeros legacy vertex displacementScale while preserving displacementMap', async () => {
  await withImageLoads(
    async () => new Texture(),
    async () => {
      const m = presetMaterial(
        { displacementMap: '/material/test/legacy-height.png' },
        { displacementScale: 0.02 },
      )
      await settle()
      expect(m.displacementScale).toBe(0)
      expect(m.displacementMap).toBeInstanceOf(Texture)
    },
  )
})
