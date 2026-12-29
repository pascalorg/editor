// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { MaterialPresetPayloadSchema, MaterialProperties } from '@pascal-app/core'
import {
  BackSide,
  BoxGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  DirectionalLight,
  EquirectangularReflectionMapping,
  FrontSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  type Material,
  Mesh,
  NearestFilter,
  PerspectiveCamera,
  RepeatWrapping,
  Scene,
  Texture,
  TextureLoader,
} from 'three'
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { LightsNode, MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { ensureKtx2Support, ktx2Loader, resetKtx2SupportForTests } from './ktx2-loader'
import {
  applyMaterialPresetToMaterials,
  areMaterialTexturesResident,
  clearMaterialCache,
  createMaterial,
  createMaterialFromPreset,
  drainTexturePrewarmQueue,
  enqueueMaterialPrewarm,
  getMaterialTextureVersion,
  MAP_BATCH_FLUSH_MS,
  materialMapsSettled,
  setMapBatchFlushMsForTests,
} from './materials'
import { configureViewer } from './viewer-config'

const TEXTURE_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'displacementMap',
  'aoMap',
  'bumpMap',
  'alphaMap',
  'lightMap',
  'emissiveMap',
] as const

// The installed renderer's own key function, run on a stand-in render object: the tests below
// hold against three's real rules and fail if a three upgrade changes them.
const renderObjectModule = 'three/src/renderers/common/RenderObject.js'
const { default: RenderObject } = await import(renderObjectModule)
function pipelineKey(material: Material, backend: 'webgpu' | 'webgl' = 'webgpu'): number {
  return RenderObject.prototype.getMaterialCacheKey.call({
    object: { receiveShadow: false },
    material,
    renderer: { backend: { isWebGPUBackend: backend === 'webgpu' } },
    scene: {},
    _nodes: { getCustomProgramCacheKey: () => '' },
    clippingContextCacheKey: '',
    context: { stateKey: '' },
  })
}

const settle = async (turns = 8) => {
  for (let i = 0; i < turns; i++) {
    await Bun.sleep(0)
    await Promise.resolve()
  }
}

afterEach(() => {
  clearMaterialCache()
  setMapBatchFlushMsForTests()
})

/**
 * What three 0.187 hands a loader's `onError` when the server answers with a status: its
 * `FileLoader` throws `new HttpError(message, response)` for anything but 200 or 0
 * (three/src/loaders/FileLoader.js:222), a plain `Error` carrying the fetch response.
 */
function httpError(url: string, status: number): Error {
  return Object.assign(new Error(`fetch for "${url}" responded with ${status}: `), {
    response: { status },
  })
}

/**
 * A KTX2 loader that answers per address. `answer` gives each request's outcome: `true` for the
 * map, `false` for a 404, another status for that status, or an error to reject with as it is
 * (a failed fetch rejects with a `TypeError`).
 */
function ktx2Server(answer: (url: string) => boolean | number | Error) {
  const requested: string[] = []
  const detect = spyOn(
    ktx2Loader as unknown as { detectSupport: (renderer: unknown) => void },
    'detectSupport',
  ).mockImplementation(() => {})
  const load = spyOn(KTX2Loader.prototype, 'load').mockImplementation(
    (url, onLoad, _onProgress, onError) => {
      requested.push(url)
      const outcome = answer(url)
      queueMicrotask(() => {
        if (outcome === true || outcome === 200) onLoad(new Texture() as never)
        else if (outcome instanceof Error) onError?.(outcome)
        else onError?.(httpError(url, outcome === false ? 404 : outcome))
      })
    },
  )
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  resetKtx2SupportForTests()
  ensureKtx2Support({})
  return {
    requested,
    restore: () => {
      detect.mockRestore()
      load.mockRestore()
      warn.mockRestore()
      resetKtx2SupportForTests()
    },
  }
}

describe('pipeline key of a material (three 0.187 RenderObject.getMaterialCacheKey)', () => {
  const sampled = (edit: (texture: Texture) => void = () => {}) => {
    const texture = new Texture()
    texture.wrapS = texture.wrapT = RepeatWrapping
    texture.minFilter = LinearMipmapLinearFilter
    texture.magFilter = LinearFilter
    edit(texture)
    return texture
  }
  const keyWith = (map: Texture | null) => {
    const material = new MeshStandardNodeMaterial()
    material.map = map
    return pipelineKey(material)
  }

  test('a slot going from null to a texture changes the key', () => {
    expect(keyWith(sampled())).not.toBe(keyWith(null))
  })

  test('two textures with the same mapping, channel, filters and wraps share a key', () => {
    const other = sampled((texture) => {
      texture.repeat.set(4, 2)
      texture.offset.set(0.5, 0.25)
      texture.anisotropy = 16
      texture.colorSpace = 'srgb'
      texture.flipY = false
    })
    expect(keyWith(other)).toBe(keyWith(sampled()))
    // A 1×1 data texture given the same sampler state is no different to the key.
    const data = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
    data.wrapS = data.wrapT = RepeatWrapping
    data.minFilter = LinearMipmapLinearFilter
    data.magFilter = LinearFilter
    expect(keyWith(data)).toBe(keyWith(sampled()))
    // Left at its defaults (nearest filters, clamped) it is another pipeline.
    expect(keyWith(new DataTexture(new Uint8Array(4), 1, 1))).not.toBe(keyWith(sampled()))
  })

  test.each([
    ['mapping', (texture: Texture) => (texture.mapping = EquirectangularReflectionMapping)],
    ['channel', (texture: Texture) => (texture.channel = 2)],
    ['magFilter', (texture: Texture) => (texture.magFilter = NearestFilter)],
    ['minFilter', (texture: Texture) => (texture.minFilter = LinearFilter)],
    ['wrapS', (texture: Texture) => (texture.wrapS = ClampToEdgeWrapping)],
    ['wrapT', (texture: Texture) => (texture.wrapT = ClampToEdgeWrapping)],
    ['wrapR', (texture: Texture) => (texture.wrapR = RepeatWrapping)],
  ] as const)('a different %s is a different key', (_field, edit) => {
    expect(keyWith(sampled(edit))).not.toBe(keyWith(sampled()))
  })

  test('sampler state counts on WebGPU only; mapping and channel count on both backends', () => {
    const key = (edit: (texture: Texture) => void) => {
      const material = new MeshStandardNodeMaterial()
      material.map = sampled(edit)
      return pipelineKey(material, 'webgl')
    }
    const base = key(() => {})
    expect(key((texture) => (texture.wrapS = ClampToEdgeWrapping))).toBe(base)
    expect(key((texture) => (texture.minFilter = LinearFilter))).toBe(base)
    expect(key((texture) => (texture.channel = 2))).not.toBe(base)
  })

  test('plain numbers count as zero or non-zero; enums keep their value', () => {
    const key = (edit: (material: MeshStandardNodeMaterial) => void) => {
      const material = new MeshStandardNodeMaterial()
      edit(material)
      return pipelineKey(material)
    }
    const base = key((material) => (material.roughness = 0.5))
    expect(key((material) => (material.roughness = 0.9))).toBe(base)
    expect(key((material) => (material.roughness = 0))).not.toBe(base)
    expect(key((material) => (material.side = BackSide))).not.toBe(
      key((material) => (material.side = FrontSide)),
    )
  })
})

