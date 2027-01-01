import { describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  DirectionalLight,
  LinearFilter,
  Mesh,
  PerspectiveCamera,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  UnsignedByteType,
} from 'three'
import {
  LightsNode,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  WebGPURenderer,
} from 'three/webgpu'
import { lotMaskedMaterial } from './lot-mask'
import { applyTerrainFinish } from './terrain-finish'
import { applyTerrainSlopeRock } from './terrain-slope-material'
import {
  applyTerrainAntiTiling,
  hasTileableTerrainMaps,
  hexLatticeCpu,
  resolveTerrainTileScale,
  unrotateNormalCpu,
  unskewHexVertexCpu,
} from './terrain-tiling'

function makeRepeatTex(repeatX = 1, repeatY = 1): DataTexture {
  const tex = new DataTexture(
    new Uint8Array([128, 128, 255, 255]),
    1,
    1,
    RGBAFormat,
    UnsignedByteType,
  )
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.minFilter = LinearFilter
  tex.magFilter = LinearFilter
  tex.repeat.set(repeatX, repeatY)
  tex.flipY = false
  tex.needsUpdate = true
  return tex
}

function compileFragmentWgsl(mat: MeshStandardNodeMaterial | MeshPhysicalNodeMaterial): string {
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  ;(renderer as unknown as { hasFeature: () => boolean }).hasFeature = () => false
  ;(
    renderer as unknown as { _bindings: { getSharedBindGroup: (g: unknown) => unknown } }
  )._bindings = { getSharedBindGroup: (g) => g }

  const scene = new Scene()
  const light = new DirectionalLight(0xffffff, 1)
  scene.add(light)
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), mat)
  scene.add(mesh)
  const builder = (
    renderer.backend as unknown as { createNodeBuilder: (o: Mesh, r: WebGPURenderer) => any }
  ).createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = scene
  builder.lightsNode = new LightsNode().setLights([light])
  builder.build()
  return builder.fragmentShader as string
}

function assertNoDerivsInIf(frag: string) {
  let depth = 0
  for (const line of frag.split('\n')) {
    if (/\bif\s*\(/.test(line)) depth++
    if (depth > 0) expect(line).not.toMatch(/\b(dpdx|dpdy|fwidth)\b/)
    if (/^\s*\}/.test(line) && depth > 0) depth--
  }
}

