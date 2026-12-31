import { afterEach, describe, expect, test } from 'bun:test'
import {
  sceneRegistry,
  toggleWindowOpenState,
  useInteractive,
  useScene,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { advanceWindowAnimations } from './window-animation-system'
import { poseWindowMovingParts } from './window-pose'
import { buildPlainWindowGeometry, buildWindowDraft } from './window-recipe'
import { buildWindowPreviewMesh } from './window-system'

const WALL = 0.3
const FRAME = 0.05
const round = (patch: Partial<WindowNode> = {}) =>
  WindowNode.parse({
    id: 'window_round_sash',
    width: 1.4,
    height: 1.4,
    frameThickness: FRAME,
    openingShape: 'circle',
    openingDirection: 'outward',
    ...patch,
  })
const SASH = {
  casement: 'casement-window-sash',
  awning: 'awning-window-sash',
  'tilt-turn': 'tilt-turn-window-sash',
} as const
type Moving = keyof typeof SASH

function draft(node: WindowNode, open = 0, exteriorSign: 1 | -1 = 1) {
  const root = buildWindowDraft(
    { ...node, operationState: open },
    { wallThickness: WALL, exteriorSign },
  )
  root.updateMatrixWorld(true)
  return { root, sash: root.getObjectByName(SASH[node.windowType as Moving])! }
}
function meshesOf(root: THREE.Object3D, keep: (mesh: THREE.Mesh) => boolean = () => true) {
  const found: THREE.Mesh[] = []
  root.traverse((part) => {
    if (part instanceof THREE.Mesh && keep(part)) found.push(part)
  })
  return found
}
/** Every corner of a mesh, in the window's own frame. */
function corners(mesh: THREE.Mesh) {
  const position = mesh.geometry.getAttribute('position')
  return Array.from({ length: position.count }, (_, i) =>
    new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld),
  )
}
const ringOf = (sash: THREE.Object3D) =>
  meshesOf(sash, ({ name }) => name === 'window-circular-frame')[0]!
const extreme = (points: THREE.Vector3[], axis: 'x' | 'y', sign: number) =>
  points.reduce((a, b) => (sign * b[axis] > sign * a[axis] ? b : a))

