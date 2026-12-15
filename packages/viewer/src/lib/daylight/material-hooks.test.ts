// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  Color,
  CubeTexture,
  DirectionalLight,
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  type Vector3,
} from 'three'
import { float, pmremTexture, roughness, vec3 } from 'three/tsl'
import {
  LightsNode,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type RenderTarget,
  WebGPURenderer,
} from 'three/webgpu'
import { daylightReflectionRadiance } from '../../components/viewer/daylight-atmosphere'
import {
  classifyDaylightGlass,
  DaylightRoomEnvironmentNode,
  daylightMaterialProgramKey,
  hasCustomGlassStyle,
  installDaylightMaterialHooks,
  isOpeningGlassMaterial,
} from './material-hooks'
import { daylightRoomContext } from './room-context'
import {
  lampFeeds,
  restoreLampEmitters,
  restoreOpeningGlassMaterials,
  syncLampEmitters,
  syncOpeningGlassMaterials,
} from './room-scene'
import { daylightRooms } from './rooms'
import { setDaylightRenderer } from './runtime'
import { createDaylightSky } from './sky'

afterEach(() => {
  restoreOpeningGlassMaterials()
  restoreLampEmitters()
})

describe('daylight opening glass isolation (Invariant 3)', () => {
  test('clones shared preset-glass only on window/door openings, leaving interior vitrines untouched', () => {
    const sharedPresetGlass = new MeshStandardNodeMaterial({
      name: 'glass',
      transparent: true,
      opacity: 0.14,
      roughness: 0.08,
    })
    sharedPresetGlass.userData.isGlass = true

    const windowA = new Group()
    const paneA = new Mesh(new BoxGeometry(1, 1, 0.02), sharedPresetGlass)
    paneA.userData.slotId = 'glass'
    windowA.add(paneA)

    const windowB = new Group()
    const paneB = new Mesh(new BoxGeometry(1, 1, 0.02), sharedPresetGlass)
    paneB.userData.slotId = 'glass'
    windowB.add(paneB)

    const vitrineItem = new Group()
    const vitrineGlass = new Mesh(new BoxGeometry(1, 2, 0.02), sharedPresetGlass)
    vitrineGlass.userData.slotId = 'glass'
    vitrineItem.add(vitrineGlass)

    const armorGlassMat = new MeshStandardNodeMaterial({
      name: 'HallOfArmor_Glass',
      transparent: true,
      opacity: 0.12,
    })
    const armorGlassMesh = new Mesh(new BoxGeometry(1, 2, 0.02), armorGlassMat)
    vitrineItem.add(armorGlassMesh)

    syncOpeningGlassMaterials([
      { object: windowA, kind: 'window', id: 'window_a' },
      { object: windowB, kind: 'window', id: 'window_b' },
    ])

    // Opening panes receive a shared cloned opening material and match the daylight glass hook.
    expect(paneA.material).not.toBe(sharedPresetGlass)
    expect(paneB.material).toBe(paneA.material)
    expect(isOpeningGlassMaterial(paneA.material as MeshStandardNodeMaterial, paneA)).toBe(true)
    expect(isOpeningGlassMaterial(paneB.material as MeshStandardNodeMaterial, paneB)).toBe(true)

    // The cached shared preset-glass is NEVER mutated in place.
    expect(sharedPresetGlass.userData.isOpeningGlass).toBeUndefined()

    // Interior vitrines and `/glass/i` item materials stay on the interior glass path
    // (never classified as exterior opening glass, never receiving night window glow).
    expect(vitrineGlass.material).toBe(sharedPresetGlass)
    expect(
      isOpeningGlassMaterial(vitrineGlass.material as MeshStandardNodeMaterial, vitrineGlass),
    ).toBe(false)
    expect(classifyDaylightGlass(paneA.material as MeshStandardNodeMaterial, paneA)).toBe('opening')
    expect(
      classifyDaylightGlass(vitrineGlass.material as MeshStandardNodeMaterial, vitrineGlass),
    ).toBe('interior')
    expect(classifyDaylightGlass(armorGlassMat, armorGlassMesh)).toBe('interior')
    expect(isOpeningGlassMaterial(armorGlassMat, armorGlassMesh)).toBe(false)

    // Frosted / dark smoked glass preserves custom styling; default #87ceeb placeholder does not.
    expect(
      hasCustomGlassStyle({ color: { r: 0.53, g: 0.81, b: 0.92 }, opacity: 0.3, roughness: 0.1 }),
    ).toBe(false)
    expect(
      hasCustomGlassStyle({ color: { r: 0.1, g: 0.12, b: 0.15 }, opacity: 0.3, roughness: 0.1 }),
    ).toBe(true)
    expect(
      hasCustomGlassStyle({ color: { r: 0.9, g: 0.9, b: 0.9 }, opacity: 0.3, roughness: 0.55 }),
    ).toBe(true)

    // MeshPhysicalNodeMaterial owns its own transmission/IOR and is never hijacked.
    const physicalWindow = new Group()
    const physicalMat = new MeshPhysicalNodeMaterial({ transparent: true, transmission: 0.9 })
    const physicalPane = new Mesh(new BoxGeometry(1, 1, 0.02), physicalMat)
    physicalPane.userData.slotId = 'glass'
    physicalWindow.add(physicalPane)
    syncOpeningGlassMaterials([{ object: physicalWindow, kind: 'window', id: 'window_phys' }])
    expect(physicalPane.material).toBe(physicalMat)
    expect(
      isOpeningGlassMaterial(physicalMat as unknown as MeshStandardNodeMaterial, physicalPane),
    ).toBe(false)

    // Restoring puts original materials back cleanly.
    restoreOpeningGlassMaterials()
    expect(paneA.material).toBe(sharedPresetGlass)
    expect(paneB.material).toBe(sharedPresetGlass)
    expect(paneA.userData.isOpeningGlass).toBeUndefined()
  })

  test('emissive frit uses a clear daylight clone without changing the source or a shared tinted pane', () => {
    const source = new MeshStandardNodeMaterial({
      color: '#536064',
      opacity: 0.87,
      roughness: 0.3,
      metalness: 0.18,
      transparent: true,
      emissive: new Color(0.5025, 0.5988, 0.6245),
    })
    const frit = new Mesh(undefined, source)
    frit.userData.slotId = 'slot_pearl_frit'
    const tinted = new Mesh(undefined, source)
    tinted.userData.slotId = 'glass'
    const named = new Mesh(undefined, source.clone())
    named.material.name = 'slot_pearl_frit'
    const window = new Group().add(frit, tinted, named)
    const input = [{ id: 'window_frit', kind: 'window' as const, object: window }]
    syncOpeningGlassMaterials(input)
    const clone = frit.material
    syncOpeningGlassMaterials(input)
    expect(frit.material).toBe(clone)
    for (const pane of [clone, named.material]) {
      expect(classifyDaylightGlass(pane)).toBe('opening')
      expect(pane.emissive.getHex()).toBe(0)
      expect(hasCustomGlassStyle(pane)).toBe(false)
      expect(daylightMaterialProgramKey(pane)).not.toBe(daylightMaterialProgramKey(tinted.material))
    }
    expect(tinted.material.emissive.toArray()).toEqual([0.5025, 0.5988, 0.6245])
    expect(hasCustomGlassStyle(tinted.material)).toBe(true)
    restoreOpeningGlassMaterials()
    expect(frit.material).toBe(source)
    expect(source.emissive.toArray()).toEqual([0.5025, 0.5988, 0.6245])
    expect(source.roughness).toBe(0.3)
    named.material.dispose()
    source.dispose()
  })

  test('multi-material opening meshes classify transparent trim as non-opening and prune replaced clones', () => {
    const glassMat = new MeshStandardNodeMaterial({
      name: 'glass',
      transparent: true,
      opacity: 0.18,
      roughness: 0.04,
    })
    glassMat.userData.isGlass = true
    const trimMat = new MeshStandardNodeMaterial({
      name: 'translucent-gasket',
      transparent: true,
      opacity: 0.85,
      roughness: 0.5,
    })
    const mesh = new Mesh(new BoxGeometry(1, 1, 0.05), [glassMat, trimMat])
    const win = new Group()
    win.add(mesh)

    syncOpeningGlassMaterials([{ object: win, kind: 'window', id: 'win_multi' }])
    const [clonedGlass, installedTrim] = mesh.material as MeshStandardNodeMaterial[]
    expect(clonedGlass).not.toBe(glassMat)
    expect(installedTrim).toBe(trimMat)
    expect(isOpeningGlassMaterial(clonedGlass!, mesh)).toBe(true)
    expect(classifyDaylightGlass(clonedGlass!, mesh)).toBe('opening')
    expect(isOpeningGlassMaterial(installedTrim!, mesh)).toBe(false)
    expect(classifyDaylightGlass(installedTrim!, mesh)).toBeNull()

    // Swapping in a new source glass disposes & removes the stale clone from the cache.
    let staleCloneDisposed = 0
    clonedGlass!.addEventListener('dispose', () => {
      staleCloneDisposed++
    })
    const glassMatV2 = new MeshStandardNodeMaterial({
      name: 'glass-v2',
      transparent: true,
      opacity: 0.25,
      roughness: 0.04,
    })
    glassMatV2.userData.isGlass = true
    const meshV2 = new Mesh(new BoxGeometry(1, 1, 0.05), [glassMatV2, trimMat])
    const winV2 = new Group()
    winV2.add(meshV2)
    syncOpeningGlassMaterials([{ object: winV2, kind: 'window', id: 'win_multi_v2' }])
    expect(staleCloneDisposed).toBe(1)
  })

  test('DaylightRoomEnvironmentNode routes localSpecular to radiance only (never iblIrradiance)', () => {
    const radAdded: unknown[] = []
    const irrAdded: unknown[] = []
    const ccAdded: unknown[] = []
    const mockAcc = (bucket: unknown[]) => ({
      addAssign: (node: unknown) => {
        bucket.push(node)
      },
    })
    const localSpec = daylightRooms.roomSpecularNode(daylightRooms.probeRoomNode(), roughness)
    const envNode = new DaylightRoomEnvironmentNode(null, float(0), localSpec)
    const fakeBuilder = {
      material: new MeshStandardNodeMaterial(),
      context: {
        radiance: mockAcc(radAdded),
        iblIrradiance: mockAcc(irrAdded),
        lightingModel: { clearcoatRadiance: mockAcc(ccAdded) },
      },
    }
    envNode.setup(fakeBuilder as never)
    expect(radAdded).toEqual([localSpec])
    expect(ccAdded).toEqual([localSpec])
    // Crucial physical invariant: local specular NEVER double-counts into diffuse iblIrradiance.
    expect(irrAdded).toEqual([])
    expect(vec3(0)).toBeTruthy()
  })

  test('daylightMaterialProgramKey isolates pool water, interior vitrine glass, opening glass, and specialized roles', () => {
    installDaylightMaterialHooks()

    const vitrineGlass = new MeshStandardNodeMaterial({
      color: '#9aa4ae',
      transparent: true,
      opacity: 0.22,
      roughness: 0.04,
      metalness: 0,
    })
    vitrineGlass.userData.isGlass = true

    const poolWater = new MeshStandardNodeMaterial({
      color: '#1b8ea0',
      transparent: true,
      opacity: 0.78,
      roughness: 0.04,
      metalness: 0,
    })

    const reflectorWater = poolWater.clone()
    reflectorWater.userData = { isWaterReflector: true }

    const openingGlass = vitrineGlass.clone()
    openingGlass.userData = { isGlass: true, isOpeningGlass: true }

    const frostedOpeningGlass = openingGlass.clone()
    frostedOpeningGlass.roughness = 0.45

    const terrainMat = new MeshStandardNodeMaterial({
      color: '#6b704e',
      roughness: 0.94,
      metalness: 0,
    })
    terrainMat.userData = { noRooms: true }
    const wallMat = new MeshStandardNodeMaterial({
      color: '#ecebe6',
      roughness: 0.94,
      metalness: 0,
    })

    const keys = new Set([
      vitrineGlass.customProgramCacheKey(),
      poolWater.customProgramCacheKey(),
      reflectorWater.customProgramCacheKey(),
      openingGlass.customProgramCacheKey(),
      frostedOpeningGlass.customProgramCacheKey(),
      terrainMat.customProgramCacheKey(),
      wallMat.customProgramCacheKey(),
    ])
    expect(keys.size).toBe(7)
    expect(daylightMaterialProgramKey(poolWater as never)).not.toBe(
      daylightMaterialProgramKey(vitrineGlass as never),
    )
    expect(daylightMaterialProgramKey(openingGlass as never)).not.toBe(
      daylightMaterialProgramKey(vitrineGlass as never),
    )

    // Authored GLB MeshStandardMaterial also appends `|dl:...` before NodeMaterial conversion.
    const rawGlbWater = new MeshStandardMaterial({
      color: '#1b8ea0',
      transparent: true,
      opacity: 0.78,
      roughness: 0.04,
      metalness: 0,
    })
    const rawGlbGlass = new MeshStandardMaterial({
      color: '#9aa4ae',
      transparent: true,
      opacity: 0.22,
      roughness: 0.04,
      metalness: 0,
    })
    rawGlbGlass.userData.isGlass = true
    expect(rawGlbWater.customProgramCacheKey()).toContain('|dl:t-r0-m0-e0-w0')
    expect(rawGlbGlass.customProgramCacheKey()).toContain('|dl:ics-r0-m0-e0-w0')
    expect(rawGlbWater.customProgramCacheKey()).not.toBe(rawGlbGlass.customProgramCacheKey())
  })
})