describe('maps that land after a material exists', () => {
  /** Holds every image load until released, in request order. */
  function holdImageLoads() {
    const held: Array<{ url: string; land: () => void; fail: () => void }> = []
    const original = TextureLoader.prototype.loadAsync
    TextureLoader.prototype.loadAsync = ((url: string) =>
      new Promise<Texture>((resolve, reject) => {
        held.push({
          url,
          land: () => resolve(new Texture()),
          fail: () => reject(new Error('404')),
        })
      })) as typeof original
    return {
      held,
      restore: () => {
        TextureLoader.prototype.loadAsync = original
      },
    }
  }

  const fiveMaps = (name: string) =>
    MaterialPresetPayloadSchema.parse({
      maps: {
        albedoMap: `https://cdn.test/material/test/${name}_basecolor.webp`,
        normalMap: `https://cdn.test/material/test/${name}_normal.webp`,
        roughnessMap: `https://cdn.test/material/test/${name}_roughness.webp`,
        metalnessMap: `https://cdn.test/material/test/${name}_metalness.webp`,
        aoMap: `https://cdn.test/material/test/${name}_ao.webp`,
      },
      mapProperties: { repeatX: 2, repeatY: 2 },
    })

  test('five PBR maps landing one by one change the pipeline key once', async () => {
    const loads = holdImageLoads()
    try {
      const material = createMaterialFromPreset(fiveMaps('batch')) as MeshStandardNodeMaterial
      await settle(1)
      expect(loads.held).toHaveLength(5)
      const keys = [pipelineKey(material)]
      const versions = [material.version]
      for (const load of loads.held) {
        load.land()
        await settle(2)
        keys.push(pipelineKey(material))
        versions.push(material.version)
      }
      const transitions = keys.filter((key, index) => index > 0 && key !== keys[index - 1])
      expect(transitions).toHaveLength(1)
      // The one change is the last map: nothing rebuilds while the others wait.
      expect(keys.slice(0, 5).every((key) => key === keys[0])).toBe(true)
      expect(versions.slice(0, 5).every((version) => version === versions[0])).toBe(true)
      expect(versions[5]).toBe(versions[0]! + 1)
      for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap'] as const) {
        expect(material[slot]).toBeInstanceOf(Texture)
      }
      expect(materialMapsSettled(material)).toBe(true)
    } finally {
      loads.restore()
    }
  })

  test('a map that fails does not hold the others, and still costs one change', async () => {
    const loads = holdImageLoads()
    try {
      const material = createMaterialFromPreset(fiveMaps('partial')) as MeshStandardNodeMaterial
      await settle(1)
      const before = material.version
      const [albedo, normal, ...rest] = loads.held
      albedo!.land()
      normal!.fail()
      await settle(2)
      expect(material.map).toBeNull()
      expect(material.version).toBe(before)
      for (const load of rest) load.land()
      await settle(2)
      expect(material.version).toBe(before + 1)
      expect(material.map).toBeInstanceOf(Texture)
      expect(material.normalMap).toBeNull()
      expect(material.roughnessMap).toBeInstanceOf(Texture)
      expect(materialMapsSettled(material)).toBe(true)
    } finally {
      loads.restore()
    }
  })

  test('every map failing leaves the material unchanged', async () => {
    const loads = holdImageLoads()
    try {
      const material = createMaterialFromPreset(fiveMaps('none')) as MeshStandardNodeMaterial
      await settle(1)
      const before = { version: material.version, key: pipelineKey(material) }
      for (const load of loads.held) load.fail()
      await settle(2)
      expect({ version: material.version, key: pipelineKey(material) }).toEqual(before)
      expect(materialMapsSettled(material)).toBe(true)
    } finally {
      loads.restore()
    }
  })

  test('a material read mid-load, as an export reads it, holds no stand-in texture', async () => {
    const loads = holdImageLoads()
    try {
      const material = createMaterialFromPreset(fiveMaps('export')) as MeshStandardNodeMaterial
      const textures = () =>
        TEXTURE_SLOTS.map((slot) => material[slot]).filter((value) => value != null)
      await settle(1)
      // In flight: the exporter finds no texture to serialise, in any slot.
      expect(textures()).toEqual([])
      for (const load of loads.held.slice(0, 4)) {
        load.land()
        await settle(2)
        expect(textures()).toEqual([])
      }
      loads.held[4]!.land()
      await settle(2)
      // Landed: every texture is a loaded map carrying the address it came from.
      expect(textures()).toHaveLength(5)
      for (const texture of textures()) {
        expect(texture).not.toBeInstanceOf(DataTexture)
        expect(texture!.userData.pascalTextureCacheKey).toEqual(
          expect.stringContaining('https://cdn.test/material/test/export_'),
        )
      }
      // A clone, which is what the GLB and USDZ exports serialise, sees the same slots.
      const clone = material.clone()
      expect(TEXTURE_SLOTS.filter((slot) => clone[slot] != null)).toEqual([
        'map',
        'normalMap',
        'roughnessMap',
        'metalnessMap',
        'aoMap',
      ])
    } finally {
      loads.restore()
    }
  })

  test('a map that never answers does not withhold the maps that landed beside it', async () => {
    const loads = holdImageLoads()
    setMapBatchFlushMsForTests(20)
    try {
      const material = createMaterialFromPreset(fiveMaps('hung')) as MeshStandardNodeMaterial
      await settle(1)
      const before = { version: material.version, textures: getMaterialTextureVersion() }
      const roughness = loads.held.find((load) => load.url.includes('roughness'))!
      for (const load of loads.held) if (load !== roughness) load.land()
      await settle(2)
      // Inside the window the four wait, as five landing together do.
      expect(material.map).toBeNull()
      expect(material.version).toBe(before.version)
      await Bun.sleep(60)
      // Past it they are attached, in one change, while the roughness map is still in flight.
      expect(material.version).toBe(before.version + 1)
      expect(getMaterialTextureVersion()).toBe(before.textures + 1)
      for (const slot of ['map', 'normalMap', 'metalnessMap', 'aoMap'] as const) {
        expect(material[slot]).toBeInstanceOf(Texture)
      }
      expect(material.roughnessMap).toBeNull()
      expect(materialMapsSettled(material)).toBe(false)
      // What an export serialises now: the albedo and its neighbours, each a loaded map.
      const exported = material.clone()
      expect(TEXTURE_SLOTS.filter((slot) => exported[slot] != null)).toEqual([
        'map',
        'normalMap',
        'metalnessMap',
        'aoMap',
      ])
      for (const slot of TEXTURE_SLOTS) expect(exported[slot]).not.toBeInstanceOf(DataTexture)
      expect(exported.map!.userData.pascalTextureCacheKey).toEqual(
        expect.stringContaining('hung_basecolor'),
      )

      // The late map is still taken, as a second change and no more.
      roughness.land()
      await settle(2)
      expect(material.roughnessMap).toBeInstanceOf(Texture)
      expect(material.version).toBe(before.version + 2)
      expect(materialMapsSettled(material)).toBe(true)
      await Bun.sleep(60)
      expect(material.version).toBe(before.version + 2)
    } finally {
      loads.restore()
    }
  })

  test('the window is 300 ms, reopens for each late map, and is closed by a dispose or a cache clear', async () => {
    expect(MAP_BATCH_FLUSH_MS).toBe(300)
    const loads = holdImageLoads()
    setMapBatchFlushMsForTests(20)
    const timers = {
      set: spyOn(globalThis, 'setTimeout'),
      clear: spyOn(globalThis, 'clearTimeout'),
    }
    try {
      // A second late map behind a hung third: the window opens again for it.
      const material = createMaterialFromPreset(fiveMaps('late')) as MeshStandardNodeMaterial
      await settle(1)
      const [albedo, normal, roughness, ...rest] = loads.held
      for (const load of rest) load.fail()
      albedo!.land()
      await settle(2)
      await Bun.sleep(60)
      expect(material.map).toBeInstanceOf(Texture)
      normal!.land()
      await settle(2)
      expect(material.normalMap).toBeNull()
      await Bun.sleep(60)
      expect(material.normalMap).toBeInstanceOf(Texture)
      expect(materialMapsSettled(material)).toBe(false)
      roughness!.fail()
      await settle(2)
      expect(materialMapsSettled(material)).toBe(true)

      // Disposed inside its window, a material takes nothing and leaves no timer.
      loads.held.length = 0
      const disposed = createMaterialFromPreset(fiveMaps('gone')) as MeshStandardNodeMaterial
      await settle(1)
      const version = getMaterialTextureVersion()
      loads.held[0]!.land()
      await settle(2)
      const opened = timers.set.mock.calls.filter((call) => call[1] === 20).length
      expect(opened).toBe(3)
      disposed.dispose()
      await Bun.sleep(60)
      expect(disposed.map).toBeNull()
      expect(getMaterialTextureVersion()).toBe(version)

      // A cache clear stops the window of every material still waiting.
      loads.held.length = 0
      const cleared = createMaterialFromPreset(fiveMaps('cleared')) as MeshStandardNodeMaterial
      await settle(1)
      loads.held[0]!.land()
      await settle(2)
      clearMaterialCache()
      await Bun.sleep(60)
      expect(cleared.map).toBeNull()
      expect(getMaterialTextureVersion()).toBe(version)
      // Every window opened here either ran or was stopped: none is left to fire.
      const stopped = new Set(timers.clear.mock.calls.map((call) => call[0]))
      const windows = timers.set.mock.results.filter(
        (_result, index) => timers.set.mock.calls[index]![1] === 20,
      )
      expect(windows).toHaveLength(4)
      // The first two ran to their flush; the disposed and the cleared ones were stopped.
      expect(windows.filter((result) => stopped.has(result.value as never))).toHaveLength(2)
    } finally {
      timers.set.mockRestore()
      timers.clear.mockRestore()
      loads.restore()
    }
  })

  /** Counts the flush windows opened at `ms`, and those whose callback went on to run. */
  function watchFlushWindows(ms: number) {
    const real = globalThis.setTimeout
    const counts = { opened: 0, fired: 0 }
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: () => void,
      delay?: number,
    ) => {
      if (delay !== ms) return real(handler, delay)
      counts.opened++
      return real(() => {
        counts.fired++
        handler()
      }, delay)
    }) as never)
    return { counts, restore: () => spy.mockRestore() }
  }

  const mapFree = () => MaterialPresetPayloadSchema.parse({ maps: {}, mapProperties: {} })

  test.each([
    ['a preset without maps', false],
    ['a preset whose maps are all cached', true],
  ] as const)(
    'a partly loaded material reassigned to %s leaves no window to fire and nothing pending',
    async (_name, cached) => {
      const loads = holdImageLoads()
      setMapBatchFlushMsForTests(23)
      const windows = watchFlushWindows(23)
      try {
        const next = cached ? fiveMaps('warm') : mapFree()
        if (cached) {
          // Another material brings the next preset's five maps into the texture cache.
          createMaterialFromPreset(next)
          await settle(1)
          for (const load of loads.held) load.land()
          await settle(2)
          loads.held.length = 0
        }
        const opened = windows.counts.opened

        const material = createMaterialFromPreset(fiveMaps('swap')) as MeshStandardNodeMaterial
        await settle(1)
        expect(loads.held).toHaveLength(5)
        loads.held[0]!.land()
        await settle(2)
        // One map landed, four in flight: the window is open.
        expect(windows.counts.opened).toBe(opened + 1)
        expect(materialMapsSettled(material)).toBe(false)
        expect(material.userData.pendingTextures).toBe(4)

        applyMaterialPresetToMaterials(material, next)
        // Nothing of the new assignment is in flight: the material is settled at once.
        expect(materialMapsSettled(material)).toBe(true)
        expect(material.userData.pendingTextures).toBe(0)
        const slots = TEXTURE_SLOTS.map((slot) => material[slot])
        expect(slots.filter((texture) => texture != null)).toHaveLength(cached ? 5 : 0)
        if (cached) {
          expect(material.map!.userData.pascalTextureCacheKey).toEqual(
            expect.stringContaining('warm_basecolor'),
          )
        }
        const after = { version: material.version, textures: getMaterialTextureVersion() }

        await Bun.sleep(70)
        expect(windows.counts.fired).toBe(0)

        // The superseded maps answer late: nothing is counted, attached or timed for them.
        for (const load of loads.held.slice(1)) {
          load.land()
          await settle(2)
          expect(materialMapsSettled(material)).toBe(true)
          expect(material.userData.pendingTextures).toBe(0)
        }
        await Bun.sleep(70)
        expect(windows.counts).toEqual({ opened: opened + 1, fired: 0 })
        expect({ version: material.version, textures: getMaterialTextureVersion() }).toEqual(after)
        expect(TEXTURE_SLOTS.map((slot) => material[slot])).toEqual(slots)
      } finally {
        windows.restore()
        loads.restore()
      }
    },
  )

  test('a partly loaded material reassigned to cold maps counts the new maps only', async () => {
    const loads = holdImageLoads()
    setMapBatchFlushMsForTests(23)
    const windows = watchFlushWindows(23)
    try {
      const material = createMaterialFromPreset(fiveMaps('first')) as MeshStandardNodeMaterial
      await settle(1)
      const superseded = loads.held.splice(0)
      superseded[0]!.land()
      await settle(2)
      expect(material.userData.pendingTextures).toBe(4)

      applyMaterialPresetToMaterials(material, fiveMaps('second'))
      await settle(1)
      expect(loads.held).toHaveLength(5)
      expect(material.userData.pendingTextures).toBe(5)
      for (const load of superseded.slice(1)) load.land()
      await settle(2)
      expect(material.userData.pendingTextures).toBe(5)
      expect(material.map).toBeNull()

      for (const load of loads.held) load.land()
      await settle(2)
      expect(materialMapsSettled(material)).toBe(true)
      expect(material.userData.pendingTextures).toBe(0)
      expect(material.map!.userData.pascalTextureCacheKey).toEqual(
        expect.stringContaining('second_basecolor'),
      )
      await Bun.sleep(70)
      expect(windows.counts.fired).toBe(0)
    } finally {
      windows.restore()
      loads.restore()
    }
  })

  test('a map that failed is asked again only once the maps beside it have settled', async () => {
    const loads = holdImageLoads()
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const preset = fiveMaps('waits')
      const material = createMaterialFromPreset(preset) as MeshStandardNodeMaterial
      await settle(1)
      const [albedo, normal, ...rest] = loads.held
      // An image error carries no status: it may pass, so the material may ask again.
      normal!.fail()
      await settle(2)
      expect(createMaterialFromPreset(preset)).toBe(material)
      await settle(1)
      // Four maps are still in flight: nothing is queued beside them.
      expect(loads.held).toHaveLength(5)
      expect(material.userData.pendingTextures).toBe(4)

      for (const load of [albedo!, ...rest]) load.land()
      await settle(2)
      expect(materialMapsSettled(material)).toBe(true)
      const before = material.version
      expect(createMaterialFromPreset(preset)).toBe(material)
      await settle(1)
      expect(loads.held).toHaveLength(6)
      expect(loads.held[5]!.url).toContain('waits_normal')
      expect(material.userData.pendingTextures).toBe(1)
      // Asking again rebuilds nothing until the map is there.
      expect(material.version).toBe(before)
      loads.held[5]!.land()
      await settle(2)
      expect(material.normalMap).toBeInstanceOf(Texture)
      expect(material.version).toBe(before + 1)
      expect(materialMapsSettled(material)).toBe(true)
    } finally {
      warn.mockRestore()
      loads.restore()
    }
  })

  test('a native KTX2 map counts as pending until it lands, and lands on nothing once its material is disposed', async () => {
    const held: Array<() => void> = []
    const detect = spyOn(
      ktx2Loader as unknown as { detectSupport: (renderer: unknown) => void },
      'detectSupport',
    ).mockImplementation(() => {})
    const load = spyOn(KTX2Loader.prototype, 'load').mockImplementation((_url, onLoad) => {
      held.push(() => onLoad(new Texture() as never))
    })
    const native = (name: string) =>
      createMaterial(
        {
          preset: 'custom',
          texture: {
            url: `https://cdn.test/material/test/${name}_basecolor_512.ktx2`,
            normalMap: `https://cdn.test/material/test/${name}_normal_512.ktx2`,
            repeat: [1, 1],
          },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
    try {
      resetKtx2SupportForTests()
      expect(ensureKtx2Support({})).toBe(true)
      const material = native('pending')
      // In flight from the moment the material exists: a capture must not read it as ready.
      expect(materialMapsSettled(material)).toBe(false)
      expect(material.userData.pendingTextures).toBe(2)
      await settle(2)
      expect(held).toHaveLength(2)
      held[0]!()
      await settle(2)
      expect(materialMapsSettled(material)).toBe(false)
      expect(material.userData.pendingTextures).toBe(1)
      held[1]!()
      await settle(2)
      expect(materialMapsSettled(material)).toBe(true)
      expect(material.userData.pendingTextures).toBe(0)
      expect(material.map).toBeInstanceOf(Texture)

      held.length = 0
      const disposed = native('disposed')
      await settle(2)
      const before = { version: disposed.version, textures: getMaterialTextureVersion() }
      disposed.dispose()
      for (const land of held) land()
      await settle(2)
      expect([disposed.map, disposed.normalMap]).toEqual([null, null])
      expect(disposed.version).toBe(before.version)
      expect(getMaterialTextureVersion()).toBe(before.textures)
      expect(materialMapsSettled(disposed)).toBe(true)
    } finally {
      detect.mockRestore()
      load.mockRestore()
      resetKtx2SupportForTests()
    }
  })

  test('a scene material reassigned while its KTX2 maps are in flight takes none of them', async () => {
    const held: Array<() => void> = []
    const detect = spyOn(
      ktx2Loader as unknown as { detectSupport: (renderer: unknown) => void },
      'detectSupport',
    ).mockImplementation(() => {})
    const load = spyOn(KTX2Loader.prototype, 'load').mockImplementation((_url, onLoad) => {
      held.push(() => onLoad(new Texture() as never))
    })
    setMapBatchFlushMsForTests(23)
    const windows = watchFlushWindows(23)
    try {
      resetKtx2SupportForTests()
      expect(ensureKtx2Support({})).toBe(true)
      const material = createMaterial(
        {
          preset: 'custom',
          texture: {
            url: 'https://cdn.test/material/test/swapped_basecolor_512.ktx2',
            normalMap: 'https://cdn.test/material/test/swapped_normal_512.ktx2',
            repeat: [1, 1],
          },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      await settle(2)
      expect(held).toHaveLength(2)
      held[0]!()
      await settle(2)
      expect(windows.counts.opened).toBe(1)
      expect(material.userData.pendingTextures).toBe(1)

      applyMaterialPresetToMaterials(material, mapFree())
      expect(materialMapsSettled(material)).toBe(true)
      expect(material.userData.pendingTextures).toBe(0)
      const after = { version: material.version, textures: getMaterialTextureVersion() }
      held[1]!()
      await settle(2)
      await Bun.sleep(70)
      expect(windows.counts).toEqual({ opened: 1, fired: 0 })
      expect(material.userData.pendingTextures).toBe(0)
      expect([material.map, material.normalMap]).toEqual([null, null])
      expect({ version: material.version, textures: getMaterialTextureVersion() }).toEqual(after)
    } finally {
      windows.restore()
      detect.mockRestore()
      load.mockRestore()
      resetKtx2SupportForTests()
    }
  })

  test('the KTX2 maps of a scene material attach together', async () => {
    const held: Array<() => void> = []
    const detect = spyOn(
      ktx2Loader as unknown as { detectSupport: (renderer: unknown) => void },
      'detectSupport',
    ).mockImplementation(() => {})
    const load = spyOn(KTX2Loader.prototype, 'load').mockImplementation((_url, onLoad) => {
      held.push(() => onLoad(new Texture() as never))
    })
    try {
      resetKtx2SupportForTests()
      expect(ensureKtx2Support({})).toBe(true)
      const material = createMaterial(
        {
          preset: 'custom',
          texture: {
            url: 'https://cdn.test/material/test/native_basecolor_512.ktx2',
            normalMap: 'https://cdn.test/material/test/native_normal_512.ktx2',
            roughnessMap: 'https://cdn.test/material/test/native_roughness_512.ktx2',
            repeat: [1, 1],
          },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      await settle(2)
      expect(held).toHaveLength(3)
      const before = material.version
      for (const land of held.slice(0, 2)) {
        land()
        await settle(2)
        expect(material.version).toBe(before)
        expect([material.map, material.normalMap, material.roughnessMap]).toEqual([
          null,
          null,
          null,
        ])
      }
      held[2]!()
      await settle(2)
      expect(material.version).toBe(before + 1)
      expect(material.map).toBeInstanceOf(Texture)
      expect(material.normalMap).toBeInstanceOf(Texture)
      expect(material.roughnessMap).toBeInstanceOf(Texture)
    } finally {
      detect.mockRestore()
      load.mockRestore()
      resetKtx2SupportForTests()
    }
  })

  test('a scene material keeps the KTX2 maps that loaded when one of them is missing', async () => {
    const server = ktx2Server((url) => !url.includes('normal'))
    try {
      const material = createMaterial(
        {
          preset: 'custom',
          texture: {
            url: 'https://cdn.test/material/test/lossy_basecolor_512.ktx2',
            normalMap: 'https://cdn.test/material/test/lossy_normal_512.ktx2',
            roughnessMap: 'https://cdn.test/material/test/lossy_roughness_512.ktx2',
            repeat: [1, 1],
          },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
      const before = material.version
      await settle()
      expect(server.requested).toHaveLength(3)
      expect(material.version).toBe(before + 1)
      expect(material.map).toBeInstanceOf(Texture)
      expect(material.normalMap).toBeNull()
      expect(material.roughnessMap).toBeInstanceOf(Texture)
    } finally {
      server.restore()
    }
  })
})

describe('KTX2 maps the servers do not have', () => {
  const fromOrigin = (requested: string[]) => requested.filter((url) => url.startsWith('/'))
  const siblings = (folder: string) =>
    MaterialPresetPayloadSchema.parse({
      maps: {
        albedoMap: `/material/test/${folder}/${folder}_basecolor_512.ktx2`,
        normalMap: `/material/test/${folder}/${folder}_normal_512.ktx2`,
        roughnessMap: `/material/test/${folder}/${folder}_roughness_512.ktx2`,
        aoMap: `/material/test/${folder}/${folder}_ao_512.ktx2`,
      },
      mapProperties: {},
    })

  test('each missing map is asked of the CDN and of the app once, whoever names it next', async () => {
    const server = ktx2Server(() => false)
    try {
      const material = createMaterialFromPreset(siblings('absent')) as MeshStandardNodeMaterial
      await settle()
      expect(server.requested).toHaveLength(8)
      expect(fromOrigin(server.requested)).toHaveLength(4)
      expect(new Set(server.requested).size).toBe(8)
      expect(materialMapsSettled(material)).toBe(true)
      expect(material.map).toBeNull()
      // The same maps at another tiling, and in another shading: nothing is asked again.
      createMaterialFromPreset(
        MaterialPresetPayloadSchema.parse({
          ...siblings('absent'),
          mapProperties: { repeatX: 3, repeatY: 3 },
        }),
      )
      createMaterialFromPreset(siblings('absent'), 'solid')
      await settle()
      expect(server.requested).toHaveLength(8)
    } finally {
      server.restore()
    }
  })

  test('one map missing from the app does not hide the maps beside it', async () => {
    // Folders in the asset tree are not always one complete set (a single derivative, two
    // materials side by side): a miss answers for its own address only.
    const server = ktx2Server((url) => url.startsWith('/') && !url.includes('basecolor'))
    try {
      const material = createMaterialFromPreset(siblings('partial')) as MeshStandardNodeMaterial
      await settle()
      expect(fromOrigin(server.requested)).toHaveLength(4)
      expect(material.map).toBeNull()
      expect(material.normalMap).toBeInstanceOf(Texture)
      expect(material.roughnessMap).toBeInstanceOf(Texture)
      expect(material.aoMap).toBeInstanceOf(Texture)
    } finally {
      server.restore()
    }
  })

  test('a folder the app does serve still loads every map from it', async () => {
    const server = ktx2Server((url) => url.startsWith('/'))
    try {
      const material = createMaterialFromPreset(siblings('ahead')) as MeshStandardNodeMaterial
      await settle()
      expect(fromOrigin(server.requested)).toHaveLength(4)
      expect(material.map).toBeInstanceOf(Texture)
      expect(material.normalMap).toBeInstanceOf(Texture)
      expect(material.roughnessMap).toBeInstanceOf(Texture)
      expect(material.aoMap).toBeInstanceOf(Texture)
    } finally {
      server.restore()
    }
  })

  test('an address that failed is not requested again by another placement or material', async () => {
    const server = ktx2Server(() => false)
    const missing = (repeat: number) =>
      MaterialPresetPayloadSchema.parse({
        maps: { albedoMap: '/material/test/gone/gone_basecolor_512.ktx2' },
        mapProperties: { repeatX: repeat, repeatY: repeat },
      })
    try {
      createMaterialFromPreset(missing(1))
      await settle()
      expect(server.requested).toHaveLength(2)
      createMaterialFromPreset(missing(3))
      createMaterialFromPreset(missing(5), 'solid')
      await settle()
      expect(server.requested).toHaveLength(2)
      // A cleared material cache asks again: the answer is not kept for the session.
      clearMaterialCache()
      createMaterialFromPreset(missing(1))
      await settle()
      expect(server.requested).toHaveLength(4)
    } finally {
      server.restore()
    }
  })

  const one = (
    repeat: number,
    url = 'https://cdn.test/material/test/flaky/flaky_basecolor_512.ktx2',
  ) =>
    MaterialPresetPayloadSchema.parse({
      maps: { albedoMap: url },
      mapProperties: { repeatX: repeat, repeatY: repeat },
    })

  test.each([
    ['a 503', 503],
    ['a 500', 500],
    ['a 429', 429],
    ['a failed fetch', new TypeError('Failed to fetch')],
    ['a transcode error', new Error('THREE.KTX2Loader: Invalid or unsupported .ktx2 file')],
  ] as const)(
    '%s is not remembered: the next placement asks again and gets the map',
    async (_name, failure) => {
      let down = true
      const server = ktx2Server(() => (down ? failure : true))
      try {
        const first = createMaterialFromPreset(one(1)) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(1)
        expect(first.map).toBeNull()
        // The address recovers; nothing clears the material cache in between.
        down = false
        const second = createMaterialFromPreset(one(3)) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(2)
        expect(second.map).toBeInstanceOf(Texture)
      } finally {
        server.restore()
      }
    },
  )

  test.each([404, 410])(
    'a %d stays remembered for the cache generation, even once the address answers',
    async (status) => {
      let gone = true
      const server = ktx2Server(() => (gone ? status : true))
      try {
        createMaterialFromPreset(one(1))
        await settle()
        expect(server.requested).toHaveLength(1)
        gone = false
        const second = createMaterialFromPreset(one(3)) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(1)
        expect(second.map).toBeNull()
        clearMaterialCache()
        const third = createMaterialFromPreset(one(1)) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(2)
        expect(third.map).toBeInstanceOf(Texture)
      } finally {
        server.restore()
      }
    },
  )

  const pair = (folder: string, base = 'https://cdn.test') =>
    MaterialPresetPayloadSchema.parse({
      maps: {
        albedoMap: `${base}/material/test/${folder}/${folder}_basecolor_512.ktx2`,
        normalMap: `${base}/material/test/${folder}/${folder}_normal_512.ktx2`,
      },
      mapProperties: {},
    })
  const asked = (requested: string[], part: string) =>
    requested.filter((url) => url.includes(part)).length

  test.each([
    ['a 503', 503],
    ['a failed fetch', new TypeError('Failed to fetch')],
  ] as const)(
    '%s on one map: the identical preset asks for that map again, and for no other',
    async (_name, failure) => {
      let down = true
      const server = ktx2Server((url) => (down && url.includes('normal') ? failure : true))
      try {
        const material = createMaterialFromPreset(pair('retry')) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(2)
        const albedo = material.map!
        expect(albedo).toBeInstanceOf(Texture)
        expect(material.normalMap).toBeNull()
        const uploads = albedo.version

        // The server recovers. The same preset, parsed again, is the cached material: two calls
        // in a row ask once.
        down = false
        expect(createMaterialFromPreset(pair('retry'))).toBe(material)
        expect(createMaterialFromPreset(pair('retry'))).toBe(material)
        expect(materialMapsSettled(material)).toBe(false)
        await settle()
        expect(asked(server.requested, 'normal')).toBe(2)
        expect(asked(server.requested, 'basecolor')).toBe(1)
        expect(material.normalMap).toBeInstanceOf(Texture)
        // The map that had loaded is left as it was: same texture, not uploaded again.
        expect(material.map).toBe(albedo)
        expect(albedo.version).toBe(uploads)
        expect(materialMapsSettled(material)).toBe(true)

        // Complete, the material asks for nothing more.
        createMaterialFromPreset(pair('retry'))
        await settle()
        expect(server.requested).toHaveLength(3)
      } finally {
        server.restore()
      }
    },
  )

  test('an address still down is asked once per request of the material, never twice at a time', async () => {
    const server = ktx2Server(() => 503)
    try {
      const material = createMaterialFromPreset(one(1)) as MeshStandardNodeMaterial
      await settle()
      expect(server.requested).toHaveLength(1)
      for (let call = 2; call <= 3; call++) {
        createMaterialFromPreset(one(1))
        createMaterialFromPreset(one(1))
        await settle()
        expect(server.requested).toHaveLength(call)
        expect(material.map).toBeNull()
        expect(materialMapsSettled(material)).toBe(true)
      }
    } finally {
      server.restore()
    }
  })

  test.each([404, 410])(
    'a %d is not asked again by the identical preset until the cache is cleared',
    async (status) => {
      let gone = true
      const server = ktx2Server(() => (gone ? status : true))
      try {
        const material = createMaterialFromPreset(one(1)) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(1)
        gone = false
        for (let call = 0; call < 3; call++) {
          expect(createMaterialFromPreset(one(1))).toBe(material)
          // Not even a load that would be refused: the material stays settled.
          expect(materialMapsSettled(material)).toBe(true)
          await settle()
        }
        expect(server.requested).toHaveLength(1)
        expect(material.map).toBeNull()
        clearMaterialCache()
        const fresh = createMaterialFromPreset(one(1)) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(2)
        expect(fresh.map).toBeInstanceOf(Texture)
      } finally {
        server.restore()
      }
    },
  )

  test.each([404, 410])(
    'a %d beside a 503: the identical preset asks again for the 503 alone',
    async (status) => {
      let down = true
      const server = ktx2Server((url) => (url.includes('basecolor') ? status : down ? 503 : true))
      try {
        const material = createMaterialFromPreset(pair('mixed')) as MeshStandardNodeMaterial
        await settle()
        expect(server.requested).toHaveLength(2)
        down = false
        createMaterialFromPreset(pair('mixed'))
        await settle()
        expect(asked(server.requested, 'basecolor')).toBe(1)
        expect(asked(server.requested, 'normal')).toBe(2)
        expect(material.map).toBeNull()
        expect(material.normalMap).toBeInstanceOf(Texture)
        // What is left missing is gone for good: nothing further is queued or asked.
        createMaterialFromPreset(pair('mixed'))
        expect(materialMapsSettled(material)).toBe(true)
        await settle()
        expect(server.requested).toHaveLength(3)
      } finally {
        server.restore()
      }
    },
  )

  test('a 503 from the CDN with a 404 from the app is asked of the CDN again, not of the app', async () => {
    let down = true
    const server = ktx2Server((url) => (url.startsWith('/') ? 404 : down ? 503 : true))
    const preset = () =>
      MaterialPresetPayloadSchema.parse({
        maps: { albedoMap: '/material/test/ahead/ahead_basecolor_512.ktx2' },
        mapProperties: {},
      })
    try {
      const material = createMaterialFromPreset(preset()) as MeshStandardNodeMaterial
      await settle()
      expect(server.requested).toHaveLength(2)
      expect(fromOrigin(server.requested)).toHaveLength(1)
      // Still down: the CDN is asked, the app's 404 is remembered.
      createMaterialFromPreset(preset())
      await settle()
      expect(server.requested).toHaveLength(3)
      expect(fromOrigin(server.requested)).toHaveLength(1)
      expect(material.map).toBeNull()
      down = false
      createMaterialFromPreset(preset())
      await settle()
      expect(server.requested).toHaveLength(4)
      expect(fromOrigin(server.requested)).toHaveLength(1)
      expect(material.map).toBeInstanceOf(Texture)
    } finally {
      server.restore()
    }
  })

  test('a scene material asks again for the KTX2 map a 503 withheld, not for a 404', async () => {
    let down = true
    const server = ktx2Server((url) =>
      url.includes('roughness') ? 404 : down && url.includes('normal') ? 503 : true,
    )
    const native = () =>
      createMaterial(
        {
          preset: 'custom',
          texture: {
            url: 'https://cdn.test/material/test/again_basecolor_512.ktx2',
            normalMap: 'https://cdn.test/material/test/again_normal_512.ktx2',
            roughnessMap: 'https://cdn.test/material/test/again_roughness_512.ktx2',
            repeat: [1, 1],
          },
          properties: MaterialProperties.parse({ color: '#ffffff' }),
        },
        'rendered',
      ) as MeshStandardNodeMaterial
    try {
      const material = native()
      await settle()
      expect(server.requested).toHaveLength(3)
      const albedo = material.map
      expect(albedo).toBeInstanceOf(Texture)
      expect([material.normalMap, material.roughnessMap]).toEqual([null, null])
      down = false
      expect(native()).toBe(material)
      expect(native()).toBe(material)
      await settle()
      expect(asked(server.requested, 'normal')).toBe(2)
      expect(asked(server.requested, 'basecolor')).toBe(1)
      expect(asked(server.requested, 'roughness')).toBe(1)
      expect(material.normalMap).toBeInstanceOf(Texture)
      expect(material.map).toBe(albedo)
      expect(material.roughnessMap).toBeNull()
      native()
      expect(materialMapsSettled(material)).toBe(true)
      await settle()
      expect(server.requested).toHaveLength(4)
    } finally {
      server.restore()
    }
  })

  test('a reassigned material forgets the miss of the assignment before', async () => {
    const server = ktx2Server((url) => (url.includes('flaky') ? 503 : 404))
    try {
      const material = createMaterialFromPreset(one(1)) as MeshStandardNodeMaterial
      await settle()
      applyMaterialPresetToMaterials(
        material,
        one(1, 'https://cdn.test/material/test/gone/gone_basecolor_512.ktx2'),
      )
      await settle()
      expect(server.requested).toHaveLength(2)
      // The 503 belonged to the preset since replaced; the 404 of the new one is not asked again.
      expect(createMaterialFromPreset(one(1))).toBe(material)
      expect(materialMapsSettled(material)).toBe(true)
      await settle()
      expect(server.requested).toHaveLength(2)
    } finally {
      server.restore()
    }
  })

  test.each([
    ['had loaded', true],
    ['was withheld by a 503', 503],
  ] as const)(
    'a scene material whose own normal map %s, once given a preset, asks again for the preset’s map only',
    async (_name, firstAnswer) => {
      let ownNormal: true | 503 = firstAnswer
      let presetDown = true
      const server = ktx2Server((url) =>
        url.includes('owner_normal')
          ? ownNormal
          : presetDown && url.includes('tenant_normal')
            ? 503
            : true,
      )
      const native = () =>
        createMaterial(
          {
            preset: 'custom',
            texture: {
              url: 'https://cdn.test/material/test/owner_basecolor_512.ktx2',
              normalMap: 'https://cdn.test/material/test/owner_normal_512.ktx2',
              repeat: [1, 1],
            },
            properties: MaterialProperties.parse({ color: '#ffffff' }),
          },
          'rendered',
        ) as MeshStandardNodeMaterial
      const cacheKey = (texture: Texture | null) => texture?.userData.pascalTextureCacheKey
      try {
        const material = native()
        await settle()
        expect(server.requested).toHaveLength(2)
        const nativeNormal = material.normalMap
        expect(nativeNormal === null).toBe(firstAnswer !== true)

        applyMaterialPresetToMaterials(material, pair('tenant'))
        await settle()
        expect(server.requested).toHaveLength(4)
        const albedo = material.map
        expect(cacheKey(albedo)).toEqual(expect.stringContaining('tenant_basecolor'))
        expect(material.normalMap).toBeNull()

        // Both servers recover: the scene material's own map could load now, and must not.
        ownNormal = true
        presetDown = false
        expect(native()).toBe(material)
        await settle()
        expect(asked(server.requested, 'owner_normal')).toBe(1)
        if (nativeNormal) expect(material.normalMap).not.toBe(nativeNormal)
        expect(cacheKey(material.normalMap)).toEqual(expect.stringContaining('tenant_normal'))
        expect(asked(server.requested, 'tenant_normal')).toBe(2)
        expect(material.map).toBe(albedo)
        expect(materialMapsSettled(material)).toBe(true)

        // Complete, the material asks for nothing more.
        native()
        await settle()
        expect(server.requested).toHaveLength(5)
      } finally {
        server.restore()
      }
    },
  )

  test('a scene material without maps, once given a preset, asks again for the map a 503 withheld', async () => {
    let down = true
    const server = ktx2Server((url) => (down && url.includes('normal') ? 503 : true))
    const plain = () =>
      createMaterial(
        { preset: 'custom', properties: MaterialProperties.parse({ color: '#808080' }) },
        'rendered',
      ) as MeshStandardNodeMaterial
    try {
      const material = plain()
      applyMaterialPresetToMaterials(material, pair('lodger'))
      await settle()
      expect(server.requested).toHaveLength(2)
      const albedo = material.map
      expect(albedo).toBeInstanceOf(Texture)
      expect(material.normalMap).toBeNull()

      down = false
      expect(plain()).toBe(material)
      await settle()
      expect(asked(server.requested, 'normal')).toBe(2)
      expect(asked(server.requested, 'basecolor')).toBe(1)
      expect(material.normalMap?.userData.pascalTextureCacheKey).toEqual(
        expect.stringContaining('lodger_normal'),
      )
      expect(material.map).toBe(albedo)

      plain()
      await settle()
      expect(server.requested).toHaveLength(3)
    } finally {
      server.restore()
    }
  })

  test('a failed image is asked for again by the identical preset', async () => {
    const requested: string[] = []
    let down = true
    const original = TextureLoader.prototype.loadAsync
    TextureLoader.prototype.loadAsync = ((url: string) => {
      requested.push(url)
      return down ? Promise.reject(new Event('error')) : Promise.resolve(new Texture())
    }) as typeof original
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const url = 'https://cdn.test/material/test/flaky/flaky_basecolor.webp'
      const material = createMaterialFromPreset(one(1, url)) as MeshStandardNodeMaterial
      await settle()
      expect(requested).toHaveLength(1)
      expect(material.map).toBeNull()
      down = false
      expect(createMaterialFromPreset(one(1, url))).toBe(material)
      await settle()
      expect(requested).toHaveLength(2)
      expect(material.map).toBeInstanceOf(Texture)
    } finally {
      TextureLoader.prototype.loadAsync = original
      warn.mockRestore()
    }
  })

  test('a failed image is asked for again: its error event carries no status to judge', async () => {
    // three's ImageLoader passes the element's `error` event (three/src/loaders/ImageLoader.js:117).
    const requested: string[] = []
    let down = true
    const original = TextureLoader.prototype.loadAsync
    TextureLoader.prototype.loadAsync = ((url: string) => {
      requested.push(url)
      return down ? Promise.reject(new Event('error')) : Promise.resolve(new Texture())
    }) as typeof original
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const url = 'https://cdn.test/material/test/flaky/flaky_basecolor.webp'
      createMaterialFromPreset(one(1, url))
      await settle()
      expect(requested).toHaveLength(1)
      down = false
      const second = createMaterialFromPreset(one(3, url)) as MeshStandardNodeMaterial
      await settle()
      expect(requested).toHaveLength(2)
      expect(second.map).toBeInstanceOf(Texture)
    } finally {
      TextureLoader.prototype.loadAsync = original
      warn.mockRestore()
    }
  })

  test('assets served by the app itself are not asked for twice under two spellings', async () => {
    const server = ktx2Server(() => false)
    const page = Object.getOwnPropertyDescriptor(globalThis, 'location')
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: 'http://localhost:3999/editor' },
    })
    configureViewer({ assetsBaseUrl: 'http://localhost:3999' })
    try {
      createMaterialFromPreset(
        MaterialPresetPayloadSchema.parse({
          maps: { albedoMap: '/material/test/local/local_basecolor_512.ktx2' },
          mapProperties: {},
        }),
      )
      await settle()
      expect(server.requested).toEqual([
        'http://localhost:3999/material/test/local/local_basecolor_512.ktx2',
      ])
    } finally {
      configureViewer({})
      if (page) Object.defineProperty(globalThis, 'location', page)
      else Reflect.deleteProperty(globalThis, 'location')
      server.restore()
    }
  })

  test('an image map keeps its own retry of the app’s copy', async () => {
    const requested: string[] = []
    const original = TextureLoader.prototype.loadAsync
    TextureLoader.prototype.loadAsync = ((url: string) => {
      requested.push(url)
      return url.startsWith('/') && url.includes('normal')
        ? Promise.resolve(new Texture())
        : Promise.reject(new Error('404'))
    }) as typeof original
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const material = createMaterialFromPreset(
        MaterialPresetPayloadSchema.parse({
          maps: {
            albedoMap: '/material/test/images/images_basecolor.webp',
            normalMap: '/material/test/images/images_normal.webp',
          },
          mapProperties: {},
        }),
      ) as MeshStandardNodeMaterial
      await settle()
      // Unlike KTX2 derivatives, images are probed one by one: the albedo miss settles nothing.
      expect(requested.filter((url) => url.startsWith('/'))).toHaveLength(2)
      expect(material.map).toBeNull()
      expect(material.normalMap).toBeInstanceOf(Texture)
    } finally {
      TextureLoader.prototype.loadAsync = original
      warn.mockRestore()
    }
  })
})