describe('round window sashes', () => {
  for (const windowType of ['casement', 'awning', 'tilt-turn'] as const)
    test(`${windowType}: the ring stays in the wall, the sash carries the glass and its bars`, () => {
      const node = round({ windowType, columnRatios: [1, 1], rowRatios: [1, 1], sashGrid: true })
      const { root, sash } = draft(node)
      const named = (name: string, under: THREE.Object3D) =>
        meshesOf(under, (mesh) => mesh.name === `window-circular-${name}`).length
      expect(named('frame', root)).toBe(2)
      expect(named('frame', sash)).toBe(1)
      for (const [name, count] of [
        ['glass', 1],
        ['bar', 3],
      ] as const) {
        expect(named(name, root)).toBe(count)
        expect(named(name, sash)).toBe(count)
      }
      expect(named('bar', draft({ ...node, sashGrid: undefined }).root)).toBe(0)
      expect(sash.getObjectByName('window-handle')).toBeDefined()
      expect(
        draft({ ...node, windowHandle: false }).sash.getObjectByName('window-handle'),
      ).toBeUndefined()

      const { groups } = buildPlainWindowGeometry({
        node,
        deps: { wallThickness: WALL } as never,
        detail: 'high',
        depsVersion: 'test',
      })
      expect(JSON.stringify(groups)).toContain(SASH[windowType])
    })

  for (const exterior of [1, -1] as const)
    for (const hingesSide of ['left', 'right'] as const)
      for (const openingDirection of ['outward', 'inward'] as const)
        test(`casement hinged ${hingesSide}, ${openingDirection}, exterior ${exterior}`, () => {
          const node = round({ windowType: 'casement', hingesSide, openingDirection })
          const face = exterior * (openingDirection === 'outward' ? 1 : -1)
          const free = hingesSide === 'left' ? 1 : -1
          const { sash } = draft(node, 1, exterior)
          expect(sash.rotation.x).toBe(0)
          expect(Math.abs(sash.rotation.y)).toBeCloseTo(Math.PI / 2)
          // Hung on an upright axis in the plane of the face it opens from.
          expect(sash.position.x * free).toBeLessThan(0)
          expect(sash.position.y).toBe(0)
          expect(sash.position.z).toBeCloseTo((face * WALL) / 2)
          const open = corners(ringOf(sash))
          // The free edge has swung a whole sash out from that face.
          const tip = Math.max(...open.map(({ z }) => face * z))
          expect(tip).toBeGreaterThan(WALL / 2 + 1)
          expect(extreme(open, 'y', 1).y).toBeCloseTo(0.7 - FRAME - 0.004, 5)
        })

  for (const [name, patch, bottomGoesOut] of [
    ['awning', { windowType: 'awning' }, true],
    ['awning reversed', { windowType: 'awning', awningDirection: 'down' }, false],
    ['awning inward', { windowType: 'awning', openingDirection: 'inward' }, false],
    ['tilt-turn', { windowType: 'tilt-turn' }, true],
  ] as const)
    for (const exterior of [1, -1] as const)
      test(`${name}, exterior ${exterior}: turns about the level axis through its middle`, () => {
        const { sash } = draft(round(patch as Partial<WindowNode>), 1, exterior)
        expect(sash.position.toArray()).toEqual([0, 0, 0])
        expect(sash.rotation.y).toBe(0)
        expect(THREE.MathUtils.radToDeg(Math.abs(sash.rotation.x))).toBeCloseTo(50)
        const open = corners(ringOf(sash))
        const out = exterior * (bottomGoesOut ? 1 : -1)
        const reach = 0.646 * Math.sin(THREE.MathUtils.degToRad(50))
        expect(extreme(open, 'y', -1).z * out).toBeGreaterThan(reach - 0.05)
        expect(extreme(open, 'y', 1).z * out).toBeLessThan(0.05 - reach)
        // The ends of the axis stay on their pins.
        for (const side of [-1, 1]) {
          const end = extreme(open, 'x', side)
          expect(end.x).toBeCloseTo(side * 0.646, 5)
          expect(Math.hypot(end.y, end.z)).toBeLessThan(0.035)
        }
      })

  test('a tilt-turn in turn mode hangs on its side hinges, into the room', () => {
    const { sash } = draft(round({ windowType: 'tilt-turn', tiltTurnMode: 'turn' }), 1)
    expect(Math.abs(sash.rotation.y)).toBeCloseTo(Math.PI / 2)
    expect(Math.min(...corners(ringOf(sash)).map(({ z }) => z))).toBeLessThan(-WALL / 2 - 1)
  })

  for (const [name, size] of [
    ['a porthole', { width: 0.4, height: 0.4 }],
    ['a window', { width: 1.4, height: 1.4 }],
    ['a rose', { width: 3, height: 3 }],
    ['a tall ellipse', { width: 0.9, height: 1.6 }],
    ['a wide ellipse', { width: 1.6, height: 0.9 }],
  ] as const)
    for (const windowType of ['casement', 'awning'] as const)
      test(`${name}, ${windowType}: clears its ring and its beads all the way open`, () => {
        const node = round({ windowType, ...size })
        const { root, sash } = draft(node)
        const [rx, ry] = [node.width / 2 - FRAME, node.height / 2 - FRAME]
        // The ring is drawn with 64 straight sides, which stand this far inside its ellipse.
        const flat = Math.cos(Math.PI / 64)
        const stops = meshesOf(root, (mesh) => mesh.name === 'window-circular-stop').map((mesh) => {
          const points = corners(mesh)
          const z = points.map((p) => p.z)
          return {
            from: Math.min(...z) + 1e-4,
            to: Math.max(...z) - 1e-4,
            angles: points.map((p) => Math.atan2(p.y / ry, p.x / rx)),
          }
        })
        expect(stops).toHaveLength(windowType === 'casement' ? 1 : 2)
        const moving = meshesOf(
          sash,
          ({ userData, parent }) =>
            userData.slotId !== 'hardware' || parent?.name === 'window-handle',
        )
        for (let step = 0; step <= 40; step++) {
          poseWindowMovingParts(node, root, step / 40)
          root.updateMatrixWorld(true)
          for (const mesh of moving)
            for (const { x, y, z } of corners(mesh)) {
              if (Math.abs(z) > WALL / 2 - 1e-6) continue
              const at = Math.hypot(x / rx, y / ry)
              if (at > flat) throw new Error(`in the ring at ${step}/40: ${at}`)
              if (Math.hypot(x / (rx - 0.012), y / (ry - 0.012)) < 1) continue
              const angle = Math.atan2(y / ry, x / rx)
              for (const { from, to, angles } of stops)
                if (z > from && z < to && angles.some((a) => Math.abs(a - angle) < 0.03))
                  throw new Error(`in a bead at ${step}/40`)
            }
        }
      })

  test('sizes with no room for a sash draw what fits, and nothing broken', () => {
    for (const windowType of ['casement', 'awning', 'tilt-turn'] as const)
      for (const patch of [
        { width: 0.05, height: 0.05 },
        { width: 0.16, height: 0.16 },
        { frameThickness: 0 },
        { frameThickness: 3 },
        { frameDepth: 0.01 },
      ])
        for (const mesh of meshesOf(draft(round({ windowType, ...patch }), 0.5).root))
          for (const p of corners(mesh)) expect(p.toArray().every(Number.isFinite)).toBe(true)
  })
})

describe('E on a round window', () => {
  const scene = useScene.getState()
  const interactive = useInteractive.getState()
  afterEach(() => {
    useScene.setState(scene)
    useInteractive.setState(interactive)
    sceneRegistry.nodes.delete('window_round_sash')
  })

  for (const [windowType, axis, full] of [
    ['casement', 'y', 90],
    ['awning', 'x', 50],
    ['tilt-turn', 'x', 50],
  ] as const)
    test(`${windowType}: opens smoothly in place, then closes`, () => {
      const node = round({ windowType })
      useScene.setState({ nodes: { [node.id]: node }, dirtyNodes: new Set() })
      useInteractive.setState({ windows: {}, windowAnimations: {} })
      const mesh = buildWindowPreviewMesh(node)
      sceneRegistry.nodes.set(node.id, mesh)
      const sash = mesh.getObjectByName(SASH[windowType])!
      const degrees = () => Math.abs(THREE.MathUtils.radToDeg(sash.rotation[axis]))
      const run = (start: number) => {
        const seen: number[] = []
        for (let t = 0; t <= 3000; t += 100) {
          advanceWindowAnimations(start + t)
          seen.push(degrees())
        }
        return seen
      }
      toggleWindowOpenState(node.id)
      const opening = run(1000)
      expect(opening[0]).toBeCloseTo(0)
      expect(opening.at(-1)).toBeCloseTo(full)
      expect(opening.some((value) => value > full * 0.2 && value < full * 0.8)).toBe(true)
      expect(opening).toEqual(opening.toSorted((a, b) => a - b))
      toggleWindowOpenState(node.id)
      expect(run(9000).at(-1)).toBeCloseTo(0)
      // Posed directly: the window is never rebuilt to move.
      expect(mesh.getObjectByName(SASH[windowType])).toBe(sash)
    })
})