function buildDaylightWgsl(
  material: MeshStandardNodeMaterial | MeshPhysicalNodeMaterial,
  geometry = new BoxGeometry(1, 1, 1),
  probesEnabled = true,
): string {
  installDaylightMaterialHooks()
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  ;(renderer as unknown as { hasFeature: () => boolean }).hasFeature = () => false
  ;(
    renderer as unknown as { _bindings: { getSharedBindGroup: (g: unknown) => unknown } }
  )._bindings = {
    getSharedBindGroup: (g) => g,
  }
  setDaylightRenderer(renderer, true)
  renderer.contextNode = daylightRoomContext(probesEnabled)

  const cube = new CubeTexture()
  ;(cube as unknown as { isPMREMTexture: boolean }).isPMREMTexture = true
  cube.mipmaps = [
    { width: 256, height: 256 } as unknown as CubeTexture,
    { width: 128, height: 128 } as unknown as CubeTexture,
  ]
  const env = pmremTexture(cube)
  const scene = new Scene()
  scene.environmentNode = env
  const light = new DirectionalLight(0xffffff, 1)
  scene.add(light)
  const mesh = new Mesh(geometry, material)
  scene.add(mesh)

  const builder = (
    renderer.backend as unknown as { createNodeBuilder: (o: Mesh, r: WebGPURenderer) => any }
  ).createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = scene
  builder.environmentNode = env
  builder.lightsNode = new LightsNode().setLights([light])
  builder.build()
  setDaylightRenderer(renderer, false)
  return builder.fragmentShader as string
}