describe('terrain-tiling pure helpers', () => {
  test('resolveTerrainTileScale scales repeat relative to 3.6m and clamps to [0.04, 1.5]', () => {
    expect(resolveTerrainTileScale(null)).toEqual([1 / 3.6, 1 / 3.6])
    const tNormal = makeRepeatTex(1.8, 0.9)
    expect(resolveTerrainTileScale(tNormal)).toEqual([1.8 / 3.6, 0.9 / 3.6])
    const tClamped = makeRepeatTex(0.01, 100)
    expect(resolveTerrainTileScale(tClamped)).toEqual([0.04, 1.5])
    tNormal.dispose()
    tClamped.dispose()
  })

  test('unskewHexVertexCpu is the exact inverse of hexLatticeCpu skew on integer lattice vertices', () => {
    for (const [vx, vy] of [
      [0, 0],
      [3, -2],
      [-7, 5],
      [14, 9],
    ] as const) {
      const [u, v] = unskewHexVertexCpu(vx, vy)
      const sx = u - v * 0.577350269
      const sy = v * 1.154700538
      expect(sx).toBeCloseTo(vx, 6)
      expect(sy).toBeCloseTo(vy, 6)
    }
  })

  test('hexLatticeCpu barycentric weights sum to 1 and stay continuous across f.x + f.y = 1', () => {
    const samples: [number, number][] = [
      [0.1, 0.1],
      [1.37, -2.64],
      [12.4999, 7.2001],
      [-50.2, 83.7],
    ]
    for (const [u, v] of samples) {
      const { weights } = hexLatticeCpu(u, v)
      const sum = weights[0] + weights[1] + weights[2]
      expect(sum).toBeCloseTo(1, 6)
      for (const w of weights) {
        expect(w).toBeGreaterThanOrEqual(0)
        expect(w).toBeLessThanOrEqual(1)
      }
    }

    // Check continuity along skewed diagonal where fx + fy transitions across 1.
    const uEdge = 0.6
    const eps = 1e-5
    const vBelow = (0.4 - eps) / 1.154700538
    const vAbove = (0.4 + eps) / 1.154700538
    // Adjust u so sx = u - v*tan30 = 0.6 stays on the diagonal fx + fy = 1.
    const a = hexLatticeCpu(uEdge + vBelow * 0.577350269, vBelow)
    const b = hexLatticeCpu(uEdge + vAbove * 0.577350269, vAbove)
    // Along fx + fy = 1, w1 approaches 0 and the shared edge vertices (v2, v3) match identically.
    expect(a.vertices[1]).toEqual(b.vertices[1])
    expect(a.vertices[2]).toEqual(b.vertices[2])
    expect(a.weights[0]).toBeLessThan(1e-4)
    expect(b.weights[0]).toBeLessThan(1e-4)
    expect(a.weights[1]).toBeCloseTo(b.weights[1], 4)
    expect(a.weights[2]).toBeCloseTo(b.weights[2], 4)
  })

  test('unrotateNormalCpu exactly restores world tangent normal under cell rotation', () => {
    const nx = 0.37
    const ny = -0.61
    for (const angle of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2, 1.234]) {
      const c = Math.cos(angle)
      const s = Math.sin(angle)
      // Simulated sample written in local tile frame rotated by +angle relative to world XY:
      const sampledX = c * nx - s * ny
      const sampledY = s * nx + c * ny
      const [rx, ry] = unrotateNormalCpu(sampledX, sampledY, angle)
      expect(rx).toBeCloseTo(nx, 6)
      expect(ry).toBeCloseTo(ny, 6)
    }
  })

  test('hasTileableTerrainMaps requires RepeatWrapping on at least one map', () => {
    const untextured = new MeshStandardNodeMaterial()
    expect(hasTileableTerrainMaps(untextured)).toBe(false)

    const clamped = makeRepeatTex(1, 1)
    clamped.wrapS = ClampToEdgeWrapping
    clamped.wrapT = ClampToEdgeWrapping
    const clampedMat = new MeshStandardNodeMaterial({ map: clamped })
    expect(hasTileableTerrainMaps(clampedMat)).toBe(false)

    const repeated = makeRepeatTex(1, 1)
    const repMat = new MeshStandardNodeMaterial({ map: repeated })
    expect(hasTileableTerrainMaps(repMat)).toBe(true)

    clamped.dispose()
    repeated.dispose()
    untextured.dispose()
    clampedMat.dispose()
    repMat.dispose()
  })
})

describe('terrain-tiling WGSL compilation & material graph sharing', () => {
  test('applyTerrainFinish + applyTerrainSlopeRock compiles with textureSampleGrad, 3 fwidths, uniform derivs, and cloned sharing', () => {
    const map = makeRepeatTex(1, 1)
    const normalMap = makeRepeatTex(1, 1)
    const roughnessMap = makeRepeatTex(1, 1)
    const aoMap = makeRepeatTex(1, 1)
    const mat = new MeshPhysicalNodeMaterial({
      color: '#ffffff',
      roughness: 0.72,
      map,
      normalMap,
      roughnessMap,
      aoMap,
    })

    applyTerrainFinish(mat, {}, '#313828')
    applyTerrainSlopeRock(mat, { solid: false, rockColor: '#313828' })

    const frag = compileFragmentWgsl(mat)
    expect(frag).toContain('textureSampleGrad')
    expect((frag.match(/\bfwidth\(/g) ?? []).length).toBe(3)
    assertNoDerivsInIf(frag)

    const cloned = mat.clone()
    const masked = lotMaskedMaterial(mat, [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ]) as MeshPhysicalNodeMaterial
    for (const key of ['colorNode', 'normalNode', 'roughnessNode', 'aoNode'] as const) {
      expect(cloned[key]).toBe(mat[key])
      expect(masked[key]).toBe(mat[key])
    }

    cloned.dispose()
    masked.dispose()
    mat.dispose()
    map.dispose()
    normalMap.dispose()
    roughnessMap.dispose()
    aoMap.dispose()
  })

  test('applyTerrainAntiTiling compiles cleanly for flat textured site ground with textureSampleGrad', () => {
    const map = makeRepeatTex(0.8, 0.8)
    const normalMap = makeRepeatTex(0.8, 0.8)
    const mat = new MeshStandardNodeMaterial({
      color: '#d8d4c8',
      roughness: 0.88,
      map,
      normalMap,
    })
    applyTerrainAntiTiling(mat)
    const frag = compileFragmentWgsl(mat)
    expect(frag).toContain('textureSampleGrad')
    assertNoDerivsInIf(frag)

    mat.dispose()
    map.dispose()
    normalMap.dispose()
  })
})
