import { expect, test } from 'bun:test'
import { createTerrainField } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, DirectionalLight, Mesh, PerspectiveCamera, Scene } from 'three'
import { materialColor } from 'three/tsl'
import {
  LightsNode,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
  WebGPURenderer,
} from 'three/webgpu'
import { buildCoastalWaveNodes } from './coastal-water'
import { groundHoleColorNode, setSolidGroundMask } from './ground-hole'
import { lotMaskedMaterial } from './lot-mask'
import { applyTerrainFinish, bakeTerrainZonesTexture } from './terrain-finish'
import { TerrainGroundContext, TerrainGroundSurface } from './terrain-ground-surface'

function graphNodes(root: Node | null) {
  const nodes = new Set<Node>()
  root?.traverse((node) => nodes.add(node))
  return nodes
}

test('lot mask shares the terrain graphs, including normalized band-limited relief and roughness variance', () => {
  const material = new MeshPhysicalNodeMaterial()
  applyTerrainFinish(material, {}, '#a78d65')
  const masked = lotMaskedMaterial(material, [
    [0, 0],
    [4, 0],
    [4, 4],
  ]) as MeshPhysicalNodeMaterial
  expect(masked).toBeInstanceOf(MeshPhysicalNodeMaterial)
  for (const key of [
    'normalNode',
    'roughnessNode',
    'colorNode',
    'diffuseRoughnessNode',
    'specularIntensityNode',
    'aoNode',
  ] as const) {
    expect(material[key]).toBeTruthy()
    expect(masked[key]).toBe(material[key])
  }
  expect(graphNodes(masked.colorNode).has(materialColor)).toBe(true)
  expect(masked.normalNode).toMatchObject({
    method: 'transformDirection',
    aNode: { method: 'normalize' },
  })
  const normals = graphNodes(masked.normalNode)
  const widths = [...normals].filter((n) => 'method' in n && n.method === 'fwidth')
  expect(widths).toHaveLength(3)
  const roughness = graphNodes(masked.roughnessNode)
  expect(widths.every((n) => roughness.has(n))).toBe(true)
  expect(masked.roughnessNode).toMatchObject({ method: 'pow', bNode: { value: 0.25 } })
})

test('only the wet band switches porous ground and stone to low diffuse roughness and strong specular', () => {
  const material = new MeshPhysicalNodeMaterial()
  const water = {
    levelM: 3,
    extent: 'coast',
    color: '#abcdef',
    deepColor: '#234567',
    shoreDirection: 'west',
  } as const
  for (const site of [{}, { water }]) {
    applyTerrainFinish(material, site, '#ae9473')
    const mask =
      'water' in site
        ? {
            method: 'oneMinus',
            aNode: { method: 'smoothstep', aNode: { value: 3 }, bNode: { value: 4.4 } },
          }
        : { value: 0 }
    expect(material.diffuseRoughnessNode).toMatchObject({
      method: 'mix',
      aNode: { value: 0.93 },
      bNode: { value: 0.12 },
      cNode: mask,
    })
    expect(material.specularIntensityNode).toMatchObject({
      method: 'mix',
      aNode: { aNode: { value: 0.29 }, bNode: { value: 0.49 } },
      bNode: { value: 0.98 },
      cNode: mask,
    })
  }
})

function sampleBakedTexel(
  baked: NonNullable<ReturnType<typeof bakeTerrainZonesTexture>>,
  x: number,
  z: number,
): [number, number, number, number] {
  const tex = baked.weightsMap ?? baked.colorAlphaMap!
  const data = tex.image.data as Uint8Array
  const size = tex.image.width
  const u = Math.min(1, Math.max(0, (x - baked.minX) / baked.width))
  const v = Math.min(1, Math.max(0, (z - baked.minZ) / baked.height))
  const i = Math.min(size - 1, Math.max(0, Math.floor(u * size)))
  const j = Math.min(size - 1, Math.max(0, Math.floor(v * size)))
  const o = (j * size + i) * 4
  return [data[o]! / 255, data[o + 1]! / 255, data[o + 2]! / 255, data[o + 3]! / 255]
}

