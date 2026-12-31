import { afterEach, describe, expect, test } from 'bun:test'
import { type AnyNode, RoofCovering, RoofNode, RoofSegmentNode } from '@pascal-app/core'
import { generateRoofSegmentGeometry } from '@pascal-app/viewer'
import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Vector3,
} from 'three'
import { createRoofShellCapGeometry } from './covering-caps'
import {
  createRoofCoveringMaterial,
  RoofCoveringDetail,
  supportsRoofCovering,
} from './covering-detail'
import { createStandingSeamGeometry, type SeamCovering } from './covering-seams'
import { roofCreases, roofFacets } from './covering-surface'

type Triple = [number, number, number]
const owned: Array<{ dispose(): void }> = []
afterEach(() => {
  for (const item of owned.splice(0)) item.dispose()
})
const keep = <T extends { dispose(): void }>(item: T): T => {
  owned.push(item)
  return item
}

/** A shell written out by hand: every triangle is covering (slot 3), metres. */
function shell(...faces: Triple[][]): BufferGeometry {
  const points = faces.flatMap((face) =>
    face.slice(2).flatMap((_, i) => [face[0]!, face[i + 1]!, face[i + 2]!]),
  )
  const geometry = keep(new BufferGeometry())
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(points.flat()), 3))
  // Plan metres, so a point's own texture coordinate is easy to state below.
  geometry.setAttribute(
    'uv',
    new BufferAttribute(new Float32Array(points.flatMap(([x, , z]) => [x, z])), 2),
  )
  geometry.addGroup(0, points.length, 3)
  return geometry
}
// A 45° gable: ridge y=2 along x in [-4,4], eaves y=0 at z=±2.
const south: Triple[] = [
  [-4, 2, 0],
  [-4, 0, 2],
  [4, 0, 2],
  [4, 2, 0],
]
const north: Triple[] = [
  [4, 2, 0],
  [4, 0, -2],
  [-4, 0, -2],
  [-4, 2, 0],
]
const seam = (options: Partial<SeamCovering> = {}) =>
  RoofCovering.parse({ profile: 'standing-seam', width: 0.5, ...options }) as SeamCovering

function vertices(geometry: BufferGeometry): Vector3[] {
  const position = geometry.getAttribute('position')
  return Array.from({ length: position.count }, (_, i) =>
    new Vector3().fromBufferAttribute(position, i),
  )
}
function expectSound(geometry: BufferGeometry) {
  const points = vertices(geometry)
  const normal = geometry.getAttribute('normal')
  const index = geometry.index!
  expect(points.every((p) => p.toArray().every(Number.isFinite))).toBe(true)
  let inverted = 0
  for (let i = 0; i < index.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => index.getX(i + k)) as Triple
    const face = points[b]!.clone().sub(points[a]!).cross(points[c]!.clone().sub(points[a]!))
    if (face.length() < 1e-9) continue
    const shaded = [a, b, c].reduce(
      (sum, k) => sum.add(new Vector3().fromBufferAttribute(normal, k)),
      new Vector3(),
    )
    if (face.dot(shaded) <= 0) inverted++
  }
  // Every face is front-facing the way it is shaded: single-sided roof finishes draw it.
  expect(inverted).toBe(0)
}
/** Height above the gable's own planes, positive outside. */
const lift = (p: Vector3) => (p.y - 2 + Math.abs(p.z)) / Math.SQRT2

