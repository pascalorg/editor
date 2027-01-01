import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  Color,
  CompressedTexture,
  CubeTexture,
  DataTexture,
  DirectionalLight,
  Group,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PCFShadowMap,
  PerspectiveCamera,
  RepeatWrapping,
  RGBA_S3TC_DXT5_Format,
  Scene,
  SpotLight,
  Texture,
  type Vector3,
} from 'three'
import { float, pmremTexture, roughness, vec3 } from 'three/tsl'
import {
  Compatibility,
  LightsNode,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  NodeFrame,
  type RenderTarget,
  WebGPURenderer,
} from 'three/webgpu'
import { daylightReflectionRadiance } from '../../components/viewer/daylight-atmosphere'
import { applyPomFinish, clearPomFinish, isPomNode } from '../pbr-pom'
import { cpuNode } from './__tests__/node-cpu'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { IndirectAOScenePass } from './indirect-ao'
import { restoreLampEmitters, syncLampEmitters } from './lamp-emitters'
import {
  antialiasedRoughness,
  classifyDaylightGlass,
  DaylightRoomEnvironmentNode,
  daylightMaterialProgramKey,
  glassCoverage,
  hasCustomGlassStyle,
  installDaylightMaterialHooks,
  isOpeningGlassMaterial,
  OPENING_GLASS_MIRROR_END_M,
  OPENING_GLASS_MIRROR_START_M,
  setRingFadeTier,
} from './material-hooks'
import { restoreOpeningGlassMaterials, syncOpeningGlassMaterials } from './opening-glass'
import { daylightRoomContext } from './room-context'
import { lampFeeds } from './room-scene'
import { daylightRooms } from './rooms'
import { daylightUniforms, setDaylightRenderer } from './runtime'
import { contactShadowFilter } from './shadow-pcss'
import { createDaylightSky } from './sky'
import { tintedPaneUniform } from './ultra-micro-tile'

afterEach(() => {
  restoreOpeningGlassMaterials()
  restoreLampEmitters()
})

