import { describe, expect, test } from 'bun:test'
import { SiteNode } from '@pascal-app/core'
import {
  BoxGeometry,
  BufferAttribute,
  Color,
  Group,
  type InterleavedBufferAttribute,
  Mesh,
  StaticDrawUsage,
} from 'three'
import { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { assertNoDerivsInIf, compileFragmentWgsl } from './__tests__/fragment-shader'
import { createSurroundingRoofMaterial, createSurroundingWallMaterial } from './massing-materials'
import {
  buildSchematicSurroundings,
  buildSurroundingMassing,
  isStrictLongestEdgeRectangle,
  type SurroundingBuildingMass,
} from './surrounding-massing'
import { resolveWaterShore } from './terrain-surround'

function pointInPoly2D(
  x: number,
  z: number,
  poly: ReadonlyArray<readonly [number, number]>,
): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]!
    const [xj, zj] = poly[j]!
    const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

describe('surrounding-massing static batched builder', () => {
  test('returns 0 draw calls for empty input and disposes cleanly', () => {
    const handle = buildSurroundingMassing([])
    expect(handle.drawCalls).toBe(0)
    expect(handle.buildingCount).toBe(0)
    expect(handle.wallsMesh).toBeNull()
    expect(handle.roofsMesh).toBeNull()
    handle.dispose()
  })

  test('batches 240+ mixed flat and gabled buildings into exactly 2 static draw calls with outward normals', () => {
    const buildings: SurroundingBuildingMass[] = []
    for (let row = 0; row < 16; row++) {
      for (let col = 0; col < 15; col++) {
        const cx = (col - 7) * 16
        const cz = (row - 7) * 16
        const w = 6 + (col % 4) * 1.5
        const d = 5 + (row % 3) * 1.4
        const isLShaped = (row + col) % 7 === 0
        const footprint: [number, number][] = isLShaped
          ? [
              [cx, cz],
              [cx + w, cz],
              [cx + w, cz + d * 0.5],
              [cx + w * 0.5, cz + d * 0.5],
              [cx + w * 0.5, cz + d],
              [cx, cz + d],
            ]
          : [
              [cx, cz],
              [cx + w, cz],
              [cx + w, cz + d],
              [cx, cz + d],
            ]
        buildings.push({
          id: `b_${row}_${col}`,
          footprint,
          baseElevationM: (row - 8) * 0.25,
          heightM: 4.5 + ((row * 3 + col * 5) % 18),
          roofStyle: !isLShaped && (row + col) % 2 === 0 ? 'gabled' : 'flat',
          roofPitchDeg: 25,
          wallColorHex: (row + col) % 2 === 0 ? '#d8d2c6' : '#c5beb2',
          roofColorHex: (row + col) % 2 === 0 ? '#696e75' : '#7f6252',
          floorHeightM: 3.1,
          windowRatio: 0.38,
        })
      }
    }

    expect(buildings.length).toBe(240)
    const handle = buildSurroundingMassing(buildings)

    expect(handle.buildingCount).toBe(240)
    expect(handle.drawCalls).toBe(2)
    expect(handle.group.children.length).toBe(2)
    expect(handle.wallsMesh).not.toBeNull()
    expect(handle.roofsMesh).not.toBeNull()
    expect(handle.triangleCount).toBeGreaterThan(240 * 8)

    // Verify StaticDrawUsage on buffers
    const wallPos = handle.wallsMesh!.geometry.getAttribute('position')
    const wallNorm = handle.wallsMesh!.geometry.getAttribute('normal')
    const wallCol = handle.wallsMesh!.geometry.getAttribute('color')
    const wallMeta = handle.wallsMesh!.geometry.getAttribute('aWindowMeta')
    const roofNorm = handle.roofsMesh!.geometry.getAttribute('normal')

    const expectStaticUsage = (attr: BufferAttribute | InterleavedBufferAttribute) => {
      expect(attr).toBeInstanceOf(BufferAttribute)
      if (attr instanceof BufferAttribute) {
        expect(attr.usage).toBe(StaticDrawUsage)
      }
    }
    expectStaticUsage(wallPos)
    expectStaticUsage(wallNorm)
    expectStaticUsage(wallCol)
    expectStaticUsage(wallMeta)
    expectStaticUsage(roofNorm)

    // Verify all roof normals point upward (+Y > 0) and wall normals are horizontal (|ny| < 1e-4)
    for (let i = 0; i < roofNorm.count; i++) {
      expect(roofNorm.getY(i)).toBeGreaterThan(0.1)
    }
    for (let i = 0; i < wallNorm.count; i++) {
      expect(Math.abs(wallNorm.getY(i))).toBeLessThan(1e-4)
    }

    // Verify WGSL compilation for both batched TSL materials (walls with analytical window grid + roofs)
    const wallsFrag = compileFragmentWgsl(handle.wallsMesh!)
    const roofsFrag = compileFragmentWgsl(handle.roofsMesh!)
    expect(wallsFrag.length).toBeGreaterThan(100)
    expect(roofsFrag.length).toBeGreaterThan(100)
    assertNoDerivsInIf(wallsFrag)
    assertNoDerivsInIf(roofsFrag)

    handle.dispose()
    expect(handle.group.children.length).toBe(0)
  })

  test('in Solid both batches are Lambert in the same tints, and standard otherwise', () => {
    const building = {
      id: 'b',
      footprint: [
        [0, 0],
        [12, 0],
        [12, 9],
        [0, 9],
      ] as [number, number][],
      baseElevationM: 0,
      heightM: 9,
      wallColorHex: '#aa3322',
    }
    const [solid, rendered] = [true, false].map((on) =>
      buildSurroundingMassing([building], { solid: on }),
    )
    for (const part of ['wallsMesh', 'roofsMesh'] as const) {
      const [flat, lit] = [solid![part]!, rendered![part]!]
      expect(flat.material).toBeInstanceOf(MeshLambertNodeMaterial)
      expect(lit.material).toBeInstanceOf(MeshStandardNodeMaterial)
      expect(flat.geometry.getAttribute('color').array).toEqual(
        lit.geometry.getAttribute('color').array,
      )
      expect(compileFragmentWgsl(flat).length).toBeGreaterThan(100)
    }
    solid!.dispose()
    rendered!.dispose()
  })

  test('standalone wall and roof TSL materials compile cleanly to WGSL', () => {
    const wallMat = createSurroundingWallMaterial()
    const roofMat = createSurroundingRoofMaterial()
    const box = new BoxGeometry(2, 6, 2)
    const count = box.getAttribute('position').count
    const colors = new Float32Array(count * 3).fill(0.8)
    const meta = new Float32Array(count * 2)
    for (let i = 0; i < count; i++) {
      meta[i * 2] = 3.2
      meta[i * 2 + 1] = 0.4
    }
    box.setAttribute('color', new (box.getAttribute('position').constructor as any)(colors, 3))
    box.setAttribute('aWindowMeta', new (box.getAttribute('position').constructor as any)(meta, 2))

    const wallMesh = new Mesh(box, wallMat)
    const roofMesh = new Mesh(box, roofMat)
    expect(compileFragmentWgsl(wallMesh).length).toBeGreaterThan(100)
    expect(compileFragmentWgsl(roofMesh).length).toBeGreaterThan(100)

    box.dispose()
    wallMat.dispose()
    roofMat.dispose()
  })
})

