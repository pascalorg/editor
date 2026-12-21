import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  createSceneApi,
  createTerrainField,
  encodeTerrainField,
  FLAT_GROUND,
  type GeometryContext,
  HEDGE_EMBED,
  HEDGE_FOLIAGE,
  HEDGE_LIMITS,
  HEDGE_PLANTS,
  HEDGE_SPECIES,
  HEDGE_TRUNK_SIDES,
  HEDGE_TRUNK_TRIANGLES,
  HEDGE_TRUNK_VERTICES,
  HedgeNode,
  hedgeCentreline,
  hedgeSeasonLeafColor,
  LevelNode,
  SITE_GROUND_DEPENDENCY_TYPES,
  SiteNode,
  SlabNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { Mesh, PerspectiveCamera, Scene } from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { siteKindsOnChangedGround } from '../shared/site-ground-invalidation'
import { hedgeDefinition } from './definition'
import { extendedHedge, nearestHedgeEnd } from './draft'
import { buildHedgeFloorplan } from './floorplan'
import { hedgeFloorplanMoveTarget } from './floorplan-move'
import { buildHedgeGeometry } from './geometry'
import { clearHedgeProbes, hedgeGeometryKey } from './ground-probe'
import { buildHedgeArrays, buildHedgeArraysOn, hedgeArrayTransfers } from './hedge-arrays'
import { buildHedge, HEDGE_ATLAS_INSET } from './hedge-mesh'
import { HEDGE_LEAF_ATLAS_WEBP } from './leaf-atlas-data'
import { hedgeCardMaterial, hedgeMaterial } from './material'
import { hedgeParametrics } from './parametrics'
import { placeHedge } from './placement'

const hedgesOnChangedGround = (nodes: Record<string, AnyNode>, previous: Map<string, unknown[]>) =>
  siteKindsOnChangedGround(nodes, previous, 'hedge', SITE_GROUND_DEPENDENCY_TYPES)

const lot = {
  type: 'polygon' as const,
  points: [
    [-20, -20],
    [20, -20],
    [20, 20],
    [-20, 20],
  ] as [number, number][],
}
const site = SiteNode.parse({ id: 'site_garden', polygon: lot })
const line: [number, number][] = [
  [0, 0],
  [8, 0],
]
const hedge = (extra: Partial<HedgeNode> = {}) =>
  HedgeNode.parse({ id: 'hedge_test', parentId: site.id, path: line, seed: 5, ...extra })
const context = { parent: site } as unknown as GeometryContext

const meshesOf = (node: HedgeNode, ctx = context) =>
  buildHedgeGeometry(node, ctx).children.filter((child): child is Mesh => child instanceof Mesh)