test('a clone shares the program of its original: the hooks add nothing of its own', () => {
  installDaylightMaterialHooks()
  for (const source of [new MeshStandardNodeMaterial(), new MeshPhysicalNodeMaterial()]) {
    const clone = source.clone()
    expect(Object.keys(clone).toSorted()).toEqual(Object.keys(source).toSorted())
    expect(clone.customProgramCacheKey()).toBe(source.customProgramCacheKey())
  }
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
    // Crucial physical invariant: local specular NEVER double-counts into diffuse irradiance
    // (r187 `iblIrradiance` or r188 `irradiance`).
    expect(irrAdded).toEqual([])
    const r188Rad: unknown[] = []
    const r188Irr: unknown[] = []
    const r188Cc: unknown[] = []
    envNode.setup({
      material: new MeshStandardNodeMaterial(),
      context: {
        radiance: mockAcc(r188Rad),
        irradiance: mockAcc(r188Irr),
        lightingModel: { clearcoatRadiance: mockAcc(r188Cc) },
      },
    } as never)
    expect(r188Rad).toEqual([localSpec])
    expect(r188Cc).toEqual([localSpec])
    expect(r188Irr).toEqual([])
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

/** Three.js gives a node read inside a loop a second name before it: read both as the first. */
const viewDirectionNamed = (shader: string) => {
  const alias = shader.match(/var (\w+) : vec3<f32> = positionViewDirection;/)?.[1]
  return alias ? shader.replace(new RegExp(`\\b${alias}\\b`, 'g'), 'positionViewDirection') : shader
}

function buildDaylightWgsl(
  material: MeshStandardNodeMaterial | MeshPhysicalNodeMaterial,
  geometry = new BoxGeometry(1, 1, 1),
  camera: PerspectiveCamera | OrthographicCamera = new PerspectiveCamera(),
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
  builder.camera = camera
  builder.scene = scene
  builder.environmentNode = env
  builder.lightsNode = new LightsNode().setLights([light])
  builder.build()
  setDaylightRenderer(renderer, false)
  return viewDirectionNamed(builder.fragmentShader as string)
}

describe('daylight WGSL deduplication, data texture matrix elimination, and sky PMREM guards', () => {
  test('opaque standard albedo retains a uniform blend and alpha between the linear endpoints', () => {
    const shader = buildDaylightWgsl(new MeshStandardNodeMaterial())
    const remap = shader.split('\n').find((line) => line.includes('mix( DiffuseColor.xyz,'))
    expect(remap).toMatch(/render\.nodeUniform\d+ \), DiffuseColor\.w \);/)
    const scale = Number(remap?.match(/DiffuseColor\.xyz \* vec3<f32>\( ([\d.]+)/)?.[1])
    const offset = Number(remap?.match(/\+ vec3<f32>\( ([\d.]+)/)?.[1])
    expect(offset).toBe(0.0045)
    expect(scale + offset).toBeCloseTo(0.78, 6)
  })

  test('room IBL uses one Lagarde term with bounded AO and no extra samplers', () => {
    for (const material of [
      new MeshStandardNodeMaterial(),
      new MeshPhysicalNodeMaterial({ clearcoat: 1 }),
    ]) {
      const baseline = buildDaylightWgsl(material)
      // A black texel at aoMapIntensity 1.25 would produce negative visibility.
      material.aoNode = float(-0.25)
      const shader = buildDaylightWgsl(material)
      expect(shader).toContain('ambientOcclusion * clamp( AmbientOcclusion, 0.0, 1.0 )')
      expect(shader.match(/Roughness \* -16\.0/g)).toHaveLength(1)
      const term = shader.split('\n').find((line) => line.includes('indirectSpecular *'))
      expect(term).toContain('clamp( ( ambientOcclusion - ( 1.0 - pow(')
      expect(term).toContain(
        'clamp( dot( normalView, positionViewDirection ), 0.0, 1.0 ) + ambientOcclusion',
      )
      expect(term).toContain('exp2( ( - ( 1.0 - ( Roughness * -16.0 )')
      const resources = /: (?:sampler|texture_\w+)/g
      expect(shader.match(resources)).toEqual(baseline.match(resources))
    }
  })

  test('opaque slats use a grazing footprint floor even with no maps or vertex UVs', () => {
    const geometry = new BoxGeometry(0.016, 1.35, 0.012).deleteAttribute('uv')
    const metal = new MeshStandardNodeMaterial({ metalness: 0.96, roughness: 0.085 })
    const shader = buildDaylightWgsl(metal, geometry)
    expect(shader).toContain('dpdx( v_positionView )')
    expect(shader).toContain('dpdy( v_positionView )')
    expect(shader).toMatch(/SpecularColorBlended = \( SpecularColorBlended(?:\.xyz)? \*/)
    expect(shader).toContain('SpecularF90 = ( SpecularF90 *')
    expect(shader).toContain('abs( dot( normalViewGeometry, positionViewDirection ) )')
    expect(shader).not.toContain('v_uv')
    // Opaque metal reuses the same lighting resources as an untextured matte finish.
    const matte = buildDaylightWgsl(new MeshStandardNodeMaterial(), geometry)
    const reads = /texture(?:Sample\w*|Load)\(/g
    expect(shader.match(reads)).toEqual(matte.match(reads))
    const transparent = buildDaylightWgsl(
      new MeshStandardNodeMaterial({ transparent: true }),
      geometry,
    )
    expect(transparent).not.toContain('abs( dot( normalViewGeometry, positionViewDirection ) )')
  })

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
    expect(fragment).not.toContain('tangentViewFrame')
    expect(buildDaylightWgsl(brushed)).toContain('tangentViewFrame')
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
      (stdFrag.match(/\t(?:iblIrradiance|irradiance) = vec3<f32>\( 0\.0, 0\.0, 0\.0 \);/g) ?? [])
        .length,
    ).toBeGreaterThanOrEqual(1)
  })

  test('analytical lighting compiles without the room GI and reflection atlas samplers', () => {
    const high = buildDaylightWgsl(new MeshStandardNodeMaterial())
    const medium = buildDaylightWgsl(new MeshStandardNodeMaterial(), undefined, undefined, false)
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

function pane(props: object, userData: object = { isGlass: true, isOpeningGlass: true }) {
  const material = new MeshStandardNodeMaterial({
    transparent: true,
    depthWrite: false,
    ...props,
  })
  material.userData = userData
  return material
}

describe('daylight glass hook custom tint preservation', () => {
  test.each([
    ['#e0f2fe', 0.35, undefined, undefined, false],
    ['#87ceeb', 0.3, 0.1, 0.1, false],
    ['#6f8a99', 0.4, 0.1, 0, true],
    ['#e8edf0', 0.35, 0.6, 0, true],
    ['#142232', 0.58, 0.04, 0.35, true],
  ] as const)('classifies the %s glass finish', (hex, opacity, roughness, metalness, custom) => {
    expect(hasCustomGlassStyle({ color: new Color(hex), opacity, roughness, metalness })).toBe(
      custom,
    )
  })

  test('tinted glass carries night radiance and live metalness in one slot', () => {
    const { ultraNightGlow, lampLevel, emitterExpInv } = daylightUniforms
    const saved = [ultraNightGlow.value, lampLevel.value, emitterExpInv.value] as const
    const packed = tintedPaneUniform()
    const frame = new NodeFrame()
    const pane = new MeshStandardNodeMaterial({ metalness: 0.2 })
    frame.material = pane
    try {
      lampLevel.value = 1
      emitterExpInv.value = 0.25
      ultraNightGlow.value = 0
      frame.updateNode(packed)
      expect(packed.value.toArray()).toEqual([0.2, 0])
      pane.metalness = 0.4
      ultraNightGlow.value = 1
      frame.updateNode(packed)
      expect(packed.value.toArray()).toEqual([0.4, 0.25])
      lampLevel.value = 0
      frame.updateNode(packed)
      expect(packed.value.y).toBe(0)
    } finally {
      ;[ultraNightGlow.value, lampLevel.value, emitterExpInv.value] = saved
      pane.dispose()
    }
  })

  test('only surrounding massing walls receive distant city windows', () => {
    const wall = new MeshStandardNodeMaterial()
    const ordinary = wall.customProgramCacheKey()
    expect(buildDaylightWgsl(wall)).not.toContain('smoothstep( 140.0, 230.0,')
    wall.name = 'surrounding-massing-walls'
    expect(wall.customProgramCacheKey()).not.toBe(ordinary)
    const wgsl = buildDaylightWgsl(wall)
    expect(wgsl).toContain('smoothstep( 140.0, 230.0,')
    // Lit by the facade's own bay and storey. World cells would cut through the windows.
    expect(wgsl).toMatch(/floor\( \( nodeVarying\d+\.x \/ 3\.2 \) \)/)
    expect(wgsl).not.toMatch(/floor\( \( v_positionWorld\.\w \//)
    wall.dispose()
  })

  test('pure-TSL mirror glass transitions smooth opening glazing over 22–38 m with zero shader recompilations', () => {
    expect(OPENING_GLASS_MIRROR_START_M).toBe(22)
    expect(OPENING_GLASS_MIRROR_END_M).toBe(38)

    const defaultOpening = pane({
      color: '#87ceeb',
      opacity: 0.3,
      roughness: 0.05,
      metalness: 0,
    })
    const keyBefore = daylightMaterialProgramKey(defaultOpening as never)

    const defaultWgsl = buildDaylightWgsl(defaultOpening)
    // A single lookup body executes on both faces. The lamp sum lives in the pane texture.
    expect((defaultWgsl.match(/- 0\.12/g) ?? []).length).toBe(1)
    // Nine of the lookup and the glow, and five for the box and the finishes of the room it finds.
    expect((defaultWgsl.match(/textureLoad\(/g) ?? []).length).toBeLessThanOrEqual(14)
    expect(glassCoverage(null, null, defaultOpening)).toBeNull()
    expect(defaultOpening.transparent).toBe(true)
    expect(defaultOpening.depthWrite).toBe(false)
    expect(daylightMaterialProgramKey(defaultOpening as never)).toBe(keyBefore)

    // Both PerspectiveCamera and OrthographicCamera evaluate the gate per-camera via projectionMatrix[3][3].
    const perspectiveCam = new PerspectiveCamera()
    const orthoCam = new OrthographicCamera(-10, 10, 10, -10, 0.1, 200)
    expect(1 - perspectiveCam.projectionMatrix.elements[15]!).toBe(1)
    expect(1 - orthoCam.projectionMatrix.elements[15]!).toBe(0)
    const orthoWgsl = buildDaylightWgsl(defaultOpening, undefined, orthoCam)
    expect(daylightMaterialProgramKey(defaultOpening as never)).toBe(keyBefore)

    const customOpening = pane({
      color: '#2b5d7a',
      opacity: 0.28,
      roughness: 0.06,
      metalness: 0.18,
    })
    const customWgsl = buildDaylightWgsl(customOpening)
    for (const wgsl of [customWgsl, defaultWgsl, orthoWgsl]) {
      // The pane mirrors its sky at any distance. No flat navy, and no lit grid across the mullions.
      expect(wgsl).toMatch(/\( Output\.xyz \* vec3<f32>\( \( \( \( nodeConst\d+ \/ /)
      expect(wgsl).not.toMatch(/0\.032, 0\.066|0\.126, 0\.23|v_positionWorld\.y \/|\/ [67]\.[28] /)
      // The room cue and both material properties share one ramp. Only a
      // fully mirrored pane covers the residual transmission before culling.
      expect(wgsl.match(/smoothstep\( 22\.0, 38\.0,/g)).toHaveLength(1)
      const ramp = wgsl.match(
        /let (nodeConst\d+) = smoothstep\( 22\.0, 38\.0, nodeConst\d+ \);/,
      )![1]
      const mirror = wgsl.match(
        /let (nodeConst\d+) = \( \( (nodeConst\d+) \* render\.nodeUniform\d+ \) \* \( 1\.0 - render\.cameraProjectionMatrix\[ 3u \]\.w \) \);/,
      )!
      expect(mirror[2]).toBe(ramp)
      expect(wgsl).toContain(`0.992, ${mirror[1]} )`)
      expect(wgsl).toContain(`0.64, ${mirror[1]} )`)
      expect(wgsl).toMatch(/DiffuseColor\.w = \( DiffuseColor\.w \* (mix\( .+, 0\.992, |nodeConst)/)
      expect(wgsl).toMatch(
        /let (nodeConst\d+) = mix\( .+, 0\.64, nodeConst\d+ \);\s+Metalness = \1;/,
      )
      expect(wgsl).toContain('mix( Output.w, 1.0, ( smoothstep( 38.0, 40.0,')
      expect(wgsl).toContain(`) * ${mirror[1]} ) ) )`)
      expect(wgsl).toMatch(
        /SpecularColorBlended = mix\( vec3<f32>\( 0\.1, 0\.1, 0\.1 \), .*, Metalness \);/,
      )
      // The sky is mirrored by the coat too, once the diffuse share of the pane's tint is taken.
      const coat =
        /DiffuseContribution = [\s\S]*let (\w+) = mix\( vec3<f32>\( 0\.36, [\s\S]*DiffuseColor = vec4<f32>\( mix\( DiffuseColor\.xyz, \1, (\w+) \)[\s\S]*singleScatteringMetallic \+ /
      expect(wgsl.match(coat)?.[2]).toBe(mirror[1])
    }
    expect(customOpening.transparent).toBe(true)
    expect(customOpening.depthWrite).toBe(false)

    // Interior vitrine glass stays crystal clear and never gains the 22–38 m exterior mirror ramp.
    const interiorVitrine = new MeshStandardNodeMaterial({
      color: '#87ceeb',
      transparent: true,
      opacity: 0.2,
      roughness: 0.04,
      metalness: 0,
    })
    interiorVitrine.userData = { isGlass: true }
    const interiorWgsl = buildDaylightWgsl(interiorVitrine)
    expect(interiorWgsl).not.toContain('smoothstep( 22.0, 38.0,')
  })
})

describe('the room a far pane hints at while it turns to a mirror', () => {
  const clear = () => pane({ color: '#87ceeb', opacity: 0.3, roughness: 0.05, metalness: 0 })
  const smoked = () => pane({ color: '#142232', opacity: 0.45, roughness: 0.08, metalness: 0.2 })
  const frosted = () => pane({ color: '#e8edf0', opacity: 0.35, roughness: 0.6, metalness: 0 })
  const vitrine = () =>
    pane({ color: '#87ceeb', opacity: 0.2, roughness: 0.04, metalness: 0 }, { isGlass: true })
  /** What a shader binds: bind points, textures, samplers, uniform fields, varyings. */
  const bound = (wgsl: string) => ({
    bindings: wgsl.match(/@binding\(/g)?.length ?? 0,
    textures: wgsl.match(/: texture_\w+/g)?.length ?? 0,
    samplers: wgsl.match(/: sampler/g)?.length ?? 0,
    uniforms: new Set(wgsl.match(/nodeUniform\d+/g)).size,
    varyings: wgsl.match(/@location\(/g)?.length ?? 0,
  })
  /** How soon the ray meets a slab: the one term only the cue computes. */
  const SLAB = /max\( abs\( dot\( normalWorld, nodeConst\d+ \) \), 0\.05 \) \) \* 1\.5 \)/
  const colour = (wgsl: string) =>
    wgsl.split('\n').find((line) => line.includes('DiffuseColor = '))!

  test('shades the colour of a smooth pane by a room worked out from the view ray, weighted to nothing at both ends of the 22–38 m transition', () => {
    for (const material of [clear(), smoked()]) {
      const wgsl = buildDaylightWgsl(material)
      // No storey grid on world height: it would cut across real panes.
      expect(wgsl).toMatch(SLAB)
      expect(wgsl).not.toContain('fract(')
      // The pane's own colour (its tint uniform) times the room, never replaced by it. The
      // weight is t(1 - t) of the distance ramp: nothing at 22 m and nearer, nothing at 38 m and
      // beyond; times the outside-camera uniform and the perspective gate: nothing indoors or in
      // an orthographic capture; times uprightness: nothing on a pane that lies flat.
      const ramp = wgsl.match(
        /let (nodeConst\d+) = smoothstep\( 22\.0, 38\.0, nodeConst\d+ \);/,
      )![1]
      const line = colour(wgsl)
      expect(line).toMatch(
        /DiffuseColor = vec4<f32>\( \( mix\( vec3<f32>\( 1\.0, 1\.0, 1\.0 \), .+ \) \* (?:object|render)\.nodeUniform\d+ \), 1\.0 \);/,
      )
      expect(line).toContain(`( ( ( ( ( ${ramp} * ( 1.0 - ${ramp} ) ) * 3.2 ) * render.nodeUniform`)
      expect(line).toMatch(
        /\* render\.nodeUniform\d+ \) \* \( 1\.0 - render\.cameraProjectionMatrix\[ 3u \]\.w \) \) \* (nodeConst\d+|\( 1\.0 - smoothstep\( .+ \) \)) \)/,
      )
      expect(wgsl).toContain('( 1.0 - smoothstep( 0.5, 0.8, abs( normalWorld.y ) ) )')
      expect(line).not.toContain('texture')
    }
  })

  test('costs no sampler, no varying and no program of its own, and reads only the room and furniture tables', () => {
    const smokedPane = smoked()
    const key = smokedPane.customProgramCacheKey()
    const withCue = bound(buildDaylightWgsl(smokedPane))
    expect(smokedPane.customProgramCacheKey()).toBe(key)
    expect(key).toContain('|dl:ocs-r0-m0-e0-w0')
    // A frosted pane shows no room, but reads two room tables to find the window that lights it.
    // A smooth one reads a third: the light of each room's lamps. All three are loaded, never
    // sampled, and `globalSamplers` sets them aside for every opening pane. The furniture behind it
    // is one storage buffer, which takes no texture slot.
    const without = bound(buildDaylightWgsl(frosted()))
    without.bindings += 2
    without.textures += 1
    expect({ ...withCue, uniforms: 0 }).toEqual({ ...without, uniforms: 0 })
    expect(withCue.uniforms).toBeLessThanOrEqual(without.uniforms)
    expect(withCue).toEqual({ bindings: 10, textures: 5, samplers: 2, uniforms: 35, varyings: 4 })
    // The unified room LUT replaces the separate index and level bindings
    // without adding a uniform. Keep an exact census alongside the cue comparison.
    const clearPane = clear()
    const clearBindings = bound(buildDaylightWgsl(clearPane))
    expect(Math.max(withCue.textures, clearBindings.textures)).toBeLessThanOrEqual(16)
    expect(clearBindings).toEqual({
      bindings: 10,
      textures: 5,
      samplers: 2,
      uniforms: 33,
      varyings: 4,
    })
    expect(clearPane.customProgramCacheKey()).toContain('|dl:ods-r0-m0-e0-w0')
  })

  test('leaves frosted panes and interior glass as they were', () => {
    for (const material of [frosted(), vitrine()]) {
      const wgsl = buildDaylightWgsl(material)
      expect(wgsl).not.toMatch(SLAB)
      expect(wgsl).not.toContain('smoothstep( 38.0, 40.0,')
      expect(wgsl).not.toContain('* 3.2 )')
    }
    // A frosted pane keeps its own colour node; interior glass keeps the plain tint.
    expect(colour(buildDaylightWgsl(frosted()))).toMatch(
      /DiffuseColor = vec4<f32>\( object\.nodeUniform\d+, 1\.0 \);/,
    )
  })
})

describe('a polished brass pipe, 24 mm across, in an image 900 pixels high', () => {
  const inputs = { authored: 'float', widened: 'float', turn: 'float', bend: 'float' } as const
  const [added, integrated] = [false, true].map((floor) =>
    cpuNode({ ...inputs, grazing: 'float', metal: 'float' }, (args) =>
      vec3(antialiasedRoughness(args, floor)),
    ),
  )
  /** The pixel `across` radii from the pipe's middle. `relief` is what a normal map adds to `turn`. */
  function pipe(metres: number, { fov = 58.73, authored = 0.1, across = 0, relief = 0 } = {}) {
    const radius = (0.012 * 450) / Math.tan((fov * Math.PI) / 360) / metres
    const [from, to] = [-0.5, 0.5].map((x) => Math.asin(across + x / radius))
    const dx = Math.sin(to!) - Math.sin(from!)
    const dz = Math.cos(to!) - Math.cos(from!)
    const bend = dx * dx + dz * dz
    // What r187's getRoughness hands to the filter.
    const widened = Math.min(1, authored + Math.max(Math.abs(dx), Math.abs(dz)))
    const facing = Math.min(1, Math.max(0, (Math.sqrt(1 - across * across) - 0.08) / 0.4))
    const grazing = 1 - facing * facing * (3 - 2 * facing)
    return { authored, widened, turn: bend + relief, bend, grazing }
  }

  test('stays polished from 1.7 m to 3 m, where the filter alone makes satin of it', () => {
    for (const authored of [0.06, 0.1, 0.14]) {
      const night = pipe(1.7, { fov: 60.1, authored })
      expect(added!({ ...night, metal: 1 })[0]).toBeLessThan(0.185)
      expect(added!({ ...night, metal: 0 })[0]).toBeGreaterThan(0.3)
      for (const metres of [2.8, 3]) {
        const day = pipe(metres, { authored })
        expect(added!({ ...day, metal: 1 })[0]).toBeLessThanOrEqual(0.22)
        expect(integrated!({ ...day, metal: 1 })[0]).toBeLessThanOrEqual(0.22)
        expect(added!({ ...day, metal: 0 })[0]).toBeGreaterThan(0.42)
      }
      // Halfway to its edge too, where the dark walls are mirrored beside the bright ridge.
      const side = pipe(2.8, { authored, across: 0.5 })
      expect(added!({ ...side, metal: 1 })[0]).toBeLessThan(0.23)
    }
  })

  test('gets the whole filter back once it is too thin for its pixels', () => {
    const widths = [3, 4, 5, 6, 7, 8].map((metres) => added!({ ...pipe(metres), metal: 1 })[0]!)
    expect(widths).toEqual([...widths].sort((a, b) => a - b))
    const far = pipe(8.5)
    expect(added!({ ...far, metal: 1 })[0]).toBe(added!({ ...far, metal: 0 })[0]!)
  })

  test('is filtered for its normal map as before, bent or flat', () => {
    const flat = { authored: 0.1, widened: 0.1, turn: 0.1, bend: 0, grazing: 0 }
    expect(added!({ ...flat, metal: 1 })[0]).toBeCloseTo(added!({ ...flat, metal: 0 })[0]!, 12)
    expect(added!({ ...pipe(2.8, { relief: 0.1 }), metal: 1 })[0]).toBeGreaterThan(0.4)
  })

  test('the shader tells its bend from its relief, and spares metal alone', () => {
    const shader = buildDaylightWgsl(new MeshStandardNodeMaterial({ metalness: 1, roughness: 0.1 }))
    const [, bend] = shader.match(/let (\w+) = dpdx\( normalViewGeometry \);/)!
    const [, squared] = shader.match(new RegExp(`let (\\w+) = \\( dot\\( ${bend}, ${bend} \\)`))!
    expect(shader).toContain(`( 1.0 - smoothstep( 0.15, 0.7, ${squared} ) ) * Metalness`)
  })
})

test('the albedo range leaves the F0 of a metal alone', () => {
  const shader = buildDaylightWgsl(new MeshStandardNodeMaterial({ metalness: 1 }))
  const [, remap] = shader.match(/DiffuseColor = (vec4<f32>\( mix\( DiffuseColor\.xyz,.*);/)!
  const [, metalness] = shader.match(/Metalness = (object\.nodeUniform\d+);/)!
  // At full `albedoClamp`, the only uniform left.
  const body = remap!
    .replaceAll(metalness!, 'metal')
    .replace(/render\.nodeUniform\d+/, '1.0')
    .replace(/(vec\d)<f32>/g, '$1f')
  const { ranged } = compileWgsl(
    `fn ranged(DiffuseColor:vec4f, metal:f32) -> vec4f { return ${body}; }`,
  )
  const gold = [0.98, 0.79, 0.45, 1]
  expect(ranged!(gold, 1)).toEqual(gold)
  const paint = ranged!([1, 1, 1, 1], 0) as number[]
  for (const channel of paint.slice(0, 3)) expect(channel).toBeCloseTo(0.78, 6)
})

test('a roughness map with unity gain does not opt a satin surface into matte EON', () => {
  const material = new MeshStandardNodeMaterial({ roughness: 1, metalness: 0 })
  expect(daylightMaterialProgramKey(material)).toContain('-m1-')
  material.roughnessMap = new Texture()
  expect(daylightMaterialProgramKey(material)).toContain('-m0-')
})

test('daylight separates physical lobe programs while retaining shared scalar variants', () => {
  const props = [
    'clearcoat',
    'iridescence',
    'sheen',
    'anisotropy',
    'transmission',
    'dispersion',
  ] as const
  const keys = new Set([daylightMaterialProgramKey(new MeshStandardNodeMaterial())])
  for (const key of props) {
    const m = new MeshPhysicalNodeMaterial({ [key]: 0.4 })
    const first = daylightMaterialProgramKey(m)
    m[key] = 0.9
    expect(daylightMaterialProgramKey(m)).toBe(first)
    keys.add(first)
  }
  expect(keys.size).toBe(props.length + 1)
})

test('mapped brush on a tangent-only mesh guards missing UVs without disabling the coat', () => {
  const geometry = new BoxGeometry()
  geometry.computeTangents()
  geometry.deleteAttribute('uv')
  const brushed = new MeshPhysicalNodeMaterial({
    anisotropy: 0.9,
    anisotropyMap: new Texture(),
    clearcoat: 1,
  })
  const fragment = buildDaylightWgsl(brushed, geometry)
  expect(fragment).toContain('Anisotropy = 0.0;')
  expect(fragment).toContain('clearcoatRadiance')
  expect(brushed.anisotropy).toBe(0.9)
})

function nacre(compressed: boolean) {
  const map = () =>
    compressed
      ? new CompressedTexture([], 4, 4, RGBA_S3TC_DXT5_Format)
      : new DataTexture(new Uint8Array([128, 200, 64, 255]), 1, 1)
  const material = new MeshPhysicalNodeMaterial({
    map: map(),
    normalMap: map(),
    roughnessMap: map(),
    aoMap: map(),
    metalnessMap: map(),
    clearcoat: 1,
    clearcoatMap: map(),
    clearcoatRoughnessMap: map(),
    iridescence: 1,
    iridescenceMap: map(),
    iridescenceThicknessMap: map(),
  })
  applyPomFinish(material, map(), 0.025)
  return material
}

function buildBeauty(
  material: MeshStandardNodeMaterial | MeshStandardMaterial,
  webgl: boolean,
  shadows: number,
  samplerLimit = 16,
  textureLimit = 32,
  tier?: 'micro' | 'furniture',
) {
  installDaylightMaterialHooks()
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
    forceWebGL: webgl,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = (name: string) => name === Compatibility.TEXTURE_COMPARE
  Object.assign(renderer.backend, {
    renderer,
    extensions: { has: () => false, get: () => null },
    ...(webgl
      ? { state: { maxTextures: 16 } }
      : {
          device: {
            limits: {
              maxSampledTexturesPerShaderStage: textureLimit,
              maxSamplersPerShaderStage: samplerLimit,
            },
          },
        }),
  })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFShadowMap
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const cube = Object.assign(new CubeTexture(), { isPMREMTexture: true })
  cube.mipmaps = [
    { width: 256, height: 256 },
    { width: 128, height: 128 },
  ] as CubeTexture[]
  scene.environmentNode = pmremTexture(cube)
  const mesh = new Mesh(new BoxGeometry(), material)
  mesh.receiveShadow = true
  const lights = [new DirectionalLight(), new SpotLight(), new SpotLight(), new SpotLight()]
  for (const [index, light] of lights.entries()) {
    light.castShadow = index < shadows
    Object.assign(light.shadow, { filterNode: contactShadowFilter })
  }
  scene.add(mesh, ...lights)
  const pass = new IndirectAOScenePass('color', scene, camera)
  setDaylightRenderer(renderer, true)
  try {
    pass.contextNode = daylightRoomContext()
    pass.enableIndirectAO(undefined, { frameHistory: true })
    renderer.contextNode = pass.contextNode!
    const lightsNode = new LightsNode().setLights(lights)
    // Exercise Three's real pre-setup key lookup in the renderObject scope.
    let key = ''
    let draw = material
    if (tier) setRingFadeTier(mesh, tier)
    Object.assign(renderer, {
      _handleObjectFunction: (_: Mesh, active: typeof material) => {
        draw = active
        key = active.customProgramCacheKey()
      },
    })
    renderer.renderObject(mesh, scene, camera, mesh.geometry, material, null, lightsNode)
    const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
    builder.material = draw
    builder.context.material = draw
    Object.assign(builder, { camera, scene, lightsNode, environmentNode: scene.environmentNode })
    builder.build()
    expect(builder.material).toBe(tier ? draw : material)
    const fragment = builder.fragmentShader as string
    const textures = webgl
      ? fragment.match(/uniform\s+(?:highp\s+)?[iu]?sampler\w+\s+\w+\s*;/g)
      : fragment.match(/:\s*texture_\w+/g)
    return {
      draw,
      fragment,
      key,
      textures: textures?.length,
      samplers: fragment.match(/:\s*sampler\w*;/g)?.length,
    }
  } finally {
    if (tier) setRingFadeTier(mesh, null)
    setDaylightRenderer(renderer, false)
    mesh.geometry.dispose()
    pass.dispose()
  }
}

test('packed POM shares the height sampler and swizzles all four physical masks on WebGL2', () => {
  const material = nacre(false)
  const result = buildBeauty(material, true, 2)
  expect(result.key).toContain('|ormh|t4')
  expect(result.key).not.toContain('shed')
  expect(result.textures).toBe(12)
  expect(result.fragment.match(/textureGrad\(/g)).toHaveLength(4)
  expect(result.fragment).toMatch(
    /(nodeVar\d+) = textureLod\( (nodeUniform\d+), [^;]+;\s*nodeVar\d+ = \1\.w;/,
  )
  expect(result.fragment).toMatch(/Iridescence = .*\.z \);/)
  expect(result.fragment).toMatch(/IridescenceThickness = mix\( .*\.w \);/)
  expect(material.userData.__pomHeightChannel).toBeUndefined()
  material.dispose()
})

test('compressed texture shedding follows actual shadow pressure without leaking into later builds', () => {
  const material = nacre(true)
  installDaylightMaterialHooks()
  // The first TSL build resolves lazy MaterialReferences in Three's own node key.
  buildBeauty(material, true, 0)
  const key = material.customProgramCacheKey()
  const original = [
    material.clearcoatRoughnessMap,
    material.iridescenceMap,
    material.aoMap,
    material.colorNode,
    material.iridescenceNode,
  ]
  const minimal = buildBeauty(material, true, 0)
  expect(minimal.key).toBe(key)
  expect(minimal.textures).toBe(16)
  const full = buildBeauty(material, true, 2)
  expect(full.textures).toBe(16)
  expect(full.key).toEndWith('|shed:iridescenceMap,clearcoatRoughnessMap')
  expect(full.fragment.match(/textureGrad\(/g)).toHaveLength(7)
  const extra = buildBeauty(material, true, 4)
  expect(extra.textures).toBe(16)
  expect(extra.key).toContain('|shed:metalnessMap,pomHeight,iridescenceMap,clearcoatRoughnessMap')
  expect(extra.fragment).not.toContain('textureGrad(')
  expect(material.customProgramCacheKey()).toBe(key)
  expect(isPomNode(material.colorNode)).toBe(true)
  for (const [i, value] of [
    material.clearcoatRoughnessMap,
    material.iridescenceMap,
    material.aoMap,
    material.colorNode,
    material.iridescenceNode,
  ].entries())
    expect(value).toBe(original[i]!)
  for (const limit of [16, 32]) {
    const gpu = buildBeauty(material, false, 4, limit)
    expect(gpu.key).toBe(key)
    expect(gpu.textures).toBe(21)
    expect(gpu.samplers).toBe(limit === 16 ? 11 : 19)
    expect(gpu.fragment.match(/textureSampleGrad\(/g)).toHaveLength(9)
  }
  material.dispose()
})

test('non-POM physical masks keep every map even when Metal has fewer samplers than textures', () => {
  const material = nacre(true)
  clearPomFinish(material)
  const gpu = buildBeauty(material, false, 4)
  expect(gpu.textures).toBe(20)
  expect(gpu.samplers).toBeLessThanOrEqual(16)
  expect(gpu.fragment).not.toContain('textureSampleGrad(')
  expect(buildBeauty(material, false, 4, 32).samplers).toBe(18)
  material.dispose()
})

test('the 16-texture WebGPU minimum also budgets the SH grid, preserving the original graph', () => {
  const packed = nacre(false)
  const ktx = nacre(true)
  expect(buildBeauty(packed, false, 2, 16, 16).textures).toBe(13)
  const constrained = buildBeauty(ktx, false, 2, 16, 16)
  expect(constrained.textures).toBe(16)
  expect(constrained.key).toEndWith('|shed:pomHeight,iridescenceMap,clearcoatRoughnessMap')
  expect(constrained.fragment).not.toContain('textureSampleGrad(')
  expect(buildBeauty(ktx, false, 4).textures).toBe(21)
  packed.dispose()
  ktx.dispose()
})

test('WebGPU retains separate samplers when physical map addressing differs', () => {
  const material = nacre(true)
  material.clearcoatMap!.wrapS = RepeatWrapping
  const gpu = buildBeauty(material, false, 4)
  expect(gpu.textures).toBe(21)
  expect(gpu.samplers).toBe(12)
  expect(gpu.fragment.match(/textureSampleGrad\(/g)).toHaveLength(9)
  material.dispose()
})

test('one shared PBR material keeps architecture discard-free and both ring draws sampler-neutral', () => {
  for (const material of [
    new MeshStandardMaterial({ map: new Texture() }),
    new MeshStandardNodeMaterial({ map: new Texture() }),
    new MeshPhysicalNodeMaterial({ map: new Texture() }),
  ]) {
    for (const webgl of [true, false]) {
      const build = (tier?: 'micro' | 'furniture') => buildBeauty(material, webgl, 2, 16, 16, tier)
      const version = material.version
      const micro = build('micro')
      const wall = build()
      const chair = build('furniture')
      expect(wall.draw).toBe(material)
      expect(wall.fragment).not.toMatch(/discard|uRing/)
      expect(wall.key).not.toContain('|ring:')
      expect(micro.key).toContain('|ring:micro')
      expect(chair.key).toContain('|ring:furniture')
      expect(micro.draw).not.toBe(chair.draw)
      expect(build('micro').draw).toBe(micro.draw)
      expect(wall.textures).toBeGreaterThan(0)
      for (const prop of [micro, chair]) {
        expect(prop.draw).not.toBe(material)
        expect(prop.fragment).toContain('uRingFadeParams')
        expect(prop.fragment).toContain('discard')
        expect(prop.textures).toBe(wall.textures)
        expect(prop.samplers).toBe(wall.samplers)
      }
      expect(material.version).toBe(version)
      if ('alphaTestNode' in material) expect(material.alphaTestNode).toBeNull()
    }
    material.map!.dispose()
    material.dispose()
  }
})

test('the draw hook rejects glass, alpha graph owners and unkeyed custom programs', () => {
  const custom = new MeshStandardNodeMaterial()
  custom.customProgramCacheKey = () => 'authored'
  for (const material of [
    custom,
    new MeshPhysicalNodeMaterial({ transmission: 1 }),
    new MeshStandardMaterial({ name: 'Glass panel' }),
    new MeshStandardMaterial({ transparent: true }),
    new MeshStandardNodeMaterial({ alphaTest: 0.1 }),
    new MeshStandardNodeMaterial({ userData: { isOpeningGlass: true } }),
  ]) {
    const result = buildBeauty(material, true, 0, 16, 16, 'micro')
    expect(result.draw).toBe(material)
    expect(result.fragment).not.toContain('uRing')
    material.dispose()
  }
})

describe('stained glass', () => {
  const reads = /: (?:sampler|texture_\w+)|textureSample\w*\(/g
  const window = (stained: boolean) => {
    const material = new MeshPhysicalNodeMaterial({
      map: new Texture(),
      roughnessMap: new Texture(),
      thickness: 0.18,
    })
    if (stained) material.userData.isStainedGlass = true
    return material
  }

  test('is lit from behind with no texture read more, in a program of its own', () => {
    const [plain, stained] = [window(false), window(true)].map((m) => buildDaylightWgsl(m))
    expect(stained!.match(reads)!.toSorted()).toEqual(plain!.match(reads)!.toSorted())
    expect(stained).not.toBe(plain)
    expect(window(true).customProgramCacheKey()).toBe(
      `${window(false).customProgramCacheKey()}|stained`,
    )
  })

  test('tells glass from lead by the thickness map that transmission has read already', () => {
    const rose = (stained: boolean) => {
      const material = new MeshPhysicalNodeMaterial({ map: new Texture(), transmission: 0.65 })
      Object.assign(material, { thickness: 0.18, thicknessMap: new Texture() })
      if (!stained) material.userData.isWaterReflector = true
      return buildDaylightWgsl(material)
    }
    const shader = rose(true)
    const [, thin] = shader.match(/let (\w+) = \( Thickness \/ max\(/)!
    expect(shader).toContain(`smoothstep( 0.2, 0.6, ${thin} )`)
    expect(shader.match(/: texture_\w+/g)!.length).toBe(rose(false).match(/: texture_\w+/g)!.length)
  })

  test('keeps what the material sends out itself, and leaves no node on it', () => {
    const material = window(true)
    const own = vec3(0.123, 0, 0)
    material.emissiveNode = own
    expect(buildDaylightWgsl(material)).toContain('0.123')
    expect(material.emissiveNode).toBe(own)
    const plain = window(true)
    buildDaylightWgsl(plain)
    expect(plain.emissiveNode).toBeNull()
  })
})