test('prewarm distinguishes renderer, layout, disposal and device replacement', () => {
  clearMaterialCache()
  const texture = new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1)
  texture.needsUpdate = true
  const material = new MeshStandardNodeMaterial({ map: texture })
  const a = { initTexture: () => {}, backend: { device: {} } }
  const b = { initTexture: () => {} }
  expect(enqueueMaterialPrewarm(material, a)).toBe(1)
  expect(enqueueMaterialPrewarm(material, b)).toBe(1)
  expect(drainTexturePrewarmQueue({ initTexture: () => {} })).toBe(0)
  expect(drainTexturePrewarmQueue(a)).toBe(1)
  expect(areMaterialTexturesResident(material, a)).toBe(true)
  expect(areMaterialTexturesResident(material, b)).toBe(false)
  expect(enqueueMaterialPrewarm(material, b)).toBe(0)
  expect(drainTexturePrewarmQueue(b)).toBe(1)
  expect(areMaterialTexturesResident(material, b)).toBe(true)
  a.backend.device = {}
  expect(areMaterialTexturesResident(material, a)).toBe(false)
  texture.wrapT = RepeatWrapping
  expect(areMaterialTexturesResident(material, b)).toBe(false)
  expect(enqueueMaterialPrewarm(material, b)).toBe(1)
  expect(drainTexturePrewarmQueue(b)).toBe(1)
  texture.dispose()
  expect(areMaterialTexturesResident(material, b)).toBe(false)
  expect(enqueueMaterialPrewarm(material, b)).toBe(1)
  expect(drainTexturePrewarmQueue(b)).toBe(1)
  expect(areMaterialTexturesResident(material, b)).toBe(true)
  texture.dispose()
  material.dispose()
})

