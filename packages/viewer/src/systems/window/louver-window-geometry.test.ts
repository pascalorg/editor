// @ts-expect-error — bun:test is provided by the Bun runtime.
import { describe, expect, test } from 'bun:test'
import { WindowNode } from '@pascal-app/core'
import * as THREE from 'three'
import { buildOpeningCutoutShape } from '../wall/opening-cutout-geometry'
import { louverLayout, louverMemberWidth } from './louver-window-geometry'
import { buildPlainWindowGeometry, buildWindowDraft } from './window-recipe'

const WALL = 0.2
const FRAME = 0.15
const louver = (patch: Record<string, unknown> = {}) =>
  WindowNode.parse({
    id: 'window_louver',
    windowType: 'louver',
    width: 1.2,
    height: 1.6,
    frameThickness: FRAME,
    sill: false,
    ...patch,
  })

type Deps = Parameters<typeof buildWindowDraft>[1]
const meshes = (node: WindowNode, deps: Deps = {}) => {
  const found: THREE.Mesh[] = []
  buildWindowDraft(node, { wallThickness: WALL, ...deps }).traverse((part) => {
    if (part instanceof THREE.Mesh) found.push(part)
  })
  return found
}
const part = (node: WindowNode, name: 'frame' | 'mullions' | 'slats', deps?: Deps) =>
  meshes(node, deps).find((mesh) => mesh.name === `window-louver-${name}`)
const corners = ({ geometry }: THREE.Mesh) => {
  const position = geometry.getAttribute('position')
  return Array.from({ length: position.count }, (_, i) =>
    new THREE.Vector3().fromBufferAttribute(position, i),
  )
}
/** Signed volume: right only when a body is closed and every face looks out. */
const volume = (points: THREE.Vector3[]) => {
  let sum = 0
  for (let i = 0; i < points.length; i += 3)
    sum += points[i]!.dot(points[i + 1]!.clone().cross(points[i + 2]!))
  return sum / 6
}
/** The triangles joined corner to corner: one body per slat. */
const bodies = (mesh: THREE.Mesh) => {
  const points = corners(mesh)
  const parent = new Map<string, string>()
  const key = ({ x, y, z }: THREE.Vector3) => [x, y, z].map((v) => Math.round(v * 1e5)).join()
  const root = (k: string): string => {
    let at = k
    while ((parent.get(at) ?? at) !== at) at = parent.get(at)!
    return at
  }
  for (let i = 0; i < points.length; i += 3) {
    const to = root(key(points[i]!))
    for (const p of [points[i + 1]!, points[i + 2]!]) parent.set(root(key(p)), to)
    parent.set(to, to)
  }
  const found = new Map<string, THREE.Vector3[]>()
  for (let i = 0; i < points.length; i += 3) {
    const k = root(key(points[i]!))
    found.set(k, [...(found.get(k) ?? []), points[i]!, points[i + 1]!, points[i + 2]!])
  }
  return [...found.values()]
}
/** How far a point stands outside the opening the wall is cut with, in metres (0 = inside). */
const outside = (node: WindowNode, inset = 0) => {
  const x = node.width / 2 - inset
  const y = node.height / 2 - inset
  const outline = buildOpeningCutoutShape(node, {
    left: -x,
    right: x,
    bottom: -y,
    top: y,
  }).getPoints(24)
  const edges = outline.map((a, i) => [a, outline[(i + 1) % outline.length]!] as const)
  return (p: THREE.Vector3) =>
    Math.max(
      0,
      ...edges
        .filter(([a, b]) => a.distanceTo(b) > 1e-6)
        .map(([a, b]) => ((p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x)) / a.distanceTo(b)),
    )
}

const SHAPES = [
  ['rectangle', { openingShape: 'rectangle' }],
  ['arch', { openingShape: 'arch', archHeight: 0.5 }],
  ['rounded', { openingShape: 'rounded', cornerRadius: 0.3 }],
  [
    'uneven corners',
    {
      openingShape: 'rounded',
      openingRadiusMode: 'individual',
      openingCornerRadii: [0, 0.4, 0.1, 0.25],
    },
  ],
  ['circle', { openingShape: 'circle', width: 1.4, height: 1.4 }],
  ['ellipse', { openingShape: 'circle', width: 1, height: 1.8 }],
  ['belfry', { openingShape: 'arch', archHeight: 1.5, width: 3, height: 10, columnRatios: [1, 1] }],
] as const