test('bakeTerrainZonesTexture rasterizes circle and polygon SDF weights accurately with zero border bleed', () => {
  const baked = bakeTerrainZonesTexture([
    {
      id: 'moss_circle',
      surface: 'moss',
      softnessM: 1,
      area: { kind: 'circle', x: 0, z: 0, radiusM: 5 },
    },
    {
      id: 'gravel_poly',
      surface: 'gravel',
      softnessM: 0.5,
      area: {
        kind: 'polygon',
        polygon: [
          [2, -4],
          [12, -4],
          [12, 4],
          [2, 4],
        ],
      },
    },
  ])
  expect(baked).not.toBeNull()
  expect(baked!.weightsMap).not.toBeNull()
  expect(baked!.weightsMap!.image.width).toBe(256)
  expect(baked!.weightsMap!.image.height).toBe(256)

  // Deep inside moss circle only (slot 0 = moss, slot 1 = gravel)
  const insideMoss = sampleBakedTexel(baked!, -2, 0)
  expect(insideMoss[0]).toBeGreaterThan(0.95)
  expect(insideMoss[1]).toBe(0)

  // Deep inside gravel polygon (overlaps moss at x=3, z=0 -> gravel wins sequentially)
  const overlap = sampleBakedTexel(baked!, 3, 0)
  expect(overlap[1]).toBeGreaterThan(0.95)
  expect(overlap[0]).toBeLessThan(0.05)

  // Deep inside gravel polygon only
  const insideGravel = sampleBakedTexel(baked!, 8, 0)
  expect(insideGravel[0]).toBe(0)
  expect(insideGravel[1]).toBeGreaterThan(0.95)

  // Border / far outside is strictly zero so ClampToEdge never bleeds
  const outside = sampleBakedTexel(baked!, -100, -100)
  expect(outside).toEqual([0, 0, 0, 0])
  baked!.dispose()
})

