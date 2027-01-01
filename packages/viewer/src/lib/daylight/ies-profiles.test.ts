import { expect, test } from 'bun:test'
import {
  LinearFilter,
  Mesh,
  NoColorSpace,
  PerspectiveCamera,
  PlaneGeometry,
  RedFormat,
  Scene,
  UnsignedByteType,
} from 'three'
import { float, int, positionWorld, uniform, vec3, vec4 } from 'three/tsl'
import { MeshBasicNodeMaterial, WebGPURenderer } from 'three/webgpu'
import {
  analyticIesAttenuation,
  candelaToLumens,
  candelaToLux,
  IES_PROFILES,
  type IesProfile,
  iesProfileTexture,
  kelvinToLinearRgb,
  lumensToCandela,
  practicalIrradianceDelta,
  sampleIesAttenuation,
} from './ies-profiles'

function sample(profile: IesProfile, degrees: number) {
  const { data, width } = iesProfileTexture.image
  const x = (degrees * (width - 1)) / 180
  const offset = IES_PROFILES.indexOf(profile) * width
  const a = data![offset + Math.floor(x)]!
  const b = data![offset + Math.ceil(x)]!
  return (a + (b - a) * (x - Math.floor(x))) / 255
}

test('the eight stable rows share one 2 KiB linear R8 image without mip bleed', () => {
  expect(IES_PROFILES).toEqual([
    'recessed_downlight',
    'wall_washer_sconce',
    'crystal_chandelier',
    'narrow_gallery_spot',
    'cove_uplight',
    'pendant_diffuser',
    'bollard_pathway',
    'uniform_reference',
  ])
  const map = iesProfileTexture
  expect([map.image.width, map.image.height, map.image.data?.byteLength]).toEqual([256, 8, 2048])
  expect(map.format).toBe(RedFormat)
  expect(map.type).toBe(UnsignedByteType)
  expect(map.colorSpace).toBe(NoColorSpace)
  expect(map.generateMipmaps).toBe(false)
  expect(map.flipY).toBe(false)
  expect([map.magFilter, map.minFilter]).toEqual([LinearFilter, LinearFilter])
  for (const [i, profile] of IES_PROFILES.entries()) {
    const row = (map.image.data as Uint8Array).subarray(i * 256, (i + 1) * 256)
    expect(Math.max(...row)).toBe(255)
    if (profile === 'uniform_reference') expect(Math.min(...row)).toBe(255)
  }
})

test('wall scallops, gallery FWHM, chandelier rings and louver cutoffs survive quantization', () => {
  expect(sample('wall_washer_sconce', 0)).toBe(1)
  expect(sample('wall_washer_sconce', 180)).toBeCloseTo(0.86, 2)
  expect(sample('wall_washer_sconce', 90)).toBe(0)
  expect(sample('narrow_gallery_spot', 9)).toBeCloseTo(0.5, 2)
  expect(sample('narrow_gallery_spot', 18)).toBe(0)
  expect(sample('recessed_downlight', 29)).toBeGreaterThan(0.39)
  expect(sample('recessed_downlight', 40)).toBe(0)
  expect(sample('crystal_chandelier', 23)).toBeGreaterThan(sample('crystal_chandelier', 19))
  expect(sample('crystal_chandelier', 37)).toBeGreaterThan(sample('crystal_chandelier', 30))
  expect(sample('crystal_chandelier', 80)).toBeGreaterThan(0.15)
  expect(sample('cove_uplight', 108)).toBe(1)
  expect(sample('cove_uplight', 128)).toBeGreaterThan(sample('cove_uplight', 88))
  expect(sample('pendant_diffuser', 8)).toBe(1)
  expect(sample('pendant_diffuser', 80)).toBeCloseTo(0.32, 2)
  expect(sample('bollard_pathway', 67)).toBe(1)
  expect(sample('bollard_pathway', 90)).toBe(0)
})

test('800 lm survives angular redistribution, including the back hemisphere', () => {
  expect(lumensToCandela(4 * Math.PI)).toBeCloseTo(1, 10)
  expect(candelaToLumens(1)).toBeCloseTo(4 * Math.PI, 10)
  for (const name of IES_PROFILES) {
    const peak = lumensToCandela(800, name)
    let flux = 0
    const n = 18000
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n
      flux += peak * sample(name, t * 180) * Math.sin(t * Math.PI) * ((2 * Math.PI ** 2) / n)
    }
    expect(flux).toBeCloseTo(800, 2)
    expect(candelaToLumens(peak, name)).toBeCloseTo(800, 8)
  }
})

test('lux uses incident cosine and inverse square before Lambertian shading', () => {
  expect(candelaToLux(400, 2)).toBe(100)
  expect(candelaToLux(400, 4, 0.5)).toBe(12.5)
  expect(candelaToLux(400, 2, -1)).toBe(0)
  expect(candelaToLux(-1, 2)).toBe(0)
  expect(() => candelaToLux(100, 0)).toThrow(RangeError)
})