describe('a hedge’s meshes', () => {
  test('are plain geometry with vertex colours: three vertex buffers, one material, no texture', () => {
    const meshes = meshesOf(
      hedge({
        path: [
          [0, 0],
          [30, 0],
        ],
      }),
    )

    expect(meshes.length).toBeGreaterThan(2)
    for (const mesh of meshes) {
      expect(Object.keys(mesh.geometry.attributes).sort()).toEqual(['color', 'normal', 'position'])
      expect(mesh.geometry.getIndex()).not.toBeNull()
      expect(mesh.material).toBe(hedgeMaterial())
      expect(mesh.castShadow).toBe(true)
      expect(mesh.receiveShadow).toBe(true)
      expect(mesh.geometry.boundingSphere).not.toBeNull()
    }
    const material = hedgeMaterial()
    expect(material.vertexColors).toBe(true)
    expect(material.map).toBeNull()
    expect(material.normalMap).toBeNull()
    expect(material.colorNode).toBeNull()
  })

  test('stilts and edging left off build the hedge as before, whatever their other numbers', () => {
    const plain = buildHedge(hedge(), FLAT_GROUND).meshes
    const off = buildHedge(
      hedge({ trunkHeight: 3, trunkSpacing: 0.7, edgingWidth: 1, edgingOffset: 0.5 }),
      FLAT_GROUND,
    ).meshes
    expect(off.length).toBe(plain.length)
    off.forEach((mesh, index) => {
      expect(mesh.position).toEqual(plain[index]?.position as Float32Array)
      expect(mesh.color).toEqual(plain[index]?.color as Float32Array)
      expect(mesh.index).toEqual(plain[index]?.index as Uint16Array)
    })
  })

  test("a hedge's own leaf lean turns its sprigs up or down; left out, its plant's own builds the same", () => {
    const beech = { ...HEDGE_SPECIES.beech, species: 'beech' as const }
    /** The mean rise from a card's stalk to its tip, over its length. */
    const rising = (meshes: ReturnType<typeof buildHedge>['meshes']) => {
      let [sum, count] = [0, 0]
      for (const mesh of meshes)
        for (let t = mesh.bodyIndexCount; t + 5 < mesh.index.length; t += 6) {
          const at = (k: number, axis: number) =>
            mesh.position[(mesh.index[t + k] as number) * 3 + axis] as number
          const way = [0, 1, 2].map((a) => (at(2, a) + at(5, a) - at(0, a) - at(1, a)) / 2)
          sum += (way[1] as number) / Math.hypot(...way)
          count++
        }
      return sum / count
    }
    const own = buildHedge(hedge(beech), FLAT_GROUND).meshes
    const same = buildHedge(
      hedge({ ...beech, leafTilt: HEDGE_FOLIAGE.beech.tilt, leafLean: HEDGE_FOLIAGE.beech.lean }),
      FLAT_GROUND,
    ).meshes
    same.forEach((mesh, index) => {
      expect(mesh.position).toEqual(own[index]?.position as Float32Array)
    })
    const up = rising(buildHedge(hedge({ ...beech, leafLean: 2 }), FLAT_GROUND).meshes)
    const down = rising(buildHedge(hedge({ ...beech, leafLean: -1 }), FLAT_GROUND).meshes)
    expect(up).toBeGreaterThan(rising(own) + 0.2)
    expect(down).toBeLessThan(rising(own))
  })

  test('each plant grows its sprays as cards from its own tile, all counted; default is plain foliage', () => {
    const plain = buildHedge(hedge(), FLAT_GROUND).meshes
    const none = buildHedge(hedge({ species: 'default' }), FLAT_GROUND).meshes
    expect(none.length).toBe(plain.length)
    none.forEach((mesh, index) => {
      expect(mesh.position).toEqual(plain[index]?.position as Float32Array)
      expect(mesh.color).toEqual(plain[index]?.color as Float32Array)
      expect(mesh.roughness).toBeUndefined()
      expect(mesh.uv).toBeUndefined()
    })
    /** The mean upward lean of the leaves' normals: level sprays face the sky. */
    const skyward = (meshes: typeof plain) => {
      let [sum, count] = [0, 0]
      for (const mesh of meshes)
        for (let t = mesh.bodyIndexCount; t < mesh.index.length; t++) {
          sum += mesh.normal[(mesh.index[t] as number) * 3 + 1] as number
          count++
        }
      return sum / count
    }
    for (const plant of HEDGE_PLANTS) {
      if (plant === 'default') continue
      const { plan, meshes } = buildHedge(
        hedge({ ...HEDGE_SPECIES[plant], species: plant }),
        FLAT_GROUND,
      )
      let [triangles, vertices] = [0, 0]
      for (const mesh of meshes) {
        triangles += mesh.index.length / 3
        vertices += mesh.position.length / 3
        expect(mesh.position.every(Number.isFinite)).toBe(true)
        expect(mesh.roughness).toBe(HEDGE_FOLIAGE[plant].roughness)
        // Every card reads its plant's tile of the atlas, kept clear of the tile's edge so a far
        // card's mip levels never blend in the next plant.
        const uv = mesh.uv as Float32Array
        expect(uv.length).toBe((mesh.position.length / 3) * 2)
        const tile = HEDGE_PLANTS.indexOf(plant) - 1
        const [u0, v0] = [(tile % 4) / 4, Math.floor(tile / 4) / 2]
        for (let t = mesh.bodyIndexCount; t < mesh.index.length; t++) {
          const k = mesh.index[t] as number
          const [u, v] = [uv[k * 2] as number, uv[k * 2 + 1] as number]
          const [du, dv] = [HEDGE_ATLAS_INSET / 4 - 1e-6, HEDGE_ATLAS_INSET / 2 - 1e-6]
          expect(u >= u0 + du && u <= u0 + 0.25 - du).toBe(true)
          expect(v >= v0 + dv && v <= v0 + 0.5 - dv).toBe(true)
        }
      }
      expect(triangles).toBe(plan.estimate.triangles)
      expect(vertices).toBe(plan.estimate.vertices)
    }
    const beech = { ...HEDGE_SPECIES.beech, species: 'beech' as const }
    expect(skyward(buildHedge(hedge(beech), FLAT_GROUND).meshes)).toBeGreaterThan(
      skyward(buildHedge(hedge({ ...beech, species: 'default' }), FLAT_GROUND).meshes) + 0.1,
    )
    // The body keeps the plain foliage material; the cards take the glossy laurel's, cut out.
    const [laurel] = meshesOf(hedge({ ...HEDGE_SPECIES.laurel, species: 'laurel' }))
    const card = hedgeCardMaterial(HEDGE_FOLIAGE.laurel.roughness)
    expect(laurel?.material).toEqual([hedgeMaterial(), card])
    expect(laurel?.geometry.groups.map((group) => group.materialIndex)).toEqual([0, 1])
    expect(card.alphaTest).toBeGreaterThan(0)
    expect(card.roughness).toBeLessThan(hedgeMaterial().roughness)
  })

  test('a season sets the leaf colour and weather is drawn, never grown', () => {
    // Every plant's summer colour is its usual one; beech and hornbeam turn warm in autumn.
    for (const plant of HEDGE_PLANTS)
      expect(hedgeSeasonLeafColor(plant, 'summer')).toBe(
        plant === 'default'
          ? HedgeNode.parse({ id: 'hedge_x', path: line }).leafColor
          : HEDGE_SPECIES[plant].leafColor,
      )
    const warmth = (hex: string) =>
      Number.parseInt(hex.slice(1, 3), 16) / Number.parseInt(hex.slice(3, 5), 16)
    for (const plant of ['beech', 'hornbeam'] as const)
      expect(warmth(hedgeSeasonLeafColor(plant, 'autumn'))).toBeGreaterThan(
        warmth(hedgeSeasonLeafColor(plant, 'summer')) * 1.4,
      )
    // Rain and snow keep the dry meshes and take their own shared materials.
    const laurel = { ...HEDGE_SPECIES.laurel, species: 'laurel' as const }
    const [dry] = meshesOf(hedge(laurel))
    for (const weather of ['rain', 'snow'] as const) {
      const [wet] = meshesOf(hedge({ ...laurel, weather }))
      expect(wet?.geometry.getAttribute('position').array).toEqual(
        dry?.geometry.getAttribute('position').array as Float32Array,
      )
      const roughness = HEDGE_FOLIAGE.laurel.roughness
      expect(wet?.material).toEqual([
        hedgeMaterial(undefined, weather),
        hedgeCardMaterial(roughness, weather),
      ])
      expect(hedgeCardMaterial(roughness, weather)).not.toBe(hedgeCardMaterial(roughness))
      expect(hedgeCardMaterial(roughness, weather).colorNode).toBeTruthy()
      // Its colour node holds the vertex colour; the material does not multiply it in twice.
      expect(hedgeCardMaterial(roughness, weather).vertexColors).toBe(false)
    }
    expect(hedgeMaterial().colorNode).toBeFalsy()
  })

  test('the leaf atlas is a WebP of four tiles across, colour over cut-out', () => {
    const bytes = Uint8Array.from(atob(HEDGE_LEAF_ATLAS_WEBP), (c) => c.charCodeAt(0))
    const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4))
    expect([tag(0), tag(8), tag(12)]).toEqual(['RIFF', 'WEBP', 'VP8 '])
    // A lossy frame's size follows its start code, 14 bits each.
    expect([bytes[23], bytes[24], bytes[25]]).toEqual([0x9d, 0x01, 0x2a])
    const width = ((bytes[26] as number) | ((bytes[27] as number) << 8)) & 0x3fff
    const height = ((bytes[28] as number) | ((bytes[29] as number) << 8)) & 0x3fff
    expect([width, height]).toEqual([1024, 1024])
  })

  test('on stilts the leafy part stands on bare trunks, one a spacing, closed underneath', () => {
    const lift = 1.5
    const { meshes } = buildHedge(
      hedge({ stilts: true, trunkHeight: lift, trunkSpacing: 2 }),
      FLAT_GROUND,
      { bodyOnly: true },
    )
    let [trunkFeet, underside] = [0, 0]
    for (const mesh of meshes) {
      const p = mesh.position
      for (let v = 1; v < p.length; v += 3)
        if (Math.abs((p[v] as number) + HEDGE_EMBED) < 1e-4) trunkFeet++
      for (let t = 0; t < mesh.bodyIndexCount; t += 3) {
        const [a, b, c] = [mesh.index[t], mesh.index[t + 1], mesh.index[t + 2]] as number[]
        const y = (v: number) => p[(v as number) * 3 + 1] as number
        if (![a, b, c].every((v) => Math.abs(y(v as number) - lift) < 1e-4)) continue
        underside++
        const at = (v: number, axis: number) => p[(v as number) * 3 + axis] as number
        const [ux, uz] = [
          at(b as number, 0) - at(a as number, 0),
          at(b as number, 2) - at(a as number, 2),
        ]
        const [vx, vz] = [
          at(c as number, 0) - at(a as number, 0),
          at(c as number, 2) - at(a as number, 2),
        ]
        // Facing down: seen from below it is wound counter-clockwise.
        expect(uz * vx - ux * vz).toBeLessThan(0)
      }
    }
    // An 8 m hedge, a trunk every 2 m: four, each with a ring round its foot under the ground, its
    // seam point twice so the bark wraps round it.
    expect(trunkFeet).toBe(4 * (HEDGE_TRUNK_SIDES + 1))
    expect(underside).toBeGreaterThan(20)
    // The trunks are a mesh of their own, in bark; the body stops at the underside.
    const trunks = meshes.filter((mesh) => mesh.bark)
    expect(trunks.length).toBe(1)
    const bark = trunks[0] as (typeof meshes)[number]
    expect(bark.position.length / 3).toBe(4 * HEDGE_TRUNK_VERTICES)
    expect(bark.index.length).toBe(4 * HEDGE_TRUNK_TRIANGLES * 3)
    expect(bark.uv?.length).toBe((bark.position.length / 3) * 2)
    // The bark repeats mirrored: round every trunk and limb it spans an even number of tiles, so
    // the last side meets the first on the same edge of the picture, with no seam.
    const uvs = bark.uv as Float32Array
    const count = uvs.length / 2
    for (let k = 1; k <= count; k++) {
      // The vertex closing a ring: the next starts again at 0, or the mesh ends.
      if (k < count && (uvs[k * 2] as number) !== 0) continue
      const u = uvs[(k - 1) * 2] as number
      expect(u).toBeGreaterThan(0)
      expect(u % 2).toBe(0)
    }
    for (const mesh of meshes) {
      if (mesh.bark) continue
      const p = mesh.position
      for (let v = 1; v < p.length; v += 3) expect(p[v] as number).toBeGreaterThan(lift - 0.01)
    }
    // Every trunk face looks out from its own trunk or limb: its normal leans away from the centre
    // of the triangle's ring, so none of the bark is seen from inside.
    const [p, n] = [bark.position, bark.normal]
    for (let t = 0; t < bark.index.length; t += 3) {
      const [a, b, c] = [bark.index[t], bark.index[t + 1], bark.index[t + 2]] as number[]
      const e1 = [0, 1, 2].map(
        (k) => (p[(b as number) * 3 + k] as number) - (p[(a as number) * 3 + k] as number),
      )
      const e2 = [0, 1, 2].map(
        (k) => (p[(c as number) * 3 + k] as number) - (p[(a as number) * 3 + k] as number),
      )
      const face = [
        (e1[1] as number) * (e2[2] as number) - (e1[2] as number) * (e2[1] as number),
        (e1[2] as number) * (e2[0] as number) - (e1[0] as number) * (e2[2] as number),
        (e1[0] as number) * (e2[1] as number) - (e1[1] as number) * (e2[0] as number),
      ]
      const normal = [0, 1, 2].map((k) => n[(a as number) * 3 + k] as number)
      expect(face.reduce((sum, f, k) => sum + f * (normal[k] as number), 0)).toBeGreaterThan(0)
    }
  })

  test('each edging rings the hedge in its band, faces out, and is counted in its triangles', () => {
    const plain = buildHedge(hedge(), FLAT_GROUND).meshes.length
    const [half, offset, band] = [0.35, 0.2, 0.3]
    for (const edging of ['stone', 'brick', 'gravel', 'mulch'] as const) {
      const node = hedge({ edging, edgingOffset: offset, edgingWidth: band })
      const { meshes } = buildHedge(node, FLAT_GROUND)
      const edges = meshes.slice(plain)
      expect(edges.length).toBe(1)
      for (const mesh of edges) {
        const [p, n] = [mesh.position, mesh.normal]
        expect(mesh.bodyIndexCount).toBe(mesh.index.length)
        for (let v = 0; v < p.length; v += 3) {
          const [x, z] = [p[v] as number, p[v + 2] as number]
          // How far from the centreline, from 0 to 8 along x. Past its ends the band rounds the
          // tip in half an ellipse, reaching only its offset and width beyond it.
          const dx = x < 0 ? x : x > 8 ? x - 8 : 0
          const ellipse = (along: number, across: number) =>
            Math.sqrt((dx / along) ** 2 + (z / across) ** 2)
          expect(ellipse(offset, half + offset)).toBeGreaterThan(0.95)
          expect(ellipse(offset + band, half + offset + band)).toBeLessThan(1.05)
        }
        for (let t = 0; t < mesh.index.length; t += 3) {
          const [a, b, c] = [mesh.index[t], mesh.index[t + 1], mesh.index[t + 2]] as number[]
          const at = (i: number, axis: number) => p[(i as number) * 3 + axis] as number
          const u = [0, 1, 2].map((axis) => at(b as number, axis) - at(a as number, axis))
          const w = [0, 1, 2].map((axis) => at(c as number, axis) - at(a as number, axis))
          const cross = [
            (u[1] as number) * (w[2] as number) - (u[2] as number) * (w[1] as number),
            (u[2] as number) * (w[0] as number) - (u[0] as number) * (w[2] as number),
            (u[0] as number) * (w[1] as number) - (u[1] as number) * (w[0] as number),
          ]
          const facing =
            (cross[0] as number) * (n[(a as number) * 3] as number) +
            (cross[1] as number) * (n[(a as number) * 3 + 1] as number) +
            (cross[2] as number) * (n[(a as number) * 3 + 2] as number)
          expect(facing).toBeGreaterThanOrEqual(0)
        }
      }
      const group = buildHedgeGeometry(node, context)
      const drawn = group.children.reduce(
        (sum, child) => sum + ((child as Mesh).geometry.getIndex()?.count ?? 0) / 3,
        0,
      )
      expect(group.userData.hedge.triangles).toBe(drawn)
    }
    // A ring hedge has a band on each side.
    const ring = hedge({
      path: [
        [0, 0],
        [6, 0],
        [6, 6],
        [0, 6],
      ],
      closed: true,
      edging: 'gravel',
    })
    const ringPlain = buildHedge({ ...ring, edging: 'none' }, FLAT_GROUND).meshes.length
    expect(buildHedge(ring, FLAT_GROUND).meshes.length - ringPlain).toBe(2)
  })

  test('an edging rounds the ends at an opening without closing it', () => {
    const plain = buildHedge(hedge({ gaps: [{ at: 4, width: 1.2 }] }), FLAT_GROUND).meshes.length
    const node = hedge({
      edging: 'stone',
      edgingOffset: 0.2,
      edgingWidth: 0.3,
      gaps: [{ at: 4, width: 1.2 }],
    })
    const edges = buildHedge(node, FLAT_GROUND).meshes.slice(plain)
    expect(edges.length).toBeGreaterThan(0)
    for (const { position } of edges)
      for (let v = 0; v < position.length; v += 3) {
        const x = position[v] as number
        // Each run stops at 3.4 or 4.6 and its band reaches 0.5 past that.
        expect(x < 3.92 || x > 4.08).toBe(true)
      }
  })

  test('drawn on before its start, a curved hedge keeps its openings where they were', () => {
    const node = hedge({
      path: [
        [0, 0],
        [4, 1],
        [8, 0],
      ],
      curve: true,
      gaps: [{ at: 6, width: 1 }],
    })
    const drawn: [number, number][] = [
      [0, 0],
      [-2, 1.5],
      [-4, 0],
    ]
    const data = extendedHedge(node, { id: node.id, atStart: true }, drawn)
    const pointAt = (path: [number, number][], at: number) => {
      const { points } = hedgeCentreline({ ...node, path })
      let left = at
      for (let i = 1; i < points.length; i++) {
        const [a, b] = [points[i - 1]!, points[i]!]
        const d = Math.hypot(b[0] - a[0], b[1] - a[1])
        if (left <= d) return [a[0] + ((b[0] - a[0]) * left) / d, a[1] + ((b[1] - a[1]) * left) / d]
        left -= d
      }
      return points.at(-1)!
    }
    const before = pointAt(node.path as [number, number][], 6)
    const after = pointAt(data.path, data.gaps![0]!.at)
    expect(Math.hypot(after[0]! - before[0]!, after[1]! - before[1]!)).toBeLessThan(0.05)
  })

  test('on stilts with an edging, it says how many triangles it holds', () => {
    const group = buildHedgeGeometry(
      hedge({ stilts: true, edging: 'stone', clip: 0.3, trunkSpacing: 0.9 }),
      context,
    )
    const drawn = group.children.reduce(
      (sum, child) => sum + ((child as Mesh).geometry.getIndex()?.count ?? 0) / 3,
      0,
    )
    expect(group.userData.hedge.triangles).toBe(drawn)
  })

  test('colour variation changes the colour plant by plant, and not the form', () => {
    const long: [number, number][] = [
      [0, 0],
      [20, 0],
    ]
    const even = meshesOf(hedge({ path: long }))
    const varied = meshesOf(hedge({ path: long, colorVariation: 1 }))
    /** How far the mean colour of each metre of the line strays from the whole hedge’s. */
    const spread = (meshes: Mesh[]) => {
      const sums = new Map<number, [number, number]>()
      for (const mesh of meshes) {
        const position = mesh.geometry.getAttribute('position')
        const color = mesh.geometry.getAttribute('color')
        for (let v = 0; v < position.count; v++) {
          const metre = Math.floor(position.getX(v))
          const [sum, count] = sums.get(metre) ?? [0, 0]
          sums.set(metre, [sum + color.getX(v) + color.getY(v) + color.getZ(v), count + 1])
        }
      }
      const means = [...sums.values()].map(([sum, count]) => sum / count)
      const mean = means.reduce((a, b) => a + b, 0) / means.length
      return Math.sqrt(means.reduce((a, b) => a + (b - mean) ** 2, 0) / means.length) / mean
    }

    expect(varied.length).toBe(even.length)
    varied.forEach((mesh, n) => {
      const other = even[n] as Mesh
      expect(mesh.geometry.getAttribute('position').array).toEqual(
        other.geometry.getAttribute('position').array,
      )
      expect(mesh.geometry.getAttribute('color').array).not.toEqual(
        other.geometry.getAttribute('color').array,
      )
      for (const channel of mesh.geometry.getAttribute('color').array as Float32Array)
        expect(channel >= 0 && channel <= 1).toBe(true)
    })
    expect(spread(varied)).toBeGreaterThan(spread(even) * 1.5)
  })

  test('says how many triangles it holds', () => {
    const group = buildHedgeGeometry(hedge(), context)
    const drawn = group.children.reduce(
      (sum, child) => sum + ((child as Mesh).geometry.getIndex()?.count ?? 0) / 3,
      0,
    )

    expect(group.userData.hedge).toEqual({ triangles: drawn, gen: 1 })
    expect(drawn / 8).toBeGreaterThan(1000)
  })

  test('stand on the existing single-grid Site slope, or its rendered flat plane', () => {
    const field = createTerrainField({ origin: [-16, -16], cols: 65, rows: 65, spacing: 0.5 })
    for (let row = 0; row < 65; row++)
      for (let col = 0; col < 65; col++)
        field.heights[row * 65 + col] = Math.round((col * 0.5 * 0.2) / field.step)
    const sloped = { ...site, terrain: encodeTerrainField(field) }
    const lowestAt = (meshes: Mesh[], x: number) => {
      let lowest = Number.POSITIVE_INFINITY
      for (const mesh of meshes) {
        const position = mesh.geometry.getAttribute('position')
        for (let i = 0; i < position.count; i++)
          if (Math.abs(position.getX(i) - x) < 0.1) lowest = Math.min(lowest, position.getY(i))
      }
      return lowest
    }
    const onSlope = meshesOf(hedge(), { parent: sloped } as unknown as GeometryContext)
    // Ground at x is (x + 16) * 0.2 on this field.
    expect(lowestAt(onSlope, 2)).toBeCloseTo(18 * 0.2 - HEDGE_EMBED, 1)
    expect(lowestAt(onSlope, 6)).toBeCloseTo(22 * 0.2 - HEDGE_EMBED, 1)
    expect(lowestAt(meshesOf(hedge()), 4)).toBeCloseTo(-0.05 - HEDGE_EMBED, 6)
  })

  test('is clipped to its profile: tapered and arched narrower at the top than a box, all as tall', () => {
    /** Height, and width across the line (z) of what stands in the top tenth, middle of the run. */
    const sectionOf = (profile: HedgeNode['profile']) => {
      let [top, wide] = [-Infinity, 0]
      const points: [number, number, number][] = []
      for (const mesh of meshesOf(hedge({ profile }))) {
        const at = mesh.geometry.getAttribute('position')
        for (let i = 0; i < at.count; i++) {
          const point: [number, number, number] = [at.getX(i), at.getY(i), at.getZ(i)]
          if (point[0] < 3 || point[0] > 5) continue
          points.push(point)
          top = Math.max(top, point[1])
        }
      }
      for (const [, y, z] of points) if (y > 0.9 * top) wide = Math.max(wide, Math.abs(z) * 2)
      return { top, wide }
    }
    const [box, tapered, rounded, arched] = (['box', 'tapered', 'rounded', 'arched'] as const).map(
      sectionOf,
    )
    expect(hedge().profile).toBe('box')
    expect(tapered!.wide).toBeLessThan(box!.wide * 0.8)
    expect(rounded!.wide).toBeLessThan(box!.wide)
    expect(arched!.wide).toBeLessThan(box!.wide * 0.6)
    for (const { top } of [tapered, rounded, arched]) expect(top).toBeCloseTo(box!.top, 1)
  })

  test('closes both ends with faces turned out of the hedge, not into it', () => {
    // A face turned in is culled by what draws front faces only, as the selection outline does.
    for (const clip of [1, 0]) {
      const facing: number[] = []
      for (const mesh of meshesOf(hedge({ clip }))) {
        const at = mesh.geometry.getAttribute('position')
        const index = mesh.geometry.getIndex()!
        for (let t = 0; t < (mesh.userData.hedgeBodyIndexCount as number); t += 3) {
          const [a, b, c] = [index.getX(t), index.getX(t + 1), index.getX(t + 2)]
          const xs = [at.getX(a), at.getX(b), at.getX(c)]
          const end = xs.every((x) => x < 0.006) ? -1 : xs.every((x) => x > 7.994) ? 1 : 0
          if (!end) continue
          const [uy, uz] = [at.getY(b) - at.getY(a), at.getZ(b) - at.getZ(a)]
          const [vy, vz] = [at.getY(c) - at.getY(a), at.getZ(c) - at.getZ(a)]
          const across = uy * vz - uz * vy
          if (Math.abs(across) > 1e-6) facing.push(Math.sign(across) * end)
        }
      }
      expect(facing.length).toBeGreaterThan(10)
      expect(facing.every((sign) => sign > 0)).toBe(true)
    }
  })

  test('without textures is one plain colour', () => {
    const [mesh] = buildHedgeGeometry(hedge(), context, undefined, false).children as Mesh[]
    expect(mesh?.material).not.toBe(hedgeMaterial())
  })

  test('produces finite buffers across HEDGE_LIMITS bounds', () => {
    for (const [height, width] of [
      [HEDGE_LIMITS.minHeight, HEDGE_LIMITS.minWidth],
      [HEDGE_LIMITS.maxHeight, 1],
    ]) {
      const meshes = meshesOf(hedge({ height, width }))
      expect(meshes.length).toBeGreaterThan(0)
      for (const mesh of meshes) {
        const position = mesh.geometry.getAttribute('position')
        const normal = mesh.geometry.getAttribute('normal')
        expect(Array.from(position.array).every(Number.isFinite)).toBe(true)
        expect(Array.from(normal.array).every(Number.isFinite)).toBe(true)
      }
    }
  })

  test('geometry stands on a transformed ground-storey slab, with thickness below its top', () => {
    const building = BuildingNode.parse({
      id: 'building_support',
      parentId: site.id,
      position: [10, 1, -3],
      rotation: [0, Math.PI / 2, 0],
      children: ['level_support'],
    })
    const level = LevelNode.parse({
      id: 'level_support',
      parentId: building.id,
      baseElevation: 0.4,
      height: 3,
      children: ['slab_support'],
    })
    const slab = SlabNode.parse({
      id: 'slab_support',
      parentId: level.id,
      polygon: [
        [-2, -2],
        [10, -2],
        [10, 2],
        [-2, 2],
      ],
      elevation: 0.7,
      thickness: 0.3,
    })
    const node = hedge({
      path: [
        [10, -3],
        [10, -11],
      ],
    })
    const nodes = Object.fromEntries([site, building, level, slab, node].map((n) => [n.id, n]))
    const meshes = meshesOf(node, {
      parent: site,
      sceneNodes: nodes,
      resolve: (id: string) => nodes[id],
    } as unknown as GeometryContext)
    expect(meshes.length).toBeGreaterThan(0)
    const bottom = Math.min(...meshes.map((mesh) => mesh.geometry.boundingBox?.min.y ?? Infinity))
    expect(bottom).toBeCloseTo(2.1 - HEDGE_EMBED, 6)
  })

  test('the material generates WGSL from position, normal and colour alone', () => {
    const canvas = { width: 64, height: 64, style: {}, addEventListener() {} }
    const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement })
    renderer.hasFeature = () => false
    renderer.backend.capabilities.getUniformBufferLimit = () => 65536
    // three 0.187 starts `_bindings` at null until the renderer is initialised, which this headless
    // build never does; the node builder reads it as 'no shared bind groups' when it is undefined.
    ;(renderer as unknown as { _bindings?: unknown })._bindings = undefined
    const [mesh] = meshesOf(hedge())
    if (!mesh) throw new Error('A hedge builds a mesh')
    const builder = renderer.backend.createNodeBuilder(mesh, renderer)
    builder.camera = new PerspectiveCamera()
    builder.scene = new Scene()
    builder.clippingContext = null
    builder.build()

    expect(builder.vertexShader.length).toBeGreaterThan(0)
    expect(builder.fragmentShader.length).toBeGreaterThan(0)
    expect(builder.fragmentShader).not.toContain('textureSample')
    const attributes = builder
      .getAttributesArray()
      .map((attribute: { name: string }) => attribute.name)
    expect(attributes.sort()).toEqual(['color', 'normal', 'position'])
  })
})