describe('massing footprints and roofs', () => {
  test('D2 P1-1: gabled roof request on L-shaped and T-shaped footprints downgrades to exact-footprint flat roof with parapet (zero notch overhang)', () => {
    const lFootprint: [number, number][] = [
      [0, 0],
      [14, 0],
      [14, 6],
      [6, 6],
      [6, 14],
      [0, 14],
    ]
    const tFootprint: [number, number][] = [
      [20, 0],
      [34, 0],
      [34, 5],
      [29, 5],
      [29, 14],
      [25, 14],
      [25, 5],
      [20, 5],
    ]
    const rectFootprint: [number, number][] = [
      [40, 0],
      [50, 0],
      [50, 8],
      [40, 8],
    ]

    expect(isStrictLongestEdgeRectangle(lFootprint)).toBe(false)
    expect(isStrictLongestEdgeRectangle(tFootprint)).toBe(false)
    expect(isStrictLongestEdgeRectangle(rectFootprint)).toBe(true)

    const handle = buildSurroundingMassing([
      {
        id: 'l_bldg',
        footprint: lFootprint,
        baseElevationM: 0,
        heightM: 8,
        roofStyle: 'gabled',
        roofPitchDeg: 28,
      },
      {
        id: 't_bldg',
        footprint: tFootprint,
        baseElevationM: 0,
        heightM: 8,
        roofStyle: 'gabled',
        roofPitchDeg: 28,
      },
    ])

    expect(handle.buildingCount).toBe(2)
    expect(handle.roofsMesh).not.toBeNull()
    const pos = handle.roofsMesh!.geometry.getAttribute('position')
    const idx = handle.roofsMesh!.geometry.getIndex()!
    const norm = handle.roofsMesh!.geometry.getAttribute('normal')

    // Every roof triangle stays at flat eaveY=8.0 (never gabled ridge > 8.0) and its centroid
    // lies strictly inside the L or T footprint (zero triangles overhanging empty notches!).
    for (let i = 0; i < pos.count; i++) {
      expect(pos.getY(i)).toBeCloseTo(8.0, 4)
      expect(norm.getY(i)).toBeGreaterThan(0.99)
    }
    for (let t = 0; t + 2 < idx.count; t += 3) {
      const a = idx.getX(t)
      const b = idx.getX(t + 1)
      const c = idx.getX(t + 2)
      const cx = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3
      const cz = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3
      const insideEither = pointInPoly2D(cx, cz, lFootprint) || pointInPoly2D(cx, cz, tFootprint)
      expect(insideEither).toBe(true)
    }
    // Parapet coping rises to 8.30m in wallsMesh with strictly horizontal normals
    const wallPos = handle.wallsMesh!.geometry.getAttribute('position')
    const wallNorm = handle.wallsMesh!.geometry.getAttribute('normal')
    let maxWallY = Number.NEGATIVE_INFINITY
    for (let i = 0; i < wallPos.count; i++) {
      if (wallPos.getY(i) > maxWallY) maxWallY = wallPos.getY(i)
      expect(Math.abs(wallNorm.getY(i))).toBeLessThan(1e-4)
    }
    expect(maxWallY).toBeCloseTo(8.3, 3)

    handle.dispose()
  })

  test('D2 P3: surrounding-massing guards NaN params, resets invalid hex color per-building, and detaches group on dispose', () => {
    const parent = new Group()
    const handle = buildSurroundingMassing(
      [
        {
          id: 'b_red',
          footprint: [
            [0, 0],
            [8, 0],
            [8, 8],
            [0, 8],
          ],
          baseElevationM: 0,
          heightM: 10,
          wallColorHex: '#ff0000',
          roofColorHex: '#00ff00',
        },
        {
          id: 'b_invalid_hex_and_nan',
          footprint: [
            [20, 0],
            [28, 0],
            [28, 8],
            [20, 8],
          ],
          baseElevationM: 0,
          heightM: 10,
          roofStyle: 'gabled',
          roofPitchDeg: Number.NaN,
          floorHeightM: Number.POSITIVE_INFINITY,
          windowRatio: Number.NaN,
          wallColorHex: 'definitely-not-a-color',
          roofColorHex: '###bad',
        },
      ],
      { foundationSkirtM: Number.NaN },
    )
    parent.add(handle.group)
    expect(parent.children.length).toBe(1)

    // Verify zero NaN values in geometry buffers
    const wallPos = handle.wallsMesh!.geometry.getAttribute('position')
    const wallCol = handle.wallsMesh!.geometry.getAttribute('color')
    const wallMeta = handle.wallsMesh!.geometry.getAttribute('aWindowMeta')
    for (let i = 0; i < wallPos.count; i++) {
      expect(Number.isFinite(wallPos.getX(i))).toBe(true)
      expect(Number.isFinite(wallPos.getY(i))).toBe(true)
      expect(Number.isFinite(wallPos.getZ(i))).toBe(true)
      expect(Number.isFinite(wallMeta.getX(i))).toBe(true)
      expect(Number.isFinite(wallMeta.getY(i))).toBe(true)
    }
    // Second building's wall vertex color MUST be default limestone (#d4cec2), NEVER bled from first building (#ff0000)!
    const defaultWall = new Color('#d4cec2')
    const lastVert = wallCol.count - 1
    expect(wallCol.getX(lastVert)).toBeCloseTo(defaultWall.r, 2)
    expect(wallCol.getY(lastVert)).toBeCloseTo(defaultWall.g, 2)
    expect(wallCol.getZ(lastVert)).toBeCloseTo(defaultWall.b, 2)

    handle.dispose()
    expect(handle.group.parent).toBeNull()
    expect(parent.children.length).toBe(0)
  })

  test('D2-R2 #8: skewed parallelograms (1-7 deg) and trapezoid downgrade to exact-footprint flat roof with 0 overhang while exact rectangles stay gabled', () => {
    const trapezoid: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 7.8],
      [0, 10],
    ]
    expect(isStrictLongestEdgeRectangle(trapezoid)).toBe(false)

    const skewedFootprints: [number, number][][] = [trapezoid]
    for (const skewDeg of [1, 2, 4, 7]) {
      const sRad = (skewDeg * Math.PI) / 180
      const dx = 8 * Math.sin(sRad)
      const dz = 8 * Math.cos(sRad)
      const para: [number, number][] = [
        [0, 0],
        [10, 0],
        [10 + dx, dz],
        [dx, dz],
      ]
      expect(isStrictLongestEdgeRectangle(para)).toBe(false)
      skewedFootprints.push(para)
    }

    // Verify EVERY skewed convex footprint downgrades cleanly to flat with 0.00 m overhang
    for (const [idxFoot, fp] of skewedFootprints.entries()) {
      const handle = buildSurroundingMassing([
        {
          id: `skew_${idxFoot}`,
          footprint: fp,
          baseElevationM: 0,
          heightM: 7,
          roofStyle: 'gabled',
          roofPitchDeg: 26,
        },
      ])
      expect(handle.buildingCount).toBe(1)
      const pos = handle.roofsMesh!.geometry.getAttribute('position')
      const idx = handle.roofsMesh!.geometry.getIndex()!
      // All roof vertices must stay flat at eaveY = 7.0 (zero detached gable ridge)
      for (let i = 0; i < pos.count; i++) {
        expect(pos.getY(i)).toBeCloseTo(7.0, 4)
      }
      // Every roof triangle centroid lies strictly inside the footprint -> 0 overhang
      for (let t = 0; t + 2 < idx.count; t += 3) {
        const a = idx.getX(t)
        const b = idx.getX(t + 1)
        const c = idx.getX(t + 2)
        const cx = (pos.getX(a) + pos.getX(b) + pos.getX(c)) / 3
        const cz = (pos.getZ(a) + pos.getZ(b) + pos.getZ(c)) / 3
        expect(pointInPoly2D(cx, cz, fp)).toBe(true)
      }
      handle.dispose()
    }

    // Exact axis-aligned and exact rotated rectangles remain gabled with 0.00 m overhang
    const rad = (27 * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    const rot = (x: number, z: number): [number, number] => [x * cos - z * sin, x * sin + z * cos]
    const rotatedRect: [number, number][] = [rot(0, 0), rot(12, 0), rot(12, 7), rot(0, 7)]
    expect(isStrictLongestEdgeRectangle(rotatedRect)).toBe(true)

    const gabledHandle = buildSurroundingMassing([
      {
        id: 'rot_rect',
        footprint: rotatedRect,
        baseElevationM: 0,
        heightM: 7,
        roofStyle: 'gabled',
        roofPitchDeg: 24,
      },
    ])
    const gPos = gabledHandle.roofsMesh!.geometry.getAttribute('position')
    const gIdx = gabledHandle.roofsMesh!.geometry.getIndex()!
    let maxRoofY = Number.NEGATIVE_INFINITY
    for (let i = 0; i < gPos.count; i++) {
      if (gPos.getY(i) > maxRoofY) maxRoofY = gPos.getY(i)
    }
    expect(maxRoofY).toBeGreaterThan(7.5)
    for (let t = 0; t + 2 < gIdx.count; t += 3) {
      const a = gIdx.getX(t)
      const b = gIdx.getX(t + 1)
      const c = gIdx.getX(t + 2)
      const cx = (gPos.getX(a) + gPos.getX(b) + gPos.getX(c)) / 3
      const cz = (gPos.getZ(a) + gPos.getZ(b) + gPos.getZ(c)) / 3
      expect(pointInPoly2D(cx, cz, rotatedRect)).toBe(true)
    }
    gabledHandle.dispose()
  })

  test('D2-R2 #9: pinched self-touching vertex footprint never emits exterior cap triangles (exact 32m^2 cap area)', () => {
    // Two 4x4 squares touching at pinch vertex (4,4) -> exact area = 32 m^2
    const pinchedFootprint: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 4],
      [8, 4],
      [8, 8],
      [4, 8],
      [4, 4],
      [0, 4],
    ]
    const handle = buildSurroundingMassing([
      {
        id: 'pinched_32',
        footprint: pinchedFootprint,
        baseElevationM: 0,
        heightM: 6,
        roofStyle: 'flat',
      },
    ])
    expect(handle.buildingCount).toBe(1)
    const pos = handle.roofsMesh!.geometry.getAttribute('position')
    const idx = handle.roofsMesh!.geometry.getIndex()!

    let totalRoofArea = 0
    for (let t = 0; t + 2 < idx.count; t += 3) {
      const a = idx.getX(t)
      const b = idx.getX(t + 1)
      const c = idx.getX(t + 2)
      const ax = pos.getX(a)
      const az = pos.getZ(a)
      const bx = pos.getX(b)
      const bz = pos.getZ(b)
      const cx = pos.getX(c)
      const cz = pos.getZ(c)
      const mx = (ax + bx + cx) / 3
      const mz = (az + bz + cz) / 3
      expect(pointInPoly2D(mx, mz, pinchedFootprint)).toBe(true)
      totalRoofArea += Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) * 0.5
    }
    expect(totalRoofArea).toBeCloseTo(32, 3)
    handle.dispose()
  })

  test('D2-R2 #11: flat-roof parapet geometry is identical between extracted flat and downgraded flat', () => {
    const lFootprint: [number, number][] = [
      [0, 0],
      [12, 0],
      [12, 5],
      [5, 5],
      [5, 12],
      [0, 12],
    ]
    const extractedFlat = buildSurroundingMassing([
      {
        id: 'l_flat',
        footprint: lFootprint,
        baseElevationM: 0,
        heightM: 8,
        roofStyle: 'flat',
      },
    ])
    const downgradedFlat = buildSurroundingMassing([
      {
        id: 'l_downgraded',
        footprint: lFootprint,
        baseElevationM: 0,
        heightM: 8,
        roofStyle: 'gabled',
        roofPitchDeg: 24,
      },
    ])

    expect(extractedFlat.vertexCount).toBe(downgradedFlat.vertexCount)
    expect(extractedFlat.triangleCount).toBe(downgradedFlat.triangleCount)
    expect(Array.from(extractedFlat.wallsMesh!.geometry.getAttribute('position').array)).toEqual(
      Array.from(downgradedFlat.wallsMesh!.geometry.getAttribute('position').array),
    )
    expect(Array.from(extractedFlat.roofsMesh!.geometry.getAttribute('position').array)).toEqual(
      Array.from(downgradedFlat.roofsMesh!.geometry.getAttribute('position').array),
    )

    extractedFlat.dispose()
    downgradedFlat.dispose()
  })

  test('D2-R3 #1: rotated 14x9m quad with 0.045m corner perturbation builds zero-gap vertex-matched gable with 0m^2 exterior overhang', () => {
    const rad = (0.5 * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    const rot = (x: number, z: number): [number, number] => [x * cos - z * sin, x * sin + z * cos]

    // 14 x 9 m quad rotated 0.5 deg with one corner shifted 0.045 m (simulating fine-grid raster step)
    const perturbedQuad: [number, number][] = [rot(0, 0), rot(14, 0), rot(14 - 0.045, 9), rot(0, 9)]
    expect(isStrictLongestEdgeRectangle(perturbedQuad)).toBe(true)

    const eaveY = 8.0
    const handle = buildSurroundingMassing([
      {
        id: 'perturbed_gable',
        footprint: perturbedQuad,
        baseElevationM: 0,
        heightM: eaveY,
        roofStyle: 'gabled',
        roofPitchDeg: 26,
      },
    ])
    expect(handle.buildingCount).toBe(1)
    expect(handle.roofsMesh).not.toBeNull()
    expect(handle.wallsMesh).not.toBeNull()

    // Exact area of convex quad in XZ
    const polygonAreaXZ = (pts: ReadonlyArray<readonly [number, number]>) => {
      let s = 0
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i]!
        const b = pts[(i + 1) % pts.length]!
        s += a[0] * b[1] - b[0] * a[1]
      }
      return Math.abs(s) * 0.5
    }
    // Exact Sutherland-Hodgman clipping of a 2D polygon against CCW convex clip polygon
    const clipToConvexPolyXZ = (
      subject: ReadonlyArray<readonly [number, number]>,
      clip: ReadonlyArray<readonly [number, number]>,
    ): [number, number][] => {
      let out: [number, number][] = subject.map((p) => [p[0], p[1]])
      for (let i = 0; i < clip.length && out.length > 0; i++) {
        const a = clip[i]!
        const b = clip[(i + 1) % clip.length]!
        const edgeX = b[0] - a[0]
        const edgeZ = b[1] - a[1]
        const inside = (p: readonly [number, number]) =>
          edgeX * (p[1] - a[1]) - edgeZ * (p[0] - a[0]) >= -1e-9
        const intersect = (
          p: readonly [number, number],
          q: readonly [number, number],
        ): [number, number] => {
          const dx = q[0] - p[0]
          const dz = q[1] - p[1]
          const denom = edgeX * dz - edgeZ * dx
          if (Math.abs(denom) < 1e-12) return [p[0], p[1]]
          const t = ((a[0] - p[0]) * edgeZ - (a[1] - p[1]) * edgeX) / -denom
          return [p[0] + t * dx, p[1] + t * dz]
        }
        const next: [number, number][] = []
        for (let j = 0; j < out.length; j++) {
          const curr = out[j]!
          const prev = out[(j - 1 + out.length) % out.length]!
          const currIn = inside(curr)
          const prevIn = inside(prev)
          if (currIn) {
            if (!prevIn) next.push(intersect(prev, curr))
            next.push(curr)
          } else if (prevIn) {
            next.push(intersect(prev, curr))
          }
        }
        out = next
      }
      return out
    }

    const expectedFootprintArea = polygonAreaXZ(perturbedQuad)
    const wallFootprintF32: [number, number][] = perturbedQuad.map(([x, z]) => [
      Math.fround(x),
      Math.fround(z),
    ])
    const wallTopVerts = wallFootprintF32.map(([x, z]) => [x, Math.fround(eaveY), z] as const)
    const minDistToWallTop = (x: number, y: number, z: number) =>
      Math.min(...wallTopVerts.map((v) => Math.hypot(x - v[0], y - v[1], z - v[2])))

    const roofPos = handle.roofsMesh!.geometry.getAttribute('position')
    const roofNorm = handle.roofsMesh!.geometry.getAttribute('normal')
    const roofIdx = handle.roofsMesh!.geometry.getIndex()!

    // 1. Verify roof is genuinely gabled (ridge > eaveY + 1m), every eave vertex matches a wall-top
    //    vertex with 0.000 m gap, outward upward normals, and 0.000 m^2 exterior overhang area.
    let maxRoofY = Number.NEGATIVE_INFINITY
    const ridgeVerts: [number, number, number][] = []
    let eaveVertCount = 0
    for (let i = 0; i < roofPos.count; i++) {
      const rx = roofPos.getX(i)
      const ry = roofPos.getY(i)
      const rz = roofPos.getZ(i)
      expect(roofNorm.getY(i)).toBeGreaterThan(0.5)
      if (ry > maxRoofY) maxRoofY = ry
      if (Math.abs(ry - eaveY) < 1e-4) {
        eaveVertCount++
        expect(minDistToWallTop(rx, ry, rz)).toBe(0)
      } else {
        ridgeVerts.push([rx, ry, rz])
      }
    }
    expect(maxRoofY).toBeGreaterThan(eaveY + 1.0)
    expect(eaveVertCount).toBeGreaterThanOrEqual(4)
    expect(ridgeVerts.length).toBeGreaterThanOrEqual(2)

    let totalRoofProjArea = 0
    let exteriorRoofAreaVsWall = 0
    let exteriorRoofAreaVsF64 = 0
    for (let t = 0; t + 2 < roofIdx.count; t += 3) {
      const a = roofIdx.getX(t)
      const b = roofIdx.getX(t + 1)
      const c = roofIdx.getX(t + 2)
      const tri: [number, number][] = [
        [roofPos.getX(a), roofPos.getZ(a)],
        [roofPos.getX(b), roofPos.getZ(b)],
        [roofPos.getX(c), roofPos.getZ(c)],
      ]
      const triArea = polygonAreaXZ(tri)
      const clippedWallArea = polygonAreaXZ(clipToConvexPolyXZ(tri, wallFootprintF32))
      const clippedF64Area = polygonAreaXZ(clipToConvexPolyXZ(tri, perturbedQuad))
      totalRoofProjArea += triArea
      exteriorRoofAreaVsWall += Math.max(0, triArea - clippedWallArea)
      exteriorRoofAreaVsF64 += Math.max(0, triArea - clippedF64Area)
    }
    expect(totalRoofProjArea).toBeCloseTo(expectedFootprintArea, 4)
    expect(exteriorRoofAreaVsWall).toBeLessThan(1e-9)
    expect(exteriorRoofAreaVsF64).toBeLessThan(1e-5)

    // 2. Verify both gable end triangles in wallsMesh share bit-for-bit identical base vertices
    //    with wall tops (0.000 m gap), identical apex vertices with the roof ridge (0.000 m gap),
    //    and strictly horizontal outward normals.
    const wallPos = handle.wallsMesh!.geometry.getAttribute('position')
    const wallNorm = handle.wallsMesh!.geometry.getAttribute('normal')
    const wallIdx = handle.wallsMesh!.geometry.getIndex()!
    let gableTriCount = 0
    for (let t = 0; t + 2 < wallIdx.count; t += 3) {
      const ids = [wallIdx.getX(t), wallIdx.getX(t + 1), wallIdx.getX(t + 2)]
      const ys = ids.map((id) => wallPos.getY(id))
      if (Math.max(...ys) <= eaveY + 1e-3) continue
      gableTriCount++
      for (const id of ids) {
        const vx = wallPos.getX(id)
        const vy = wallPos.getY(id)
        const vz = wallPos.getZ(id)
        expect(Math.abs(wallNorm.getY(id))).toBeLessThan(1e-5)
        if (Math.abs(vy - eaveY) < 1e-4) {
          expect(minDistToWallTop(vx, vy, vz)).toBe(0)
        } else {
          const minRidgeGap = Math.min(
            ...ridgeVerts.map((rv) => Math.hypot(vx - rv[0], vy - rv[1], vz - rv[2])),
          )
          expect(minRidgeGap).toBe(0)
        }
      }
    }
    expect(gableTriCount).toBe(2)

    handle.dispose()
  })

  test('D2-R3 R3-N1: unequal-lobe pinched polygon (10x6 + 3x2 = 66m^2) emits exact 66.00m^2 cap area and 0m^2 exterior area across rotations, windings, and start vertices', () => {
    // Large lobe [0..10]x[0..6] (60 m^2) + small lobe [10..13]x[6..8] (6 m^2) pinched at (10, 6)
    const basePinched: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 6],
      [13, 6],
      [13, 8],
      [10, 8],
      [10, 6],
      [0, 6],
    ]

    const anglesDeg = [0, 17, 90, 143, 225]
    for (const deg of anglesDeg) {
      const rad = (deg * Math.PI) / 180
      const cos = Math.cos(rad)
      const sin = Math.sin(rad)
      const rotated: [number, number][] = basePinched.map(([x, z]) => [
        x * cos - z * sin,
        x * sin + z * cos,
      ])

      for (const reverse of [false, true]) {
        const oriented = reverse ? [...rotated].reverse() : rotated
        for (let shift = 0; shift < oriented.length; shift++) {
          const shifted = [...oriented.slice(shift), ...oriented.slice(0, shift)]
          const handle = buildSurroundingMassing([
            {
              id: `unequal_pinch_${deg}_${reverse ? 'cw' : 'ccw'}_${shift}`,
              footprint: shifted,
              baseElevationM: 0,
              heightM: 6,
              roofStyle: 'flat',
            },
          ])

          expect(handle.buildingCount).toBe(1)
          expect(handle.roofsMesh).not.toBeNull()
          const pos = handle.roofsMesh!.geometry.getAttribute('position')
          const idx = handle.roofsMesh!.geometry.getIndex()!

          let totalCapArea = 0
          let exteriorArea = 0
          const barySamples: readonly [number, number, number][] = [
            [1 / 3, 1 / 3, 1 / 3],
            [0.5, 0.25, 0.25],
            [0.25, 0.5, 0.25],
            [0.25, 0.25, 0.5],
            [0.7, 0.15, 0.15],
            [0.15, 0.7, 0.15],
            [0.15, 0.15, 0.7],
          ]

          for (let t = 0; t + 2 < idx.count; t += 3) {
            const a = idx.getX(t)
            const b = idx.getX(t + 1)
            const c = idx.getX(t + 2)
            const ax = pos.getX(a)
            const az = pos.getZ(a)
            const bx = pos.getX(b)
            const bz = pos.getZ(b)
            const cx = pos.getX(c)
            const cz = pos.getZ(c)
            const triArea = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) * 0.5
            totalCapArea += triArea

            let outsideCount = 0
            for (const [wa, wb, wc] of barySamples) {
              const px = wa * ax + wb * bx + wc * cx
              const pz = wa * az + wb * bz + wc * cz
              if (!pointInPoly2D(px, pz, rotated)) {
                outsideCount++
              }
            }
            if (outsideCount > 0) {
              exteriorArea += (triArea * outsideCount) / barySamples.length
            }
          }

          expect(totalCapArea).toBeCloseTo(66.0, 2)
          expect(exteriorArea).toBe(0)
          handle.dispose()
        }
      }
    }
  })

  test('SiteNode schema accepts surroundingBuildings while preserving legacy sites', () => {
    const legacy = SiteNode.parse({ name: 'Legacy site' })
    expect(legacy.surroundingBuildings).toBeUndefined()

    const parsed = SiteNode.parse({
      name: 'Dubai Coast',
      surroundingBuildings: [
        {
          id: 'ctx_1',
          footprint: [
            [40, 280],
            [60, 280],
            [60, 300],
            [40, 300],
          ],
          baseElevationM: 1.5,
          heightM: 22,
          roofStyle: 'flat',
        },
      ],
    })
    expect(parsed.surroundingBuildings).toHaveLength(1)
  })
})