test('applyTerrainFinish and ground-hole gate noise in WGSL with uniform derivatives and skipPrepassDetail', () => {
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  ;(renderer as unknown as { hasFeature: () => boolean }).hasFeature = () => false
  ;(
    renderer as unknown as { _bindings: { getSharedBindGroup: (g: unknown) => unknown } }
  )._bindings = { getSharedBindGroup: (g) => g }

  const compile = (mat: MeshPhysicalNodeMaterial | MeshStandardNodeMaterial) => {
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

  const assertNoDerivsInIf = (frag: string) => {
    let depth = 0
    for (const line of frag.split('\n')) {
      if (/\bif\s*\(/.test(line)) depth++
      if (depth > 0) expect(line).not.toMatch(/\b(dpdx|dpdy|fwidth)\b/)
      if (/^\s*\}/.test(line) && depth > 0) depth--
    }
  }

  const mat = new MeshPhysicalNodeMaterial({ color: '#758054', roughness: 0.91 })
  applyTerrainFinish(
    mat,
    {
      terrainZones: [
        { id: 'z1', surface: 'moss', area: { kind: 'circle', x: 0, z: 0, radiusM: 5 } },
      ],
    },
    '#ae9473',
  )
  expect(mat.userData.skipPrepassDetail).toBe(true)
  setSolidGroundMask(mat, true, false)
  mat.colorNode = groundHoleColorNode('#4a5470', mat.colorNode)
  const terrainFrag = compile(mat)
  // Deduplicated fwidth(p.x/y/z) -> exactly 3 fwidth calls, all in uniform control flow.
  expect((terrainFrag.match(/\bfwidth\(/g) ?? []).length).toBe(3)
  assertNoDerivsInIf(terrainFrag)
  // Noise bands gated behind > 0.01 and ground-hole fbm gated behind > 0.001.
  expect(terrainFrag).toContain('> 0.01')
  expect(terrainFrag).toContain('> 0.001')
  mat.dispose()

  const waterMat = new MeshStandardNodeMaterial({
    roughness: 0.19,
    metalness: 0,
    envMapIntensity: 0,
  })
  const waves = buildCoastalWaveNodes()
  waterMat.normalNode = waves.normalNode
  waterMat.roughnessNode = waves.roughnessNode
  const waterFrag = compile(waterMat)
  expect(waterFrag).toContain('> 0.001')
  assertNoDerivsInIf(waterFrag)
  waterMat.dispose()
})

test('TerrainGroundSurface shares lotMaterial/lotVeil across tiles and skips mounting off-lot tiles', async () => {
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  try {
    const lot: [number, number][] = [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ]
    const baseMat = new MeshStandardNodeMaterial({ color: '#6b704e' })
    const baseVeil = new MeshBasicNodeMaterial({ color: '#6b704e', transparent: true })
    const sharedSurface = lotMaskedMaterial(baseMat, lot)
    const sharedVeil = lotMaskedMaterial(baseVeil, lot)
    const buffers = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]),
      normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
      uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
    }
    const presentation = {
      siteId: 'site_shared',
      field: createTerrainField({ cols: 5, rows: 5, spacing: 1 }),
      material: baseMat,
      veil: baseVeil,
      lotMaterial: sharedSurface,
      lotVeil: sharedVeil,
      holes: [],
      cuts: [],
      polygon: lot,
      visible: true,
      showSkirt: false,
      tiles: [],
    }
    const renderer = await create(
      createElement(
        TerrainGroundContext.Provider,
        { value: presentation },
        createElement(TerrainGroundSurface, { buffers, drawn: true }),
        createElement(TerrainGroundSurface, { buffers, drawn: true }),
        createElement(TerrainGroundSurface, { buffers, drawn: false }),
      ),
    )
    const meshes: Mesh[] = []
    renderer.scene.instance.traverse((obj) => {
      if ((obj as Mesh).isMesh) meshes.push(obj as Mesh)
    })
    // 2 drawn tiles × (1 solid + 1 veil) = 4 meshes; 1 off-lot tile mounts 0 meshes.
    expect(meshes).toHaveLength(4)
    const solids = meshes.filter((m) => m.material === sharedSurface)
    const veils = meshes.filter((m) => m.material === sharedVeil)
    expect(solids).toHaveLength(2)
    expect(veils).toHaveLength(2)
    await renderer.unmount()
    sharedSurface.dispose()
    sharedVeil.dispose()
    baseMat.dispose()
    baseVeil.dispose()
  } finally {
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('degenerate polygon zones leave the baked terrain bounds untouched', () => {
  for (const polygon of [
    [],
    [[0, 0]],
    [
      [0, 0],
      [1, 1],
    ],
  ] as [number, number][][]) {
    expect(
      bakeTerrainZonesTexture([
        { id: 'empty', surface: 'moss', softnessM: 1, area: { kind: 'polygon', polygon } },
      ]),
    ).toBeNull()
  }
})

test('scanline weights agree with a per-texel signed distance for concave and degenerate edges', () => {
  const polygon: [number, number][] = [
    [0, 0],
    [6, 0],
    [6, 6],
    [3, 2],
    [3, 2],
    [0, 6],
  ]
  for (const softnessM of [0, 0.6]) {
    const baked = bakeTerrainZonesTexture([
      { id: 'concave', surface: 'earth', softnessM, area: { kind: 'polygon', polygon } },
    ])!
    const { width: size, data } = baked.weightsMap!.image
    const expected = new Uint8Array(size * size)
    for (let j = 0; j < size; j++) {
      const z = baked.minZ + ((j + 0.5) * baked.height) / size
      for (let i = 0; i < size; i++) {
        const x = baked.minX + ((i + 0.5) * baked.width) / size
        let distance = Infinity
        for (const [k, [ax, az]] of polygon.entries()) {
          const [bx, bz] = polygon[(k + 1) % polygon.length]!
          const dx = bx - ax,
            dz = bz - az
          const t = Math.min(
            1,
            Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)),
          )
          distance = Math.min(distance, Math.hypot(x - (ax + dx * t), z - (az + dz * t)))
        }
        const inside = x >= 0 && x <= 6 && z >= 0 && z <= 2 + (4 / 3) * Math.abs(x - 3)
        const t = Math.min(1, Math.max(0, 0.5 + (inside ? -distance : distance) / (2 * softnessM)))
        const weight = softnessM ? 1 - t * t * (3 - 2 * t) : Number(inside || distance === 0)
        expected[j * size + i] = Math.round(255 * weight)
      }
    }
    expect((data as Uint8Array).filter((_, i) => i % 4 === 0)).toEqual(expected)
    baked.dispose()
    polygon.reverse()
  }
})