describe('drawing near a hedge’s end', () => {
  test('snaps onto the nearest open end within reach, never a closed hedge’s', () => {
    const open = hedge()
    const other = hedge({
      id: 'hedge_other' as HedgeNode['id'],
      path: [
        [8.2, 0],
        [8.2, 5],
      ],
    })
    const loop = hedge({
      id: 'hedge_loop' as HedgeNode['id'],
      path: [
        [0, 0.1],
        [3, 3],
        [-3, 3],
      ],
      closed: true,
    })
    const nodes = { [open.id]: open, [other.id]: other, [loop.id]: loop }
    expect(nearestHedgeEnd(nodes, [0.1, 0.05])).toEqual({
      id: open.id,
      atStart: true,
      point: [0, 0],
    })
    // Between two ends, the nearer one wins.
    expect(nearestHedgeEnd(nodes, [8.15, 0])?.id).toBe(other.id)
    expect(nearestHedgeEnd(nodes, [7.95, 0])).toEqual({
      id: open.id,
      atStart: false,
      point: [8, 0],
    })
    // Out of reach, or the hedge being drawn on itself: no end.
    expect(nearestHedgeEnd(nodes, [1, 1])).toBeNull()
    expect(nearestHedgeEnd(nodes, [0.1, 0], open.id)).toBeNull()
  })
})