test('plots stay clear of a road corridor along its whole length', () => {
  const lot: [number, number][] = [
    [-20, -20],
    [20, -20],
    [20, 20],
    [-20, 20],
  ]
  const env = { surround: 'flat' }
  const [from, to, z, hw] = [180, 430, 75, 6]
  const shore = resolveWaterShore(null, lot, null)
  const plots = [{ id: 'house', baseElevationM: 0, heightM: 5, footprint: lot }]
  const before = buildSchematicSurroundings(shore, plots, null, env)!
  const after = buildSchematicSurroundings(shore, plots, null, env, {
    roadCorridors: [
      { hw, minX: from, maxX: to, minZ: z - hw, maxZ: z + hw, segs: [[from, z, to, z]] },
    ],
  })!
  const collisions = (mesh: Mesh) => {
    const p = mesh.geometry.getAttribute('position')
    let count = 0
    for (let i = 0; i < p.count; i += 8) {
      const xs = [p.getX(i), p.getX(i + 2)]
      const zs = [p.getZ(i), p.getZ(i + 2)]
      if (
        Math.max(...xs) > from &&
        Math.min(...xs) < to &&
        Math.min(...zs) < z + 7.5 &&
        Math.max(...zs) > z - 7.5
      )
        count++
    }
    return count
  }
  expect(collisions(before)).toBeGreaterThan(0)
  expect(collisions(after)).toBe(0)
  for (const mesh of [before, after]) {
    mesh.geometry.dispose()
    mesh.material.dispose()
  }
})

