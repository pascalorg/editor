// @ts-expect-error — Bun types are not part of the production declaration build.
import { afterEach, describe, expect, test } from 'bun:test'
import { BoxGeometry, Mesh, PerspectiveCamera, Scene, UnsignedByteType, Vector3 } from 'three'
import { context, float, uniform, vec3, vec4 } from 'three/tsl'
import { NodeMaterial, WebGPURenderer } from 'three/webgpu'
import { createMagicNoiseTexture, normalizeSafeBentWorld, safeNormalizeVec3 } from './bent-ao'
import { setExpAbFlagsForTests } from './exp-ab-flags'
import { IndirectAOScenePass } from './indirect-ao'

afterEach(() => {
  setExpAbFlagsForTests(null)
})

describe('bent-ao', () => {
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

  test('the magic noise is RGBA8 bytes of unit rotations, as GTAONode reads them', () => {
    const tex = createMagicNoiseTexture(4)
    expect(tex.type).toBe(UnsignedByteType)
    expect(tex.image.width).toBe(5)
    expect(tex.image.height).toBe(5)
    expect(tex.image.data).toBeInstanceOf(Uint8Array)
    const data = tex.image.data as Uint8Array
    expect(data.length).toBe(5 * 5 * 4)
    for (let i = 0; i < 25; i++) {
      expect(Math.hypot(data[i * 4]! / 127.5 - 1, data[i * 4 + 1]! / 127.5 - 1)).toBeCloseTo(1, 1)
      expect(data[i * 4 + 2]!).toBe(127)
      expect(data[i * 4 + 3]!).toBe(255)
    }
    tex.dispose()
  })

  test('a zero vector takes the fallback, with no bare normalize() in the shader', () => {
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