describe('a hedge on the plan', () => {
  const view = (selected: boolean) =>
    ({
      viewState: {
        selected,
        highlighted: false,
        hovered: false,
        moving: false,
        unit: 'metric',
        palette: { selectedFill: '#abcdef', selectedStroke: '#123456' },
      },
    }) as unknown as GeometryContext
  const rings = (d: string) => d.split('M').filter(Boolean)

  test('is a band as wide as the hedge along its line', () => {
    const plan = buildHedgeFloorplan(hedge({ width: 1 }), view(false))
    if (plan?.kind !== 'path') throw new Error('A hedge draws a path')
    const points = plan.d
      .replace(/[MZ]/g, '')
      .split('L')
      .map((pair) => pair.split(' ').map(Number))
    const zs = points.map(([, z]) => z ?? 0)
    const xs = points.map(([x]) => x ?? 0)

    expect(rings(plan.d)).toHaveLength(1)
    expect(Math.max(...zs)).toBeCloseTo(0.5, 6)
    expect(Math.min(...zs)).toBeCloseTo(-0.5, 6)
    expect(Math.min(...xs)).toBeCloseTo(0, 6)
    expect(Math.max(...xs)).toBeCloseTo(8, 6)
    expect(plan.fill).toBe('#7fae5f')
  })

  test('shows an opening as a break in the band, and a ring as a hollow band', () => {
    const gated = buildHedgeFloorplan(hedge({ gaps: [{ at: 4, width: 1.2 }] }), view(false))
    const ring = buildHedgeFloorplan(
      hedge({
        path: [
          [0, 0],
          [8, 0],
          [8, 6],
          [0, 6],
        ],
        closed: true,
      }),
      view(false),
    )
    if (gated?.kind !== 'path' || ring?.kind !== 'path') throw new Error('A hedge draws a path')

    expect(rings(gated.d)).toHaveLength(2)
    expect(rings(ring.d)).toHaveLength(2)
    expect(ring.fillRule).toBe('evenodd')
  })

  test('takes the selection’s colours while selected; no line, no symbol', () => {
    const selected = buildHedgeFloorplan(hedge(), view(true))
    expect(selected).toMatchObject({ fill: '#abcdef', stroke: '#123456' })
    expect(
      buildHedgeFloorplan(
        hedge({
          path: [
            [1, 1],
            [1, 1],
          ],
        }),
        view(false),
      ),
    ).toBeNull()
  })
})