describe('raised seams on the finished shell', () => {
  test('run straight down both slopes at the asked spacing and height, lined up at the ridge', () => {
    const geometry = keep(createStandingSeamGeometry(shell(south, north), seam({ relief: 0.03 }))!)
    expectSound(geometry)
    const crowns = vertices(geometry).filter((p) => lift(p) > 0.0299)
    expect(Math.max(...crowns.map(lift))).toBeCloseTo(0.03, 4)
    const lines = (sign: number) =>
      [
        ...new Set(crowns.filter((p) => p.z * sign > 0).map((p) => Math.round(p.x / 0.05) * 0.05)),
      ].sort((a, b) => a - b)
    // 8 m in 0.5 m bays; the two rake seams would hang over the edge and are left out.
    expect(lines(1)).toHaveLength(15)
    expect(lines(1)).toEqual(lines(-1))
    for (const [i, x] of lines(1).entries()) expect(x).toBeCloseTo(-3.5 + i * 0.5, 5)
    // Closed just short of ridge and eave, never past them.
    for (const p of vertices(geometry)) {
      expect(Math.abs(p.z)).toBeLessThan(2)
      expect(p.y).toBeLessThan(2)
    }
  })

  test('stop at an opening and never cross a valley or a missing part of the shell', () => {
    // The south slope with a 2 m hole at x in [-1,1], from y=1.5 down to y=0.5.
    const band = (x0: number, x1: number, z0: number, z1: number): Triple[] => [
      [x0, 2 - z0, z0],
      [x0, 2 - z1, z1],
      [x1, 2 - z1, z1],
      [x1, 2 - z0, z0],
    ]
    const geometry = keep(
      createStandingSeamGeometry(
        shell(band(-4, -1, 0, 2), band(1, 4, 0, 2), band(-1, 1, 0, 0.5), band(-1, 1, 1.5, 2)),
        seam(),
      )!,
    )
    expectSound(geometry)
    const inHole = vertices(geometry).filter((p) => Math.abs(p.x) < 0.98 && p.z > 0.5 && p.z < 1.5)
    expect(inHole).toHaveLength(0)
    expect(vertices(geometry).some((p) => Math.abs(p.x) < 0.9 && p.z > 1.55)).toBe(true)
  })

  test('texture coordinates continue the shell under every seam', () => {
    const geometry = keep(createStandingSeamGeometry(shell(south, north), seam())!)
    const uv = geometry.getAttribute('uv')
    for (const [i, p] of vertices(geometry).entries()) {
      // Within the unrolled height of one seam of the point below it.
      expect(Math.abs(uv.getX(i) - p.x)).toBeLessThan(0.05)
      expect(Math.abs(uv.getY(i) - p.z)).toBeLessThan(0.05)
    }
  })

  test('a level sheet has none, and a cone closes up without crowding its point', () => {
    const flat: Triple[] = [
      [0, 1, 0],
      [0, 1, 4],
      [4, 1, 4],
      [4, 1, 0],
    ]
    expect(createStandingSeamGeometry(shell(flat), seam({ caps: true }))).toBeNull()
    const ring = Array.from({ length: 48 }, (_, i): Triple => {
      const angle = (i / 48) * Math.PI * 2
      return [Math.cos(angle) * 2, 0, Math.sin(angle) * 2]
    })
    const cone = shell(...ring.map((p, i): Triple[] => [[0, 3, 0], ring[(i + 1) % 48]!, p]))
    const geometry = keep(
      createStandingSeamGeometry(cone, seam({ caps: true }), [{ x: 0, z: 0, radius: 2.05 }])!,
    )
    expectSound(geometry)
    const at = (radius: number) =>
      new Set(
        vertices(geometry)
          .filter((p) => Math.hypot(p.x, p.z) < radius)
          .map((p) => Math.floor(((Math.atan2(p.z, p.x) / (Math.PI * 2)) * 24 + 24) % 24)),
      ).size
    // 4π m round at 0.5 m is 24 seams at the eave, a quarter of them near the point.
    expect(at(2)).toBe(24)
    expect(at(0.35)).toBeLessThanOrEqual(7)
    // No roll follows the joints between the cone's own facets.
    expect(roofCreases(roofFacets(cone, [{ x: 0, z: 0, radius: 2.05 }]))).toHaveLength(0)
  })
})