test('schematic belts stay inland, outside authored blocks and inside the fog limit in one static draw', () => {
  const lot: [number, number][] = [
    [-240, -200],
    [240, -200],
    [240, 340],
    [-240, 340],
  ]
  const water = {
    levelM: -2.4,
    extent: 'coast',
    shoreDirection: 'north',
    shoreOffsetM: -188,
    shoreStyle: 'beach',
  } as const
  const shore = resolveWaterShore(null, lot, water)
  const blocks: SurroundingBuildingMass[] = [
    {
      id: 'authored',
      baseElevationM: 2,
      heightM: 12,
      footprint: [
        [-240, 300],
        [240, 300],
        [240, 740],
        [-240, 740],
      ],
    },
  ]
  const env = { surround: 'flat' }
  const mesh = buildSchematicSurroundings(shore, blocks, water, env)!
  const pos = mesh.geometry.getAttribute('position')
  expect(mesh.geometry.groups).toHaveLength(0)
  expect(mesh.geometry.index!.count / 3).toBeLessThan(10000)
  expect(mesh.castShadow).toBe(false)
  expect(mesh.userData.pascalExport).toBe('strip')
  const belts = new Set<number>()
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i),
      z = pos.getZ(i)
    const r = Math.hypot(x - shore.cx, z - shore.cz)
    expect(r).toBeGreaterThan(shore.lotRadius)
    expect(r).toBeLessThan(2500)
    expect(z).toBeGreaterThan(230)
    expect(Math.abs(x) < 240 && z >= 300 && z <= 740).toBe(false)
    belts.add(r < 790 ? 0 : r < 1390 ? 1 : 2)
  }
  expect(belts.size).toBe(3)
  expect(buildSchematicSurroundings(shore, [], water, env)).toBeNull()
  expect(buildSchematicSurroundings({ ...shore, mode: 'island' }, blocks, water, env)).toBeNull()
  mesh.geometry.dispose()
  mesh.material.dispose()
})