describe('the hedge definition', () => {
  test('is a Site element with a draw tool in 3D and on the plan, a panel and a system', async () => {
    expect(hedgeDefinition.kind).toBe('hedge')
    expect(hedgeDefinition.capabilities.hostable?.parents).toEqual(['site'])
    expect(hedgeDefinition.capabilities.drawTool).toBe(true)
    expect(hedgeDefinition.floorplanScope).toBe('site')
    expect(hedgeDefinition.system).toBeDefined()
    expect(typeof (await hedgeDefinition.tool?.())?.default).toBe('function')
    const extension = hedgeDefinition.extensions?.['pascal:editor/floorplan'] as
      | { tool?: () => Promise<{ default: unknown }> }
      | undefined
    expect(typeof (await extension?.tool?.())?.default).toBe('function')
    expect(hedgeDefinition.floorplanMoveTarget).toBe(hedgeFloorplanMoveTarget)
    expect(HedgeNode.parse({ id: 'hedge_x', ...hedgeDefinition.defaults() }).path).toHaveLength(2)
  })

  test('its panel edits height, width, profile, clip, seed, species, body colour, colour variation, season, weather, stilts and edging, and offers Randomise', () => {
    expect(hedgeParametrics.groups.flatMap((g) => g.fields.map((f) => f.key))).toEqual([
      'height',
      'width',
      'profile',
      'clip',
      'curve',
      'closed',
      'seed',
      'species',
      'leafSize',
      'leafDensity',
      'leafTilt',
      'leafColor',
      'bodyColor',
      'colorVariation',
      'season',
      'weather',
      'stilts',
      'trunkHeight',
      'trunkSpacing',
      'edging',
      'edgingWidth',
      'edgingOffset',
    ])
    expect(hedgeParametrics.actions?.map((action) => action.label)).toEqual(['Randomise'])
  })
})