test('Planck spectra in linear sRGB preserve photometric luminance across the lighting range', () => {
  // 1 nm CIE 1931 integration, clipping negative blue at 1800 K.
  for (const [k, r, g, b] of [
    [1800, 2.77148, 0.57436, 0],
    [2450, 2.10476, 0.75976, 0.12673],
    [2700, 1.93519, 0.80359, 0.19181],
    [3000, 1.771, 0.8443, 0.27208],
    [5500, 1.14445, 0.97096, 0.86227],
    [6500, 1.04339, 0.98357, 1.03497],
    [9000, 0.9044, 0.9938, 1.34291],
  ] as const) {
    const color = kelvinToLinearRgb(k)
    expect(Math.abs(color.r - r)).toBeLessThan(0.001)
    expect(Math.abs(color.g - g)).toBeLessThan(0.001)
    expect(Math.abs(color.b - b)).toBeLessThan(0.001)
    expect(color.r * 0.2126 + color.g * 0.7152 + color.b * 0.0722).toBeCloseTo(1, 10)
  }
  expect(kelvinToLinearRgb(-1)).toEqual(kelvinToLinearRgb(1800))
  expect(kelvinToLinearRgb(11000)).toEqual(kelvinToLinearRgb(9000))
  expect(kelvinToLinearRgb(Number.NaN)).toEqual(kelvinToLinearRgb(6500))
})

function fragmentShader(webgl: boolean, analytic: boolean) {
  const renderer = new WebGPURenderer({
    forceWebGL: webgl,
    canvas: { width: 1, height: 1, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, { renderer, extensions: { has: () => false, get: () => null } })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new MeshBasicNodeMaterial()
  const L = positionWorld.normalize()
  const forward = vec3(0, -1, 0)
  const a = analytic
    ? analyticIesAttenuation('wall_washer_sconce', L, forward)
    : sampleIesAttenuation(uniform(1), L, forward)
  const b = analytic
    ? analyticIesAttenuation('crystal_chandelier', L, forward)
    : sampleIesAttenuation(int(2), L, forward)
  material.fragmentNode = vec4(a, b, 0, 1)
  const mesh = new Mesh(new PlaneGeometry(), material)
  // The shipped r187 Backend declarations omit the builder factory.
  const backend = renderer.backend as typeof renderer.backend & {
    createNodeBuilder(
      object: Mesh,
      renderer: WebGPURenderer,
    ): {
      scene: Scene
      camera: PerspectiveCamera
      build(): void
      fragmentShader: string
    }
  }
  const builder = backend.createNodeBuilder(mesh, renderer)
  builder.scene = new Scene()
  builder.camera = new PerspectiveCamera()
  builder.build()
  mesh.geometry.dispose()
  material.dispose()
  return builder.fragmentShader
}

test('two profiles compile with one shared binding and explicit LOD, analytic with none', () => {
  for (const webgl of [true, false]) {
    const binding = webgl ? /uniform\s+(?:highp\s+)?sampler2D\s/g : /:\s*texture_2d</g
    const shader = fragmentShader(webgl, false)
    expect(shader.match(binding)).toHaveLength(1)
    if (!webgl) expect(shader.match(/:\s*sampler\b/g)).toHaveLength(1)
    expect(shader.match(webgl ? /textureLod\(/g : /textureSampleLevel\(/g)).toHaveLength(2)
    expect(fragmentShader(webgl, true)).not.toMatch(binding)
  }
})

test('practicalIrradianceDelta binds iesProfiles on Three renderGroup once per renderer', () => {
  const seenGroups: (string | null | undefined)[] = []
  const renderer = new WebGPURenderer({
    forceWebGL: false,
    canvas: { width: 1, height: 1, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => false
  Object.assign(renderer.backend, { renderer, extensions: { has: () => false, get: () => null } })
  Object.assign(renderer, {
    _bindings: {
      getSharedBindGroup: (group: { name?: string | null }) => {
        seenGroups.push(group?.name)
        return group
      },
    },
  })
  const rooms = {
    rooms: [],
    lampMaxE: 1,
    lampGain: float(1),
    lampView: float(1),
    map: {
      lut: { roomTexel: () => vec4(0) },
      levelTexel1: () => vec4(0),
    },
  } as unknown as Parameters<typeof practicalIrradianceDelta>[0]

  const shaders: string[] = []
  for (let i = 0; i < 2; i++) {
    const material = new MeshBasicNodeMaterial()
    material.fragmentNode = vec4(practicalIrradianceDelta(rooms, renderer, int(0), false), 1)
    const mesh = new Mesh(new PlaneGeometry(), material)
    const backend = renderer.backend as typeof renderer.backend & {
      createNodeBuilder(
        object: Mesh,
        renderer: WebGPURenderer,
      ): {
        scene: Scene
        camera: PerspectiveCamera
        build(): void
        fragmentShader: string
      }
    }
    const builder = backend.createNodeBuilder(mesh, renderer)
    builder.scene = new Scene()
    builder.camera = new PerspectiveCamera()
    builder.build()
    shaders.push(builder.fragmentShader)
    mesh.geometry.dispose()
    material.dispose()
  }

  expect(seenGroups).toContain('render')
  expect(shaders[0]).toContain('iesProfiles')
  expect(shaders[1]).toContain('iesProfiles')
})
