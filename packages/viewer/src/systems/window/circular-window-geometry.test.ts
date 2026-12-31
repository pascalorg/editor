// @ts-expect-error — bun:test is provided by the Bun runtime.
import { describe, expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  OPENING_CASING_PROUD,
  sceneRegistry,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { buildOpeningCasingMeshes } from '../wall/opening-casing-geometry'
import { generateExtrudedWall } from '../wall/wall-geometry'
import { buildPlainWindowGeometry, buildWindowDraft } from './window-recipe'
import { buildWindowPreviewMesh } from './window-system'

const WALL = 0.2
const FRAME = 0.05
const round = (patch: Partial<WindowNode> = {}) =>
  WindowNode.parse({
    id: 'window_round',
    position: [2, 1.4, 0],
    width: 1.2,
    height: 1.2,
    frameThickness: FRAME,
    openingShape: 'circle',
    ...patch,
  })
const meshes = (node: WindowNode) => {
  const found: THREE.Mesh[] = []
  buildWindowDraft(node, { wallThickness: WALL }).traverse((part) => {
    if (part instanceof THREE.Mesh) found.push(part)
  })
  return found
}
const named = (node: WindowNode, part: 'frame' | 'glass' | 'bar') =>
  meshes(node).filter(({ name }) => name === `window-circular-${part}`)
const corners = ({ geometry }: THREE.Mesh) => {
  const position = geometry.getAttribute('position')
  return Array.from({ length: position.count }, (_, i) =>
    new THREE.Vector3().fromBufferAttribute(position, i),
  )
}
/** Signed volume: right only when a body is closed and every face looks out. */
const volume = (mesh: THREE.Mesh) => {
  const p = corners(mesh)
  let sum = 0
  for (let i = 0; i < p.length; i += 3) sum += p[i]!.dot(p[i + 1]!.clone().cross(p[i + 2]!))
  return sum / 6
}
/** Area of the 64-sided round the builders draw, over that of its square. */
const ROUND = 32 * Math.sin((2 * Math.PI) / 64)

describe('round window', () => {
  test('is a closed ring through the wall round one closed pane', () => {
    const [frame] = named(round(), 'frame')
    expect(frame!.userData.slotId).toBe('frame')
    expect(volume(frame!)).toBeCloseTo(ROUND * (0.6 ** 2 - 0.55 ** 2) * WALL, 3)
    for (const { x, y, z } of corners(frame!)) {
      expect(Math.hypot(x, y)).toBeLessThan(0.6 + 1e-6)
      expect(Math.hypot(x, y)).toBeGreaterThan(0.55 * Math.cos(Math.PI / 64) - 1e-6)
      expect(Math.abs(z)).toBeLessThan(WALL / 2 + 1e-6)
    }
    const panes = named(round({ columnRatios: [1, 1], rowRatios: [1, 1] }), 'glass')
    expect(panes).toHaveLength(1)
    expect(panes[0]!.userData.slotId).toBe('glass')
    expect(volume(panes[0]!)).toBeCloseTo(ROUND * 0.554 ** 2 * 0.016, 5)
  })

  test('lays one upright picture over the pane, the same on both faces', () => {
    for (const height of [1.2, 1.8]) {
      const [pane] = named(round({ height }), 'glass')
      const uv = pane!.geometry.getAttribute('uv')
      const [rx, ry] = [0.554, height / 2 - 0.046]
      const seen = new THREE.Box2()
      for (const [i, { x, y }] of corners(pane!).entries()) {
        expect(uv.getX(i)).toBeCloseTo(0.5 + x / (2 * rx), 5)
        expect(uv.getY(i)).toBeCloseTo(0.5 + y / (2 * ry), 5)
        seen.expandByPoint(new THREE.Vector2(uv.getX(i), uv.getY(i)))
      }
      expect(seen.min.toArray()).toEqual([expect.closeTo(0, 5), expect.closeTo(0, 5)])
      expect(seen.max.toArray()).toEqual([expect.closeTo(1, 5), expect.closeTo(1, 5)])
    }
  })

  for (const [name, patch, bars] of [
    ['one pane', {}, 0],
    ['four panes', { columnRatios: [1, 1], rowRatios: [1, 1] }, 3],
    ['six panes', { columnRatios: [1, 1, 1], rowRatios: [1, 1] }, 5],
    ['uneven rows', { rowRatios: [1, 3] }, 1],
    ['an ellipse', { height: 1.8, columnRatios: [1, 1], rowRatios: [1, 1, 1] }, 5],
  ] as const)
    test(`${name}: ${bars} closed bars, cut to the inside of the ring`, () => {
      const node = round(patch as Partial<WindowNode>)
      const found = named(node, 'bar')
      expect(found).toHaveLength(bars)
      const [rx, ry] = [node.width / 2 - FRAME, node.height / 2 - FRAME]
      for (const bar of found) {
        expect(bar.userData.slotId).toBe('frame')
        expect(volume(bar)).toBeGreaterThan(0)
        for (const { x, y, z } of corners(bar)) {
          expect(Math.hypot(x / rx, y / ry)).toBeLessThan(1 + 1e-6)
          expect(Math.abs(z)).toBeLessThan(0.025 + 1e-6)
        }
      }
    })

  test('bars meet the ring at both ends and each other without crossing', () => {
    const bars = named(round({ columnRatios: [1, 1], rowRatios: [1, 1] }), 'bar')
    const boxes = bars.map((bar) => new THREE.Box3().setFromObject(bar))
    const [upright, left, right] = boxes
    // To the ring, less what the round falls away over half the bar's width.
    expect(upright!.max.y).toBeCloseTo(0.55, 2)
    expect(upright!.min.y).toBeCloseTo(-0.55, 2)
    expect(left!.min.x).toBeCloseTo(-0.55, 2)
    expect(right!.max.x).toBeCloseTo(0.55, 2)
    expect(left!.max.x).toBeCloseTo(upright!.min.x, 6)
    expect(right!.min.x).toBeCloseTo(upright!.max.x, 6)
  })

  test('rows are counted from the top', () => {
    const [bar] = named(round({ rowRatios: [1, 3] }), 'bar')
    expect(new THREE.Box3().setFromObject(bar!).min.y).toBeGreaterThan(0.2)
  })

  test('has no sill, stool or shutters, whatever the node asks for', () => {
    const node = round({
      sill: true,
      sillInterior: true,
      shutters: 'louvered',
      rollerShutter: 'box',
      columnRatios: [1, 1],
    })
    const result = buildPlainWindowGeometry({
      node,
      deps: { wallThickness: WALL } as never,
      detail: 'high',
      depsVersion: 'test',
    })
    expect(result.parts.map(({ materialSlot }) => materialSlot).sort()).toEqual(['frame', 'glass'])
    for (const { positions, normals, uvs } of result.parts) {
      expect(positions.length).toBeGreaterThan(0)
      for (const values of [positions, normals, uvs!])
        expect(values.every((value) => Number.isFinite(value))).toBe(true)
    }
  })

  test('sizes with no room for a pane or a bar draw what fits, and nothing broken', () => {
    for (const patch of [
      { width: 0.05, height: 0.05 },
      { width: 0.01, height: 0.01 },
      { frameThickness: 0 },
      { frameThickness: 3 },
      { columnRatios: Array(12).fill(1), rowRatios: Array(12).fill(1) },
      { columnRatios: [1, 1], columnDividerThickness: 2 },
      { columnRatios: [0, 0], rowRatios: [] },
    ] as Partial<WindowNode>[])
      for (const mesh of meshes(round(patch))) {
        const points = corners(mesh)
        expect(points.length).toBeGreaterThan(0)
        for (const p of points) expect(p.toArray().every(Number.isFinite)).toBe(true)
      }
  })

  test('a bare opening has no parts, and a type with no round form is a rectangle throughout', () => {
    expect(meshes(round({ openingKind: 'opening' }))).toHaveLength(0)
    for (const windowType of ['hopper', 'sliding', 'louvered'] as const)
      expect(named(round({ windowType }), 'frame')).toHaveLength(0)
  })

  test('is cased with a full ring on each face, glazed or bare', () => {
    for (const openingKind of ['window', 'opening'] as const) {
      const node = round({ openingKind, casingFaceA: true, casingFaceB: true, casingWidth: 0.08 })
      const rings = buildOpeningCasingMeshes(
        node,
        { thickness: WALL },
        new THREE.MeshBasicMaterial(),
      )
      expect(rings.map(({ userData }) => userData.slotId).sort()).toEqual(['casing-a', 'casing-b'])
      for (const ring of rings)
        for (const { x, y, z } of corners(ring)) {
          expect(Math.hypot(x, y)).toBeGreaterThan(0.6 * Math.cos(Math.PI / 64) - 1e-6)
          expect(Math.hypot(x, y)).toBeLessThan(0.68 + 1e-6)
          expect(Math.abs(z)).toBeGreaterThan(WALL / 2 - 1e-6)
          expect(Math.abs(z)).toBeLessThan(WALL / 2 + OPENING_CASING_PROUD + 1e-6)
        }
    }
  })

  test('the click proxy leaves the corners of the round to the wall', () => {
    for (const openingKind of ['window', 'opening'] as const) {
      const proxy = buildWindowPreviewMesh(round({ openingKind })).getObjectByName(
        'cutout',
      ) as THREE.Mesh
      const hit = (x: number, y: number) =>
        new THREE.Raycaster(
          new THREE.Vector3(x, y, 3),
          new THREE.Vector3(0, 0, -1),
        ).intersectObject(proxy).length
      expect(hit(0, 0)).toBeGreaterThan(0)
      expect(hit(0.55, 0.55)).toBe(0)
      expect(hit(-0.55, -0.55)).toBe(0)
    }
  })

  for (const openingKind of ['window', 'opening'] as const)
    test(`the wall is cut to the round for a ${openingKind}`, () => {
      const wall = WallNode.parse({
        id: 'wall_round_window',
        start: [0, 0],
        end: [4, 0],
        height: 2.6,
        thickness: WALL,
      })
      sceneRegistry.nodes.set(wall.id, new THREE.Mesh())
      try {
        const geometry = generateExtrudedWall(
          wall,
          [round({ openingKind, parentId: wall.id, wallId: wall.id })],
          calculateLevelMiters([wall]),
        )
        const cut = new THREE.Mesh(geometry.index ? geometry.toNonIndexed() : geometry)
        expect(volume(cut)).toBeCloseTo((4 * 2.6 - ROUND * 0.36) * WALL, 2)
      } finally {
        sceneRegistry.nodes.delete(wall.id)
      }
    })
})