describe('a hedge in the scene', () => {
  const originalFrame = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  let original: ReturnType<typeof useScene.getState>

  beforeEach(() => {
    globalThis.requestAnimationFrame = (callback) => {
      callback(0)
      return 0
    }
    globalThis.cancelAnimationFrame = () => {}
    original = useScene.getState()
    useScene.setState({ nodes: { [site.id]: site }, rootNodeIds: [site.id] } as never)
    clearSceneHistory()
  })
  afterEach(() => {
    globalThis.requestAnimationFrame = originalFrame
    globalThis.cancelAnimationFrame = originalCancel
    useScene.setState(original)
    clearSceneHistory()
  })

  const hedges = () =>
    Object.values(useScene.getState().nodes).filter((n): n is HedgeNode => n.type === 'hedge')

  test('drawing one plants it through the agents’ operation and selects it', () => {
    const selected: string[] = []
    const id = placeHedge(
      createSceneApi(useScene),
      [
        [0, 0],
        [4, 0],
        [4, 3],
      ],
      (hedgeId) => selected.push(hedgeId),
    )

    expect(hedges()).toHaveLength(1)
    expect(selected).toEqual([id as AnyNodeId])
    expect(hedges()[0]).toMatchObject({
      parentId: site.id,
      path: [
        [0, 0],
        [4, 0],
        [4, 3],
      ],
      gen: 1,
    })
  })

  test('a line that cannot be a hedge places nothing and throws nothing', () => {
    const none = () => {
      throw new Error('nothing to select')
    }
    expect(
      placeHedge(
        createSceneApi(useScene),
        [
          [0, 0],
          [0.01, 0],
        ],
        none,
      ),
    ).toBeNull()
    useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
    expect(placeHedge(createSceneApi(useScene), line, none)).toBeNull()
    expect(hedges()).toHaveLength(0)
  })

  test('Randomise gives it another seed in one write', () => {
    const id = placeHedge(createSceneApi(useScene), line, () => {}) as AnyNodeId
    const seeds = new Set<number>()
    for (let i = 0; i < 8; i++) {
      hedgeParametrics.actions?.[0]?.onClick(useScene.getState().nodes[id] as HedgeNode)
      seeds.add((useScene.getState().nodes[id] as HedgeNode).seed)
    }
    expect(seeds.size).toBeGreaterThan(1)
    expect(hedges()).toHaveLength(1)
  })

  test('moving previews its whole line without persistence and commits once with its openings', () => {
    const node = hedge({ gaps: [{ at: 4, width: 1 }] })
    useScene.setState({ nodes: { [site.id]: site, [node.id]: node } } as never)
    const session = hedgeFloorplanMoveTarget({
      node: useScene.getState().nodes[node.id as AnyNodeId],
      nodes: useScene.getState().nodes as Record<AnyNodeId, AnyNode>,
    } as never)
    // The first point is where the hedge is grabbed; it then follows the cursor from there.
    for (const planPoint of [
      [4, 0],
      [7, 2],
    ])
      session?.apply({
        planPoint,
        modifiers: { shiftKey: true, altKey: false, ctrlKey: false, metaKey: false },
      } as never)

    expect(useScene.getState().nodes[node.id as AnyNodeId]).toEqual(node)
    expect(useLiveNodeOverrides.getState().get(node.id)).toMatchObject({
      path: [
        [3, 2],
        [11, 2],
      ],
    })
    let writes = 0
    const unsubscribe = useScene.subscribe((next, before) => {
      if (next.nodes !== before.nodes) writes++
    })
    try {
      expect(session?.canCommit?.()).toBe(true)
      expect(session?.canCommit?.()).toBe(true)
      expect(writes).toBe(0)
      session?.commit?.()
      expect(writes).toBe(1)
      expect(useScene.getState().nodes[node.id as AnyNodeId]).toMatchObject({
        path: [
          [3, 2],
          [11, 2],
        ],
        gaps: [{ at: 4, width: 1 }],
      })
      expect(useLiveNodeOverrides.getState().get(node.id)).toBeUndefined()
    } finally {
      unsubscribe()
      useLiveNodeOverrides.getState().clear(node.id)
    }
  })
})