describe('ridge and hip caps on any finished shell', () => {
  // Two 45° gables crossing: the wing runs along z from the main ridge out to z=5, ridge y=1.5.
  const wing: Triple[][] = [
    [
      [0, 1.5, 0.5],
      [0, 1.5, 5],
      [1.5, 0, 5],
      [1.5, 0, 2],
    ],
    [
      [0, 1.5, 5],
      [0, 1.5, 0.5],
      [-1.5, 0, 2],
      [-1.5, 0, 5],
    ],
  ]
  const cutSouth: Triple[][] = [
    [
      [-4, 2, 0],
      [-4, 0, 2],
      [-1.5, 0, 2],
      [0, 1.5, 0.5],
      [0, 2, 0],
    ],
    [
      [0, 2, 0],
      [0, 1.5, 0.5],
      [1.5, 0, 2],
      [4, 0, 2],
      [4, 2, 0],
    ],
  ]
  const crossed = () => shell(...cutSouth, north, ...wing)

  test('a crossing wing keeps both ridges, whole, and no valley', () => {
    const creases = roofCreases(roofFacets(crossed()))
    expect(creases.every((crease) => crease.kind === 'ridge')).toBe(true)
    const runs = creases.map(({ a, b }) => [a.y, b.y, a.distanceTo(b)].map((v) => +v.toFixed(3)))
    expect(runs.sort((p, q) => q[2]! - p[2]!)).toEqual([
      [2, 2, 8],
      [1.5, 1.5, 4.5],
    ])
  })

  test.each(['tile', 'clay', 'slate'] as const)(
    '%s courses follow those ridges only',
    (profile) => {
      const covering = RoofCovering.parse({ profile, caps: true }) as Extract<
        RoofCovering,
        { profile: typeof profile }
      >
      const caps = keep(createRoofShellCapGeometry(crossed(), covering)!)
      for (const p of vertices(caps)) {
        const onMain = Math.abs(p.z) < 0.25 && Math.abs(p.y - 2) < 0.3
        const onWing = Math.abs(p.x) < 0.25 && Math.abs(p.y - 1.5) < 0.3 && p.z > 0.4
        expect(onMain || onWing).toBe(true)
      }
      expect(createRoofShellCapGeometry(crossed(), { ...covering, caps: undefined })).toBeNull()
    },
  )

  test('the metal roll stands above the seams, which stop clear of its flange', () => {
    const bare = keep(createStandingSeamGeometry(shell(south, north), seam({ relief: 0.05 }))!)
    const rolled = keep(
      createStandingSeamGeometry(shell(south, north), seam({ relief: 0.05, caps: true }))!,
    )
    expectSound(rolled)
    expect(Math.max(...vertices(bare).map((p) => p.y))).toBeLessThan(2.03)
    expect(Math.max(...vertices(rolled).map((p) => p.y))).toBeGreaterThan(2.07)
    // Between the flange's edge (0.12 m down the slope) and the seams' folded ends, nothing stands.
    const standing = vertices(rolled).filter((p) => {
      const down = Math.abs(p.z) * Math.SQRT2
      return down > 0.09 && down < 0.129 && lift(p) > 0.01
    })
    expect(standing).toHaveLength(0)
  })

  test('a mansard break takes a metal roll but no ridge tiles', () => {
    const upper: Triple[] = [
      [-4, 2, 0],
      [-4, 1.5, 1],
      [4, 1.5, 1],
      [4, 2, 0],
    ]
    const lower: Triple[] = [
      [-4, 1.5, 1],
      [-4, 0, 1.4],
      [4, 0, 1.4],
      [4, 1.5, 1],
    ]
    const both = shell(upper, lower)
    expect(roofCreases(roofFacets(both)).map((crease) => crease.kind)).toEqual(['break'])
    const tile = RoofCovering.parse({ profile: 'tile', caps: true })
    if (tile.profile === 'standing-seam') throw new Error('narrowing')
    expect(createRoofShellCapGeometry(both, tile)).toBeNull()
    expectSound(keep(createStandingSeamGeometry(both, seam({ caps: true }))!))
  })
})