describe('daylight WGSL deduplication, data texture matrix elimination, and sky PMREM guards', () => {
  test('UV-less brushed metal compiles an isotropic fallback with a full GGX basis', () => {
    const geometry = new BoxGeometry().deleteAttribute('uv')
    const brushed = new MeshPhysicalNodeMaterial({
      metalness: 0.94,
      roughness: 0.29,
      anisotropy: 0.64,
    })
    const fragment = buildDaylightWgsl(brushed, geometry)
    // Equal roughnesses alone still leave the anisotropic NDF singular if T and B vanish.
    expect(fragment).toContain('Anisotropy = 0.0;')
    expect(fragment).toContain('AlphaT = ( Roughness * Roughness );')
    expect(fragment).toContain('AnisotropyB = cross( normalView, AnisotropyT );')
    expect(brushed.anisotropy).toBe(0.64)
  })

  test('standard and clearcoat PBR shaders emit one roomAtNode, one roomSpecularNode, zero mat3x3 textureLoad multiplies, and guard sky PMREM', () => {
    const stdFrag = buildDaylightWgsl(new MeshStandardNodeMaterial({ roughness: 0.3 }))
    const ccFrag = buildDaylightWgsl(
      new MeshPhysicalNodeMaterial({ roughness: 0.3, clearcoat: 1.0, clearcoatRoughness: 0.1 }),
    )

    // Exactly ONE RoomMap.roomAtNode lookup per fragment (not 2–4 copies).
    expect((stdFrag.match(/- 0\.12/g) ?? []).length).toBe(1)
    expect((ccFrag.match(/- 0\.12/g) ?? []).length).toBe(1)

    // Clearcoat does not double-emit roomSpecularNode.
    expect((stdFrag.match(/mix\( 0\.24, 1\.45/g) ?? []).length).toBe(1)
    expect((ccFrag.match(/mix\( 0\.24, 1\.45/g) ?? []).length).toBe(1)

    // Zero mat3x3 * vec3<f32> UV matrix transforms inside textureLoad calls.
    expect((stdFrag.match(/textureLoad\([^;]*vec3<f32>/g) ?? []).length).toBe(0)
    expect((ccFrag.match(/textureLoad\([^;]*vec3<f32>/g) ?? []).length).toBe(0)

    // Sky PMREM cube fetches sit inside the `skyEnclosure > 0.001` guard, and `radiance` is
    // initialized at top-level (never zeroed inside an inner branch or after accumulation).
    expect(stdFrag).toMatch(/if \( \( nodeVar\d+\.w > 0\.001 \) \) \{[\s\S]*?textureSampleLevel\(/)
    expect((stdFrag.match(/\tradiance = vec3<f32>\( 0\.0, 0\.0, 0\.0 \);/g) ?? []).length).toBe(1)
    expect(
      (stdFrag.match(/\tiblIrradiance = vec3<f32>\( 0\.0, 0\.0, 0\.0 \);/g) ?? []).length,
    ).toBe(1)
  })

  test('analytical lighting compiles without the room GI and reflection atlas samplers', () => {
    const high = buildDaylightWgsl(new MeshStandardNodeMaterial())
    const medium = buildDaylightWgsl(new MeshStandardNodeMaterial(), undefined, false)
    for (const texture of ['texture_3d<f32>', 'texture_2d_array<f32>']) {
      expect(high).toContain(texture)
      expect(medium).not.toContain(texture)
    }
    expect(medium).toContain('mix( 0.24, 1.45')
  })

  test('daylightReflectionRadiance samples cached sky PMREM mip 0 instead of procedural cloud fbm', () => {
    const sky = createDaylightSky()
    const cube = new CubeTexture()
    ;(cube as unknown as { isPMREMTexture: boolean }).isPMREMTexture = true
    cube.mipmaps = [
      { width: 256, height: 256 } as unknown as CubeTexture,
      { width: 128, height: 128 } as unknown as CubeTexture,
    ]
    const fakeTarget = { texture: cube } as unknown as RenderTarget

    const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
    const renderer = new WebGPURenderer({ canvas })
    ;(renderer as unknown as { hasFeature: () => boolean }).hasFeature = () => false
    ;(
      renderer as unknown as { _bindings: { getSharedBindGroup: (g: unknown) => unknown } }
    )._bindings = { getSharedBindGroup: (g) => g }

    const compileRefl = (target: RenderTarget | null) => {
      const mat = new MeshStandardNodeMaterial()
      mat.colorNode = daylightReflectionRadiance(target, sky, vec3(0, 1, 0))
      const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat)
      const builder = (
        renderer.backend as unknown as { createNodeBuilder: (o: Mesh, r: WebGPURenderer) => any }
      ).createNodeBuilder(mesh, renderer)
      builder.camera = new PerspectiveCamera()
      builder.scene = new Scene()
      builder.build()
      return builder.fragmentShader as string
    }

    const pmremFrag = compileRefl(fakeTarget)
    const fallbackFrag = compileRefl(null)

    expect(pmremFrag).toContain('textureSampleLevel(')
    // Cached PMREM reflection avoids the 5-octave procedural cloud fbm loop entirely.
    expect(pmremFrag.length).toBeLessThan(fallbackFrag.length / 2)
  })

  test('syncLampEmitters shares clones across sibling bulbs and mutates uniforms in place without recloning', () => {
    const bulbMat = new MeshStandardNodeMaterial({
      name: 'bulb',
      emissive: '#ffddaa',
      emissiveIntensity: 2,
    })
    const lamp = new Group()
    const bulbA = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), bulbMat)
    const bulbB = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), bulbMat)
    lamp.add(bulbA, bulbB)

    let intensity = 1
    const feed = {
      lights: () => [
        {
          key: 'lamp_test',
          object: lamp,
          color: '#ffddaa',
          distance: 5,
          getWorldPosition: (out: Vector3) => {
            out.set(0, 2, 0)
            return true
          },
        },
      ],
      intensity: () => intensity,
    }
    lampFeeds.add(feed)
    try {
      syncLampEmitters()
      const installedA = bulbA.material
      const installedB = bulbB.material
      expect(installedA).not.toBe(bulbMat)
      // Sibling bulbs on the same fixture share one cloned emitter material.
      expect(installedB).toBe(installedA)

      // Repeated syncs and lamp switches mutate the uniform without replacing materials.
      intensity = 0
      syncLampEmitters()
      expect(bulbA.material).toBe(installedA)
      expect(bulbB.material).toBe(installedA)

      intensity = 1
      syncLampEmitters()
      expect(bulbA.material).toBe(installedA)
    } finally {
      lampFeeds.delete(feed)
      restoreLampEmitters()
    }
    expect(bulbA.material).toBe(bulbMat)
    expect(bulbB.material).toBe(bulbMat)
  })
})

describe('daylight glass hook custom tint preservation', () => {
  test('treats default untinted clear glass presets as standard daylight glass', () => {
    expect(
      hasCustomGlassStyle({
        color: new Color('#e0f2fe'),
        opacity: 0.35,
      }),
    ).toBe(false)
    expect(
      hasCustomGlassStyle({
        color: new Color('#87ceeb'),
        opacity: 0.3,
        roughness: 0.1,
        metalness: 0.1,
      }),
    ).toBe(false)
  })

  test('preserves tinted, frosted, and custom smoked transparent glass finishes', () => {
    // library:preset-glass-tinted
    expect(
      hasCustomGlassStyle({
        color: new Color('#6f8a99'),
        opacity: 0.4,
        roughness: 0.1,
        metalness: 0,
      }),
    ).toBe(true)
    // library:preset-glass-frosted
    expect(
      hasCustomGlassStyle({
        color: new Color('#e8edf0'),
        opacity: 0.35,
        roughness: 0.6,
        metalness: 0,
      }),
    ).toBe(true)
    // Custom smoked blue-charcoal architectural glass
    expect(
      hasCustomGlassStyle({
        color: new Color('#142232'),
        opacity: 0.58,
        roughness: 0.04,
        metalness: 0.35,
      }),
    ).toBe(true)
  })
})