describe('the ground under a hedge', () => {
  const building = BuildingNode.parse({
    id: 'building_garden',
    parentId: site.id,
    children: ['level_garden'],
  })
  const level = LevelNode.parse({
    id: 'level_garden',
    parentId: building.id,
    children: ['slab_garden'],
    height: 3,
  })
  const slab = SlabNode.parse({
    id: 'slab_garden',
    parentId: level.id,
    polygon: [
      [0, -2],
      [8, -2],
      [8, 2],
      [0, 2],
    ],
    elevation: 0.7,
  })
  const node = hedge()
  const otherSite = SiteNode.parse({ id: 'site_other' })
  const other = hedge({ id: 'hedge_other_site', parentId: otherSite.id })
  const scene = (extra: Record<string, AnyNode> = {}) =>
    ({
      [site.id]: site,
      [node.id]: node,
      [building.id]: building,
      [level.id]: level,
      [slab.id]: slab,
      [otherSite.id]: otherSite,
      [other.id]: other,
      ...extra,
    }) as Record<string, AnyNode>

  test('slab heights, holes and ancestor transforms rebuild only their Site’s hedges', () => {
    const first = hedgesOnChangedGround(scene(), new Map())

    expect(first.dirty).toEqual([])
    expect(hedgesOnChangedGround(scene(), first.parts).dirty).toEqual([])
    const changes: AnyNode[] = [
      { ...slab, elevation: 1.2 },
      {
        ...slab,
        holes: [
          [
            [2, -1],
            [4, -1],
            [4, 1],
            [2, 1],
          ],
        ],
      },
      { ...building, position: [4, 1, 2] },
      { ...building, rotation: [0, Math.PI / 2, 0] },
      { ...level, baseElevation: 0.5 },
    ]
    for (const changed of changes)
      expect(hedgesOnChangedGround(scene({ [changed.id]: changed }), first.parts).dirty).toEqual([
        node.id,
      ])
    // Another hedge, or the hedge itself, is not ground.
    expect(
      hedgesOnChangedGround(scene({ [node.id]: { ...node } as AnyNode }), first.parts).dirty,
    ).toEqual([])
    const removed = scene()
    delete removed[slab.id]
    expect(hedgesOnChangedGround(removed, first.parts).dirty).toEqual([node.id])
    const otherSlab = SlabNode.parse({ ...slab, id: 'slab_other', parentId: otherSite.id })
    expect(hedgesOnChangedGround(scene({ [otherSlab.id]: otherSlab }), first.parts).dirty).toEqual([
      other.id,
    ])
  })

  test('a worker grows from its replica the very hedge the editor grows, dragged or not', () => {
    const document = new SceneDocument()
    document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.createNodes([site, building, level, slab, node].map((each) => ({ node: each }))),
    )
    const nodes = document.view().nodes as Record<string, AnyNode>
    // As the geometry system hands a build its context.
    const context = {
      sceneNodes: nodes,
      parent: nodes[site.id],
      resolve: (id: AnyNodeId) => nodes[id],
    } as never
    const here = buildHedgeArrays(node, context)
    // The slab under it lifts it: the ground is no flat stand-in.
    expect(here.probe.answers.some((answer) => answer === 0.7)).toBe(true)
    expect(buildHedgeArraysOn(document, { nodeId: node.id as AnyNodeId })).toEqual(here)
    const dragged = HedgeNode.parse({
      ...node,
      path: [
        [0, 0],
        [6, 1.5],
      ],
    })
    expect(
      buildHedgeArraysOn(document, { nodeId: node.id as AnyNodeId, override: dragged }),
    ).toEqual(buildHedgeArrays(dragged, context))
    // Every buffer crosses once, so a transfer never names one twice.
    const transfers = hedgeArrayTransfers(here)
    expect(new Set(transfers).size).toBe(transfers.length)
    expect(transfers.length).toBeGreaterThan(0)
  })

  test('a Site edit that leaves the ground under a hedge alone keeps its meshes', () => {
    const contextOf = (nodes: Record<string, AnyNode>) =>
      ({
        sceneNodes: nodes,
        parent: nodes[site.id],
        resolve: (id: AnyNodeId) => nodes[id],
      }) as never
    // As the geometry system builds: the key first, then the build under it.
    const build = (nodes: Record<string, AnyNode>) => {
      const key = hedgeGeometryKey(node, contextOf(nodes))
      buildHedgeGeometry(node, contextOf(nodes))
      return key
    }
    try {
      clearHedgeProbes()
      const first = build(scene())
      expect(hedgeGeometryKey(node, contextOf(scene()))).toBe(first)
      // A slab elsewhere on the Site, away from the hedge: the same key, nothing rebuilt.
      const away = SlabNode.parse({
        id: 'slab_away',
        parentId: level.id,
        polygon: [
          [40, 40],
          [44, 40],
          [44, 44],
          [40, 44],
        ],
        elevation: 0.4,
      })
      const withAway = scene({
        [away.id]: away,
        [level.id]: { ...level, children: [slab.id, away.id] } as AnyNode,
      })
      expect(hedgeGeometryKey(node, contextOf(withAway))).toBe(first)
      // The slab the hedge crosses raised: a new key, kept by the build that follows.
      const raised = scene({ [slab.id]: { ...slab, elevation: 1.2 } as AnyNode })
      const second = build(raised)
      expect(second).not.toBe(first)
      expect(hedgeGeometryKey(node, contextOf(raised))).toBe(second)
      // Its own fields changed: a new key, but its name alone does not.
      expect(hedgeGeometryKey({ ...node, name: 'Front hedge' }, contextOf(raised))).toBe(second)
      expect(hedgeGeometryKey({ ...node, height: node.height + 0.2 }, contextOf(raised))).not.toBe(
        second,
      )
    } finally {
      clearHedgeProbes()
    }
  })

  test('a stored single-grid ground edit rebuilds only hedges on that Site', () => {
    const first = hedgesOnChangedGround(scene(), new Map())
    const field = createTerrainField({ cols: 3, rows: 3 })
    field.heights.fill(100)
    const raised = { ...site, terrain: encodeTerrainField(field) }
    expect(hedgesOnChangedGround(scene({ [site.id]: raised }), first.parts).dirty).toEqual([
      node.id,
    ])
  })
})