describe('on native segments and textured finishes', () => {
  const native = (options: Record<string, unknown>) => {
    const node = RoofSegmentNode.parse({
      id: 'rseg_seam',
      width: 8,
      depth: 6,
      pitch: 40,
      ...options,
    })
    return keep(generateRoofSegmentGeometry(node, { [node.id]: node } as Record<string, AnyNode>))
  }

  test.each(['gable', 'hip', 'shed', 'gambrel', 'dutch', 'mansard'] as const)(
    '%s takes lean, sound seams',
    (roofType) => {
      const geometry = keep(createStandingSeamGeometry(native({ roofType }), seam({ caps: true }))!)
      expectSound(geometry)
      expect(geometry.index!.count / 3).toBeLessThan(12_000)
    },
  )

  test('a trimmed gable keeps its ridge only where the roof is left', () => {
    const full = roofCreases(roofFacets(native({ roofType: 'gable' })))
    const cut = roofCreases(roofFacets(native({ roofType: 'gable', trim: { left: 2 } })))
    expect(full).toHaveLength(1)
    expect(cut).toHaveLength(1)
    expect(cut[0]!.length).toBeLessThan(full[0]!.length - 1.5)
  })

  test('a textured PBR roof keeps its own shared material, with one extra mesh wearing it', () => {
    const map = keep(new DataTexture(new Uint8Array([90, 95, 100, 255]), 1, 1))
    const materials = Array.from({ length: 7 }, () => keep(new MeshStandardMaterial({ map })))
    const source = native({ roofType: 'hip' })
    const mesh = new Mesh(source, materials)
    const camera = new PerspectiveCamera()
    camera.position.set(0, 8, 0)
    expect(createRoofCoveringMaterial(materials[3]!, seam())).toBeNull()
    for (const covering of [
      seam({ caps: true }),
      RoofCovering.parse({ profile: 'slate', caps: true }),
    ]) {
      const detail = new RoofCoveringDetail(mesh, materials, covering)
      detail.update(camera)
      expect(mesh.material).toBe(materials)
      expect(mesh.geometry).toBe(source)
      expect(mesh.children).toHaveLength(1)
      const raised = mesh.children[0] as Mesh
      expect(raised.visible).toBe(true)
      expect(raised.material).toBe(materials[3]!)
      camera.position.y = 400
      detail.update(camera)
      expect(raised.visible).toBe(false)
      camera.position.y = 8
      detail.dispose()
      expect(mesh.children).toHaveLength(0)
    }
    expect(materials[3]!.map).toBe(map)
  })

  test('sheet metal is supported on cones and beside flat parts; courses still are not', () => {
    for (const roofType of ['conical', 'flat'] as const) {
      const segment = RoofSegmentNode.parse({ roofType })
      expect(supportsRoofCovering(segment, 'standing-seam')).toBe(true)
      expect(supportsRoofCovering(segment, 'slate')).toBe(false)
    }
    expect(
      supportsRoofCovering(RoofSegmentNode.parse({ roofType: 'barrel' }), 'standing-seam'),
    ).toBe(false)
  })

  test('the schema gives sheet metal its own defaults and leaves the courses alone', () => {
    expect(RoofNode.parse({ covering: { profile: 'standing-seam' } }).covering).toEqual({
      profile: 'standing-seam',
      width: 0.55,
      relief: 0.025,
      distance: 60,
    })
    expect(RoofNode.parse({ covering: { profile: 'slate' } }).covering).toEqual({
      profile: 'slate',
      width: 0.3,
      course: 0.32,
      relief: 0.008,
      distance: 20,
    })
    expect(() => seam({ relief: 0.06 })).toThrow()
    expect(() => seam({ width: 0.1 })).toThrow()
  })
})
