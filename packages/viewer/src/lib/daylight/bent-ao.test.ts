// @ts-expect-error — Bun types are not part of the production declaration build.
import { afterEach, describe, expect, test } from 'bun:test'
import { BoxGeometry, Mesh, PerspectiveCamera, Scene, UnsignedByteType, Vector3 } from 'three'
import { context, float, uniform, vec3, vec4 } from 'three/tsl'
import { NodeMaterial, WebGPURenderer } from 'three/webgpu'
import {
  createMagicNoiseTexture,
  normalizeSafeBentWorld,
  safeNormalizeVec3,
  sliceIntegralBentComponents,
  sunContactGateWeight,
} from './bent-ao'
import { readExpAbFlags, setExpAbFlagsForTests } from './exp-ab-flags'
import { IndirectAOScenePass } from './indirect-ao'

afterEach(() => {
  setExpAbFlagsForTests(null)
})

describe('bent-ao and A/B flags', () => {
  test('A/B experiment flags default off and honor test overrides', () => {
    expect(readExpAbFlags()).toEqual({
      visual: false,
      bentNormal: false,
      contactShadows: false,
      perf: false,
      pmremCap: null,
      localShadowCache: false,
    })
    setExpAbFlagsForTests({ visual: true, bentNormal: true, contactShadows: true, pmremCap: 4 })
    expect(readExpAbFlags()).toEqual({
      visual: true,
      bentNormal: true,
      contactShadows: true,
      perf: false,
      pmremCap: 4,
      localShadowCache: false,
    })
  })

  test('sliceIntegralBentComponents matches numerical quadrature and recovers 3D normals', () => {
    const samples: Array<[number, number, number]> = [
      [-Math.PI / 2, Math.PI / 2, 0],
      [-0.4, 1.2, 0.3],
      [-1.3, 0.5, -0.4],
      [-0.8, 0.2, 0.6],
    ]
    for (const [h1, h2, g] of samples) {
      let numT = 0
      let numV = 0
      const steps = 2000
      for (let k = 0; k < steps; k++) {
        const t = h1 + ((k + 0.5) / steps) * (h2 - h1)
        const w = (Math.abs(Math.sin(t)) * Math.cos(t - g) * (h2 - h1)) / steps
        numT += w * Math.sin(t)
        numV += w * Math.cos(t)
      }
      const exact = sliceIntegralBentComponents(h1, h2, g)
      expect(exact.bT).toBeCloseTo(numT, 5)
      expect(exact.bV).toBeCloseTo(numV, 5)
    }

    // Full unoccluded tilted plane normal recovery across azimuthal slices around V=(0,0,1)
    for (const tilt of [0, 0.4, 0.9, 1.2]) {
      const nx = Math.sin(tilt)
      const nz = Math.cos(tilt)
      let bx = 0
      let by = 0
      let bz = 0
      const dirs = 64
      for (let i = 0; i < dirs; i++) {
        const phi = ((i + 0.5) / dirs) * Math.PI
        const t = [-Math.cos(phi), -Math.sin(phi), 0] as const
        const b = [Math.sin(phi), -Math.cos(phi), 0] as const
        const dotNB = nx * b[0] + nz * b[2]
        const px = nx - b[0] * dotNB
        const py = -b[1] * dotNB
        const pz = nz - b[2] * dotNB
        const pLen = Math.hypot(px, py, pz)
        const nSin = (px * t[0] + py * t[1]) / pLen
        const nCos = Math.max(0, Math.min(1, pz / pLen))
        const g = (nSin >= 0 ? 1 : -1) * Math.acos(nCos)
        const hPos = Math.acos(-nSin)
        const hNeg = -Math.acos(nSin)
        const { bT, bV } = sliceIntegralBentComponents(hNeg, hPos, g)
        bx += pLen * bT * t[0]
        by += pLen * bT * t[1]
        bz += pLen * bV
      }
      const len = Math.hypot(bx, by, bz)
      expect(bx / len).toBeCloseTo(nx, 3)
      expect(by / len).toBeCloseTo(0, 3)
      expect(bz / len).toBeCloseTo(nz, 3)
    }

    // Occlusion on +T side bends the normal away toward -T
    const occ = sliceIntegralBentComponents(-Math.PI / 2, 0.1, 0)
    expect(occ.bT).toBeLessThan(-0.2)
    expect(occ.bV).toBeGreaterThan(0)
  })

  test('sunContactGateWeight limits contact shadows to near range and lit slopes', () => {
    expect(sunContactGateWeight(0.05, 1.0)).toBe(0)
    expect(sunContactGateWeight(-0.2, 1.0)).toBe(0)
    expect(sunContactGateWeight(0.8, 4.5)).toBe(0)
    expect(sunContactGateWeight(0.8, 10.0)).toBe(0)
    expect(sunContactGateWeight(0.6, 1.5)).toBe(1)
    expect(sunContactGateWeight(0.1, 3.75)).toBeGreaterThan(0)
    expect(sunContactGateWeight(0.1, 3.75)).toBeLessThan(1)
  })

  test('IndirectAOScenePass exposes bent-normal & sun-contact hooks only when enabled and skips glazing', () => {
    const passDefault = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
    const roomGI = () => null
    passDefault.contextNode = context({ getGI: roomGI })
    passDefault.enableIndirectAO()
    const ctxDefault = passDefault.contextNode!.value as Record<string, unknown>
    expect(ctxDefault.getGI).toBe(roomGI)
    expect(ctxDefault.getBentNormal).toBeUndefined()
    expect(ctxDefault.getSunContact).toBeUndefined()
    passDefault.dispose()

    setExpAbFlagsForTests({ visual: true, bentNormal: true, contactShadows: true })
    const passExp = new IndirectAOScenePass('color', new Scene(), new PerspectiveCamera())
    passExp.contextNode = context({ getGI: roomGI })
    passExp.enableIndirectAO()
    const ctxExp = passExp.contextNode!.value as {
      getGI: unknown
      getBentNormal?: (builder: { material: Record<string, unknown> }) => unknown
      getSunContact?: (toLight: unknown, builder: { material: Record<string, unknown> }) => unknown
    }
    expect(ctxExp.getGI).toBe(roomGI)
    expect(typeof ctxExp.getBentNormal).toBe('function')
    expect(typeof ctxExp.getSunContact).toBe('function')
    expect(ctxExp.getBentNormal!({ material: { transparent: true } })).toBeNull()
    expect(ctxExp.getBentNormal!({ material: { transmission: 0.9 } })).toBeNull()
    expect(ctxExp.getBentNormal!({ material: {} })).toBeTruthy()
    expect(ctxExp.getSunContact!(vec3(0, 1, 0), { material: { transparent: true } })).toBeNull()
    expect(
      ctxExp.getSunContact!(vec3(0, 1, 0), { material: { transmissionNode: float(1) } }),
    ).toBeNull()
    expect(ctxExp.getSunContact!(vec3(0, 1, 0), { material: {} })).toBeTruthy()
    passExp.dispose()
  })

  test('createMagicNoiseTexture uploads Uint8Array RGBA8 bytes matching GTAONode format and zero vectors guard cleanly', () => {
    const tex = createMagicNoiseTexture(4)
    expect(tex.type).toBe(UnsignedByteType)
    expect(tex.image.width).toBe(5)
    expect(tex.image.height).toBe(5)
    expect(tex.image.data).toBeInstanceOf(Uint8Array)
    const data = tex.image.data as Uint8Array
    expect(data.length).toBe(5 * 5 * 4)
    for (let i = 0; i < 25; i++) {
      expect(data[i * 4]!).toBeGreaterThanOrEqual(0)
      expect(data[i * 4]!).toBeLessThanOrEqual(255)
      expect(data[i * 4 + 1]!).toBeGreaterThanOrEqual(0)
      expect(data[i * 4 + 1]!).toBeLessThanOrEqual(255)
      expect(data[i * 4 + 2]!).toBe(127)
      expect(data[i * 4 + 3]!).toBe(255)
    }
    tex.dispose()

    expect(safeNormalizeVec3(vec3(0, 0, 0), vec3(0, 1, 0))).toBeTruthy()
    expect(normalizeSafeBentWorld(vec3(0, 0, 0), vec3(0, 0, 0))).toBeTruthy()

    const renderer = new WebGPURenderer({
      canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
    })
    renderer.hasFeature = () => false
    renderer.hasCompatibility = () => false
    Object.assign(renderer.backend, { renderer })
    Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })

    const compileWgsl = (fragmentNode: ReturnType<typeof vec4>) => {
      const material = new NodeMaterial()
      material.fragmentNode = fragmentNode
      const mesh = new Mesh(new BoxGeometry(), material)
      const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
      builder.camera = new PerspectiveCamera()
      builder.scene = new Scene()
      builder.build()
      material.dispose()
      mesh.geometry.dispose()
      return builder.fragmentShader as string
    }

    const safeNormWgsl = compileWgsl(
      vec4(
        safeNormalizeVec3(
          uniform(new Vector3(0, 0, 0)).setName('zeroIn'),
          uniform(new Vector3(0, 1, 0)).setName('safeFallback'),
        ),
        1,
      ),
    )
    expect(safeNormWgsl).toContain('dot(')
    expect(safeNormWgsl).toContain('max(')
    expect(safeNormWgsl).toContain('sqrt(')
    expect(safeNormWgsl).toContain('if (')
    expect(safeNormWgsl).toContain('else')
    expect(safeNormWgsl).toMatch(/0\.000001|1e-6/)
    expect(safeNormWgsl).not.toMatch(/\bnormalize\s*\(/)

    const safeBentWgsl = compileWgsl(
      vec4(
        normalizeSafeBentWorld(
          uniform(new Vector3(0, 0, 0)).setName('bentIn'),
          uniform(new Vector3(0, 0, 0)).setName('geoIn'),
        ),
        1,
      ),
    )
    expect(safeBentWgsl).toContain('dot(')
    expect(safeBentWgsl).toContain('max(')
    expect(safeBentWgsl).toContain('sqrt(')
    expect(safeBentWgsl).toContain('clamp(')
    expect(safeBentWgsl).toContain('mix(')
    expect(safeBentWgsl).toContain('if (')
    expect(safeBentWgsl).not.toMatch(/\bnormalize\s*\(/)
  })
})