test('tiled AO builds against UV0 alone while explicit UV2 and light maps stay separate', async () => {
  const load = spyOn(TextureLoader.prototype, 'loadAsync').mockImplementation(
    async () => new Texture(),
  )
  const warn = spyOn(console, 'warn')
  try {
    const make = (channel?: 0 | 2, light = false) =>
      createMaterialFromPreset(
        MaterialPresetPayloadSchema.parse({
          maps: {
            aoMap: 'https://test.invalid/tiled_ao.png',
            ...(light ? { lightMap: 'https://test.invalid/baked.png' } : {}),
          },
          mapProperties: { repeatX: 2, repeatY: 2, aoMapChannel: channel },
        }),
      ) as MeshStandardNodeMaterial
    const tiled = make(),
      baked = make(2, true),
      explicit = make(0)
    await settle()
    expect(tiled.aoMap?.channel).toBe(0)
    expect(explicit.aoMap?.channel).toBe(0)
    expect(baked.aoMap?.channel).toBe(2)
    expect(baked.lightMap?.channel).toBe(2)
    const renderer = new WebGPURenderer({
      canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
    })
    renderer.hasFeature = () => false
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
    const mesh = new Mesh(new BoxGeometry(), tiled)
    expect(mesh.geometry.hasAttribute('uv2')).toBe(false)
    const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
    builder.scene = new Scene()
    builder.camera = new PerspectiveCamera()
    builder.lightsNode = new LightsNode().setLights([new DirectionalLight()])
    builder.build()
    expect(builder.fragmentShader).toContain('textureSample')
    expect(warn.mock.calls.flat().join(' ')).not.toContain('uv2')
  } finally {
    load.mockRestore()
    warn.mockRestore()
  }
})
