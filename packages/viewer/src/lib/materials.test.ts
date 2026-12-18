// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import {
  DoorNode,
  MaterialProperties,
  type MaterialSchema,
  OPTICAL_PBR_PRESET_IDS,
  resolveOpticalMaterialProperties,
  WindowNode,
} from '@pascal-app/core'
import { doorStyleLook } from '@pascal-app/core/building'
import {
  Color,
  FrontSide,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  SRGBColorSpace,
  Texture,
  TextureLoader,
} from 'three'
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
  createMaterial,
  createMaterialFromPreset,
  getTextureKey,
  materialMapsSettled,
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
    }
    expect(material.map?.colorSpace).toBe(SRGBColorSpace)
    expect(material.normalMap?.colorSpace).toBe(NoColorSpace)
    expect(material.bumpMap?.colorSpace).toBe(NoColorSpace)
    expect(material.normalScale.toArray()).toEqual([0.5, 0.5])
    expect(material.bumpScale).toBe(1)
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

describe('Tier-4 physical materials', () => {
  test('constructs MeshPhysicalNodeMaterial for all Tier-4 optical presets with forwarded physical properties and separated cache entries', () => {
    const plain = createMaterial(
      { properties: MaterialProperties.parse({ color: '#5b2c36', roughness: 0.9, metalness: 0 }) },
      'rendered',
    )
    expect(plain).toBeInstanceOf(MeshStandardNodeMaterial)
    expect(plain).not.toBeInstanceOf(MeshPhysicalNodeMaterial)

    for (const id of OPTICAL_PBR_PRESET_IDS) {
      const properties = resolveOpticalMaterialProperties(id)
      const mat = createMaterial({ properties }, 'rendered')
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