test('coastal fabric fills in gradually from an offset focus, with villas before towers', () => {
  const focusCenter = [105, -75] as const
  const water = {
    extent: 'coast',
    shoreStyle: 'beach',
    levelM: 0,
    azimuthDeg: 35,
    shoreOffsetM: 0,
  } as const
  const shore = resolveWaterShore(
    null,
    [
      [-130, -140],
      [130, -140],
      [130, 140],
      [-130, 140],
    ],
    water,
  )
  const blocks: SurroundingBuildingMass[] = [
    {
      id: 'villa',
      footprint: [
        [-25, 210],
        [10, 210],
        [10, 240],
        [-25, 240],
      ],
      baseElevationM: 3,
      heightM: 8,
    },
  ]
  const env = { surround: 'flat' }
  const mesh = buildSchematicSurroundings(shore, blocks, water, env, { focusCenter })!
  const pos = mesh.geometry.getAttribute('position')
  const colors = mesh.geometry.getAttribute('color')
  const villas: number[] = [],
    city: number[] = [],
    towers: number[] = []
  const counts = [0, 0, 0]
  for (let i = 0; i < pos.count; i += 8) {
    const x = (pos.getX(i) + pos.getX(i + 2)) / 2
    const z = (pos.getZ(i) + pos.getZ(i + 2)) / 2
    const d = Math.hypot(x - focusCenter[0], z - focusCenter[1])
    const inland = shore.shoreCoord - x * shore.dirX - z * shore.dirZ
    const h = pos.getY(i + 4) - 3
    for (let j = i; j < i + 4; j++) {
      const setback = shore.shoreCoord - pos.getX(j) * shore.dirX - pos.getZ(j) * shore.dirZ
      expect(setback).toBeGreaterThanOrEqual(65)
    }
    if (inland < 160) villas.push(h)
    else if (inland < 480) city.push(h)
    if (h > 45) {
      expect(d).toBeGreaterThan(750)
      expect(inland).toBeGreaterThan(420)
      towers.push(h)
    }
    if (d < 900) {
      expect(colors.getX(i + 4)).toBeGreaterThan(0.45)
      expect(colors.getX(i)).toBeLessThan(colors.getX(i + 4))
    }
    if (d >= 220 && d < 760) counts[Math.floor((d - 220) / 180)]!++
  }
  // Normalize counts by annular area within the same fine street grid.
  const [inner, transition, outer] = counts.map((n, i) => n / (310 + 180 * i))
  expect(inner!).toBeGreaterThan(0)
  expect(transition!).toBeGreaterThan(inner!)
  expect(outer!).toBeGreaterThan(transition!)
  expect(villas.length).toBeGreaterThan(12)
  expect(Math.min(...villas)).toBeGreaterThanOrEqual(5)
  expect(Math.max(...villas)).toBeLessThanOrEqual(11)
  expect(Math.min(...city)).toBeGreaterThanOrEqual(10)
  expect(Math.max(...city)).toBeLessThanOrEqual(28)
  expect(Math.max(...towers)).toBeGreaterThan(100)
  expect(Math.max(...towers)).toBeLessThanOrEqual(160)
  const inland = buildSchematicSurroundings({ ...shore, mode: 'lot' }, blocks, null, env)!
  expect(inland.geometry.index!.count / 3).toBeLessThanOrEqual(12000)
  expect(inland.geometry.groups).toHaveLength(0)
  for (const item of [mesh, inland]) {
    item.geometry.dispose()
    item.material.dispose()
  }
})