describe('louver window', () => {
  for (const [name, patch] of SHAPES) {
    test(`${name}: closed slats that stay in the opening, the wall and the frame`, () => {
      const node = louver(patch)
      const isOutside = outside(node)
      for (const mesh of meshes(node)) {
        expect(mesh.userData.slotId).toBe('frame')
        expect(volume(corners(mesh))).toBeGreaterThan(0)
        for (const p of corners(mesh)) {
          // A rounded cut has finer corners than the frame: under a tenth of a millimetre apart.
          expect(isOutside(p)).toBeLessThan(1e-4)
          expect(Math.abs(p.z)).toBeLessThan(WALL / 2 + 1e-6)
        }
      }
      const slats = part(node, 'slats')!
      const layout = louverLayout({ ...node, frameDepth: WALL }, node.height - 2 * FRAME)
      const each = bodies(slats)
      expect(each).toHaveLength(layout.count)
      for (const slat of each) expect(volume(slat)).toBeGreaterThan(0)
      // Slats stand behind the frame's faces, so nothing shares a plane.
      for (const p of corners(slats)) expect(Math.abs(p.z)).toBeLessThan(WALL * 0.45)
    })

    test(`${name}: every slat runs into the frame at both ends`, () => {
      const node = louver(patch)
      // Ends stand past the clear outline and short of the frame's outside.
      const pastClear = (() => {
        const inner =
          node.openingShape === 'arch'
            ? { ...node, archHeight: node.archHeight - FRAME }
            : node.openingRadiusMode === 'individual'
              ? {
                  ...node,
                  openingCornerRadii: node.openingCornerRadii.map((r) =>
                    Math.max(r - FRAME, 0),
                  ) as typeof node.openingCornerRadii,
                }
              : { ...node, cornerRadius: node.cornerRadius - FRAME }
        return outside({ ...inner, width: node.width, height: node.height }, FRAME)
      })()
      const slats = part(node, 'slats')!
      const normals = slats.geometry.getAttribute('normal')
      const ends = corners(slats).filter((_, i) => Math.abs(normals.getX(i)) > 0.99)
      expect(ends.length).toBeGreaterThan(0)
      for (const p of ends) {
        expect(pastClear(p)).toBeGreaterThan(0.0015)
        expect(pastClear(p)).toBeLessThan(FRAME)
      }
    })
  }

  test('no end of a slat or mullion lies in one of its faces, where the two would flicker', () => {
    for (const [, patch] of SHAPES)
      for (const [name, axis] of [
        ['slats', 'x'],
        ['mullions', 'y'],
      ] as const) {
        const mesh = part(louver({ columnRatios: [1, 1], ...patch }), name)!
        const normals = mesh.geometry.getAttribute('normal')
        const points = corners(mesh)
        for (let i = 0; i < points.length; i += 3) {
          const end = axis === 'x' ? normals.getX(i) : normals.getY(i)
          if (Math.abs(end) < 0.99) continue
          const [a, b, c] = [points[i]!, points[i + 1]!, points[i + 2]!]
          const face = b.clone().sub(a).cross(c.clone().sub(a))
          if (face.length() < 1e-9) continue
          expect(face.normalize()[axis] * end).toBeGreaterThan(0.01)
        }
      }
  })

  test('the frame is the ring between the opening and the clear outline', () => {
    const frame = part(louver(), 'frame')!
    expect(volume(corners(frame))).toBeCloseTo((1.2 * 1.6 - 0.9 * 1.3) * WALL, 3)
  })

  test('slats fall 42° toward the exterior on either face, or the angle asked for', () => {
    for (const [patch, degrees] of [
      [{}, 42],
      [{ louverAngleDeg: 30 }, 30],
      [{ louverAngleDeg: 60 }, 60],
    ] as const)
      for (const exteriorSign of [1, -1] as const) {
        const slats = part(louver(patch), 'slats', { exteriorSign })!
        const normals = slats.geometry.getAttribute('normal')
        // The broad faces hold the most area: read the slope from the largest upward one.
        const areas = new Map<string, number>()
        const points = corners(slats)
        for (let i = 0; i < points.length; i += 3) {
          if (normals.getY(i) <= 0) continue
          const k = `${normals.getY(i).toFixed(4)},${normals.getZ(i).toFixed(4)}`
          const area = points[i + 1]!.clone()
            .sub(points[i]!)
            .cross(points[i + 2]!.clone().sub(points[i]!))
            .length()
          areas.set(k, (areas.get(k) ?? 0) + area)
        }
        const [y, z] = [...areas]
          .sort((a, b) => b[1] - a[1])[0]![0]
          .split(',')
          .map(Number)
        expect((Math.atan2(Math.abs(z!), y!) * 180) / Math.PI).toBeCloseTo(degrees, 1)
        // The top of a slat faces up and out, so rain runs off it outside.
        expect(Math.sign(z!)).toBe(exteriorSign)
      }
  })

  test('pitch follows the opening and the wall, and there are always 6 to 32 slats', () => {
    const count = (patch: Record<string, unknown>, frameDepth: number) => {
      const node = louver(patch)
      return louverLayout({ ...node, frameDepth }, node.height - 2 * FRAME)
    }
    expect(count({}, 0.2).spacing).toBeCloseTo(0.12, 1)
    expect(count({ height: 15 }, 1).spacing).toBeCloseTo(0.55, 1)
    expect(count({ louverPitch: 0.25 }, 0.2).count).toBe(6)
    expect(count({ height: 10, louverPitch: 0.5 }, 0.2).count).toBe(19)
    expect(count({ height: 10, louverPitch: 0.01 }, 0.6).count).toBe(32)
    expect(count({ height: 0.3 }, 0.2).count).toBe(6)
  })

  test('by default no level sight line passes between two slats', () => {
    for (const [height, frameDepth] of [
      [1.6, 0.2],
      [1.4, 0.3],
      [10, 0.6],
      [15, 1],
    ] as const) {
      const node = louver({ height })
      const layout = louverLayout({ ...node, frameDepth }, height - 2 * FRAME)
      expect(layout.length * Math.sin(layout.angle)).toBeGreaterThan(layout.spacing)
    }
  })

  test('a slim window frame is thickened to carry slats; a heavier one is kept', () => {
    const inner = (patch: Record<string, unknown>) =>
      Math.min(
        ...corners(part(louver(patch), 'frame')!)
          .map((p) => Math.abs(p.x))
          .filter((x) => x > 0),
      )
    expect(louverMemberWidth({ width: 3, height: 10 })).toBeCloseTo(0.135, 6)
    expect(louverMemberWidth({ width: 0.3, height: 0.3 })).toBe(0.04)
    expect(inner({ frameThickness: 0.02 })).toBeCloseTo(0.6 - 0.054, 5)
    expect(inner({ frameThickness: 0.1 })).toBeCloseTo(0.5, 5)
  })

  test('columns stand mullions deeper than the slats, inside the frame faces', () => {
    expect(part(louver(), 'mullions')).toBeUndefined()
    const node = louver({ columnRatios: [1, 1, 1], columnDividerThickness: 0.06 })
    const mullions = bodies(part(node, 'mullions')!)
    expect(mullions).toHaveLength(3 - 1)
    const depth = (points: THREE.Vector3[]) => Math.max(...points.map((p) => Math.abs(p.z)))
    const slats = depth(corners(part(node, 'slats')!))
    for (const points of mullions) {
      expect(depth(points)).toBeGreaterThan(slats)
      expect(depth(points)).toBeLessThan(WALL / 2)
    }
    const middles = mullions
      .map((points) => new THREE.Box3().setFromPoints(points).getCenter(new THREE.Vector3()).x)
      .sort((a, b) => a - b)
    const bay = (0.9 - 2 * 0.06) / 3
    expect(middles[0]).toBeCloseTo(-(bay + 0.06) / 2, 5)
    expect(middles[1]).toBeCloseTo((bay + 0.06) / 2, 5)
  })

  test('draws as one opaque mesh on the frame slot, with no glass, under 6000 triangles', () => {
    for (const [, patch] of SHAPES) {
      const built = buildPlainWindowGeometry({
        node: louver(patch),
        deps: { wallThickness: WALL },
        detail: 'full',
        depsVersion: 'test',
      } as Parameters<typeof buildPlainWindowGeometry>[0])
      const { parts } = built
      expect(parts).toHaveLength(1)
      expect(parts[0]!.materialSlot).toBe('frame')
      const triangles = meshes(louver(patch)).reduce((n, m) => n + corners(m).length / 3, 0)
      expect(triangles).toBeLessThan(6000)
    }
  })

  test('keeps its sill, except on a round one, and a tiny opening is only its frame', () => {
    const names = (patch: Record<string, unknown>) => meshes(louver(patch)).map((m) => m.name)
    expect(names({ sill: true })).toContain('window-exterior-sill')
    expect(names({ sill: true, openingShape: 'circle', width: 1.4, height: 1.4 })).not.toContain(
      'window-exterior-sill',
    )
    expect(names({ width: 0.1, height: 0.1 })).toEqual(['window-louver-frame'])
  })

  test('other window types keep their glass', () => {
    for (const windowType of ['fixed', 'casement', 'awning', 'louvered'] as const)
      expect(meshes(louver({ windowType })).some((m) => m.userData.slotId === 'glass')).toBe(true)
  })
})
