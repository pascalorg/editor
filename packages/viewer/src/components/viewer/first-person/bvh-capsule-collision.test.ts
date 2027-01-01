import { afterEach, describe, expect, test } from 'bun:test'
import { applyHeightPatch, createTerrainField } from '@pascal-app/core'
import * as THREE from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { Brush, Evaluator, SUBTRACTION } from 'three-bvh-csg'
import { computeBoundsTree, disposeBoundsTree, ExtendedTriangle } from 'three-mesh-bvh'
import {
  type StepCapsuleCollisionParams,
  stepCapsuleWithBvhCollisions,
} from './bvh-capsule-collision'
import { createTerrainColliderGeometry } from './terrain-collider'

type Vec3 = THREE.Vector3Tuple

const RADIUS = 0.25
const LENGTH = 0.8
/** Push-back settings of the live walkthrough controller. */
const LIVE = { maxIterations: 6, pushBackThreshold: 0.05, pushBackDamping: 0.1 }
const TIGHT = { ...LIVE, pushBackThreshold: 0.001 }

const made: THREE.Mesh[] = []

function track<T extends THREE.Mesh>(mesh: T): T {
  made.push(mesh)
  return mesh
}

afterEach(() => {
  for (const { geometry, material } of made.splice(0)) {
    geometry.disposeBoundsTree?.()
    geometry.dispose()
    for (const m of [material].flat()) m.dispose()
  }
})

function makeCollider(geometry: THREE.BufferGeometry, position: Vec3 = [0, 0, 0], rotationY = 0) {
  geometry.computeBoundsTree = computeBoundsTree
  geometry.disposeBoundsTree = disposeBoundsTree
  geometry.computeBoundsTree({ targetLeafSize: 12, strategy: 0 })
  const mesh = track(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial()))
  mesh.position.set(...position)
  mesh.rotation.y = rotationY
  mesh.updateMatrixWorld(true)
  return mesh
}

function makeBoxCollider(
  width: number,
  height: number,
  depth: number,
  position?: Vec3,
  rotationY?: number,
) {
  const box = new THREE.BoxGeometry(width, height, depth).toNonIndexed()
  return makeCollider(box, position, rotationY)
}

function makePlaneCollider(width: number, height: number, position?: Vec3, rotationY?: number) {
  return makeCollider(new THREE.PlaneGeometry(width, height).toNonIndexed(), position, rotationY)
}

/** Non-indexed triangle soup; `bake` transforms the vertices themselves. */
function makeSoupCollider(positions: number[], bake?: (geometry: THREE.BufferGeometry) => void) {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  bake?.(geometry)
  geometry.computeVertexNormals()
  return makeCollider(geometry)
}

function rescale(mesh: THREE.Mesh, scale: Vec3) {
  mesh.scale.set(...scale)
  mesh.updateMatrixWorld(true)
  return mesh
}

function tilt(mesh: THREE.Mesh, rotationX: number) {
  mesh.rotation.x = rotationX
  mesh.updateMatrixWorld(true)
  return mesh
}

/** Bakes `meshes` into one collider; `groups[i]` tags the vertices that come from `meshes[i]`. */
function mergeStaticMeshes(meshes: THREE.Mesh[], groups?: number[]): THREE.Mesh {
  const parts = meshes.map((m) => {
    m.updateMatrixWorld(true)
    const cloned = (m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone()).applyMatrix4(
      m.matrixWorld,
    )
    const clean = new THREE.BufferGeometry()
    clean.setAttribute('position', cloned.getAttribute('position'))
    clean.computeVertexNormals()
    cloned.dispose()
    return clean
  })
  const merged = mergeGeometries(parts, false)
  if (groups) {
    merged.userData.colliderVertexSourceGroups = Int32Array.from(
      parts.flatMap((p, i) => Array(p.getAttribute('position').count).fill(groups[i])),
    )
  }
  for (const p of parts) p.dispose()
  return makeCollider(merged)
}

function subtract(outer: Vec3, cut: Vec3): THREE.Mesh {
  const outerBrush = track(new Brush(new THREE.BoxGeometry(...outer)))
  const cutBrush = track(new Brush(new THREE.BoxGeometry(...cut)))
  cutBrush.updateMatrixWorld(true)
  return track(new Evaluator().evaluate(outerBrush, cutBrush, SUBTRACTION))
}

interface Run extends Partial<StepCapsuleCollisionParams> {
  at: Vec3
  /** Input velocity, written again before every step like a held key. */
  hold?: Vec3
  /** Velocity before the first step only: later steps keep what the solver left. */
  launch?: Vec3
  frames?: number
  each?: (position: THREE.Vector3, velocity: THREE.Vector3, frame: number) => void
}

function simulate(
  colliderMeshes: THREE.Mesh[],
  { at, hold, launch = [0, 0, 0], frames = 1, each, ...params }: Run,
) {
  const position = new THREE.Vector3(...at)
  const velocity = new THREE.Vector3(...launch)
  for (let frame = 1; frame <= frames; frame += 1) {
    if (hold) velocity.set(...hold)
    stepCapsuleWithBvhCollisions({
      position,
      velocity,
      colliderMeshes,
      capsuleRadius: RADIUS,
      capsuleLength: LENGTH,
      delta: 1 / 60,
      ...params,
    })
    each?.(position, velocity, frame)
  }
  return { position, velocity }
}

function pushQuad(out: number[], a: Vec3, b: Vec3, c: Vec3, d: Vec3) {
  out.push(...a, ...b, ...c, ...a, ...c, ...d)
}

/** 6x3x1 m box whose front right edge is split at mid height, with panes welded to that edge. */
function splitBoxWithPanes(includeSecondSplitPane: boolean): number[] {
  const tris: number[] = []
  const bl: Vec3 = [-3, -1.5, 0.5]
  const br: Vec3 = [3, -1.5, 0.5]
  const mid: Vec3 = [3, 0, 0.5]
  const tr: Vec3 = [3, 1.5, 0.5]
  const tl: Vec3 = [-3, 1.5, 0.5]
  const bbl: Vec3 = [-3, -1.5, -0.5]
  const bbr: Vec3 = [3, -1.5, -0.5]
  const btr: Vec3 = [3, 1.5, -0.5]
  const btl: Vec3 = [-3, 1.5, -0.5]

  // Right, Left, Back, Top, Bottom faces of 6x3x1 m box
  pushQuad(tris, br, bbr, btr, tr) // right face has half-edge tr -> br
  pushQuad(tris, bbl, bl, tl, btl)
  pushQuad(tris, bbr, bbl, btl, btr)
  pushQuad(tris, tl, tr, btr, btl)
  pushQuad(tris, bbl, bbr, br, bl)

  // Front face with right-edge T-junction split at `mid = (3, 0, 0.5)`
  tris.push(...tl, ...bl, ...tr)
  tris.push(...bl, ...br, ...mid)
  tris.push(...bl, ...mid, ...tr)

  // 1x3 m exterior pane sharing full edge in opposite direction (`br -> tr`) so fwd === rev cancels
  pushQuad(tris, br, tr, [4, 1.5, 0.5], [4, -1.5, 0.5])
  if (includeSecondSplitPane) {
    // Optional second exterior pane canceling both split edges (`tr -> mid` and `mid -> br`) too
    pushQuad(tris, tr, mid, [3, 0, 1.5], [3, 1.5, 1.5])
    pushQuad(tris, mid, br, [3, -1.5, 1.5], [3, 0, 1.5])
  }
  return tris
}

describe('stepCapsuleWithBvhCollisions', () => {
  test.each([
    [0.008, 2],
    [0.008, 5],
    [0.008, 12],
    [0.038, 5],
    [0.038, 12],
    [0.12, 5],
    [0.12, 12],
    [0.3, 5],
    [0.3, 12],
  ])('blocks capsule across thickness=%sm at speed=%sm/s (60Hz and 20Hz)', (thickness, speed) => {
    const wall = makeBoxCollider(thickness, 3, 6, [thickness / 2, 1.5, 0])
    for (const delta of [1 / 60, 1 / 20]) {
      const { position } = simulate([wall], {
        at: [-1.0, 1.2, 0],
        hold: [speed, 0, 0],
        frames: Math.ceil(1.5 / delta),
        delta,
        each: (p) => expect(p.x).toBeLessThanOrEqual(-(RADIUS - 1e-3)),
      })
      expect(position.x).toBeCloseTo(-RADIUS, 2)
    }
  })

  test('blocks zero-thickness PlaneGeometry glass panes from both front and back sides', () => {
    const plane = makePlaneCollider(6, 3, [0, 1.5, 0], Math.PI / 2)
    for (const side of [-1, 1]) {
      simulate([plane], {
        at: [0.8 * side, 1.2, 0],
        hold: [-8 * side, 0, 0],
        frames: 40,
        delta: 1 / 30,
        each: (p) => expect(p.x * side).toBeGreaterThanOrEqual(RADIUS - 1e-3),
      })
    }
  })

  test('slides cleanly along walls and stops without tunneling at 90° and 45° corners', () => {
    const w1 = makeBoxCollider(0.12, 3, 6, [0.06, 1.5, 0])
    const w2 = makeBoxCollider(6, 3, 0.12, [-3, 1.5, 3.06])
    const w45 = makeBoxCollider(0.12, 3, 12, [-1.5, 1.5, 1.5], -Math.PI / 4)
    simulate([w1, w2], {
      at: [-0.8, 1.2, 0],
      hold: [5, 0, 5],
      frames: 80,
      delta: 1 / 45,
      each: (p) => {
        expect(p.x).toBeLessThanOrEqual(-(RADIUS - 1e-3))
        expect(p.z).toBeLessThanOrEqual(3.0 - RADIUS + 1e-3)
      },
    })
    simulate([w45], {
      at: [-3.0, 1.2, 0.2],
      hold: [6, 0, 2],
      frames: 80,
      delta: 1 / 45,
      each: (p) => {
        // Along the outer normal (1/sqrt(2), 0, 1/sqrt(2)) from w45 center (-1.5, 1.5), stays on -X/-Z side
        const signedToCenter = (p.x + 1.5) * Math.SQRT1_2 + (p.z - 1.5) * Math.SQRT1_2
        expect(signedToCenter).toBeLessThanOrEqual(-(0.06 + RADIUS - 2e-3))
      },
    })
  })

  test('passes smoothly through a 0.9m open doorway in a 0.15m wall without snagging', () => {
    const doorway = [
      makeBoxCollider(3, 3, 0.15, [-1.95, 1.5, 0]),
      makeBoxCollider(3, 3, 0.15, [1.95, 1.5, 0]),
    ]
    const run = { frames: 60, delta: 1 / 45 }
    const straight = simulate(doorway, { ...run, at: [0.05, 1.2, -1.2], hold: [0, 0, 3] })
    expect(straight.position.z).toBeGreaterThan(1.5)

    // Also verify grazing past the left jamb corner into the doorway never slams backward
    const grazing = simulate(doorway, { ...run, at: [-0.18, 1.2, -0.6], hold: [0.5, 0, 3.0] })
    expect(grazing.position.z).toBeGreaterThan(1.0)
  })

  test('slides smoothly up a 30° ramp and stays supported above a flat floor', () => {
    const floor = makeBoxCollider(20, 0.2, 20, [0, -0.1, 0])
    const ramp = tilt(makeBoxCollider(3, 0.1, 6, [0, 1.4, -2.5]), Math.PI / 6)
    simulate([floor, ramp], {
      at: [0, RADIUS + LENGTH / 2, 2],
      hold: [0, -1, -3],
      frames: 45,
      delta: 1 / 45,
      each: (p) => expect(p.y - (RADIUS + LENGTH / 2)).toBeGreaterThanOrEqual(-1e-3),
    })
  })

  test('recovers mid-penetration on the entry side rather than pulling through the wall', () => {
    const thinWall = makeBoxCollider(0.04, 3, 6, [0.02, 1.5, 0])
    // Capsule already overlapping slightly on -X side of thin wall (x = -0.05) and pressing +X
    const { position } = simulate([thinWall], { at: [-0.05, 1.2, 0], launch: [2, 0, 0] })
    expect(position.x).toBeLessThanOrEqual(-(RADIUS - 1e-3))
  })

  test('blocks sprinting capsules against non-uniformly scaled, rotated, and mirrored thin walls', () => {
    const angle = Math.PI / 6
    const axisScaled = rescale(makeBoxCollider(0.01, 3, 6, [0.015, 1.5, 0]), [3, 1, 1])
    const rotatedScaled = rescale(makeBoxCollider(0.01, 3, 6, [0, 1.5, 0], angle), [3, 1, 1])
    const mirrored = rescale(makeBoxCollider(0.01, 3, 6, [0.01, 1.5, 0]), [-2, 1, 1])
    const run = { frames: 40, delta: 1 / 30 }

    // Axis-aligned non-uniform scale (3, 1, 1) -> x in [0, 0.03]
    // Negatively scaled (mirrored) (-2, 1, 1) -> x in [0, 0.02], tested from both sides
    for (const [wall, thickness] of [
      [axisScaled, 0.03],
      [mirrored, 0.02],
    ] as const) {
      const near = simulate([wall], {
        ...run,
        at: [-0.8, 1.2, 0],
        hold: [8, 0, 0],
        each: (p) => expect(p.x).toBeLessThanOrEqual(-(RADIUS - 1e-3)),
      })
      expect(near.position.x).toBeCloseTo(-RADIUS, 2)
      const far = simulate([wall], {
        ...run,
        at: [0.8 + thickness, 1.2, 0],
        hold: [-8, 0, 0],
        each: (p) => expect(p.x).toBeGreaterThanOrEqual(thickness + RADIUS - 1e-3),
      })
      expect(far.position.x).toBeCloseTo(thickness + RADIUS, 2)
    }

    // Rotated pi/6 with non-uniform scale (3, 1, 1) -> half-thickness 0.015 along (cos(a), 0, -sin(a))
    const nx = Math.cos(angle)
    const nz = -Math.sin(angle)
    for (const side of [-1, 1]) {
      simulate([rotatedScaled], {
        ...run,
        at: [0.8 * side * nx, 1.2, 0.8 * side * nz],
        hold: [-8 * side * nx, 0, -8 * side * nz],
        each: (p) =>
          expect((p.x * nx + p.z * nz) * side).toBeGreaterThanOrEqual(0.015 + RADIUS - 2e-3),
      })
    }
  })

  test('pushes capsule cleanly out of rebuilt slabs, ceilings, and knee walls without floor trapping', () => {
    const slab = makeBoxCollider(10, 0.12, 10, [0, -0.06, 0])
    const ceiling = makeBoxCollider(10, 0.15, 10, [0, 2.675, 0])
    const kneeWall = makeBoxCollider(0.04, 1.0, 6, [0.02, 0.5, 0])

    // 1. Standing capsule embedded in 0.12m slab (top at y=0) starting at y=0.35 -> y=0.65
    simulate([slab], {
      at: [0, 0.35, 0],
      frames: 6,
      each: (p) => expect(p.y).toBeCloseTo(0.65, 3),
    })

    // 2. Starting at y=0.15 (piercing both top and bottom faces of 0.12m slab) -> recovers to y=0.65
    expect(simulate([slab], { at: [0, 0.15, 0], frames: 6 }).position.y).toBeCloseTo(0.65, 3)

    // 3. Ceiling piercing from below (ceiling [2.60, 2.75], center y=2.25 -> recovers down to 1.95)
    simulate([ceiling], {
      at: [0, 2.25, 0],
      frames: 6,
      each: (p) => expect(p.y).toBeCloseTo(1.95, 3),
    })

    // 4. Low knee wall (0.04m thick, y in [0, 1.0]) blocks horizontal sprint with capsule center at y=1.2
    simulate([kneeWall], {
      at: [-0.8, 1.2, 0],
      hold: [8, 0, 0],
      frames: 40,
      delta: 1 / 30,
      each: (p) => expect(p.x).toBeLessThanOrEqual(-(RADIUS - 1e-3)),
    })
  })

  test('resolves deep underside/mirrored slab embeds by minimum exit distance and keeps single-sided plane approaches separated', () => {
    const slab = makeBoxCollider(10, 0.12, 10, [0, -0.06, 0])
    const mirroredSlab = rescale(makeBoxCollider(10, 0.12, 10, [0, -0.06, 0]), [1, -1, 1])
    const ceiling = makeBoxCollider(10, 0.15, 10, [0, 2.675, 0])
    const singlePlane = makePlaneCollider(6, 3, [0, 1.5, 0], Math.PI / 2)

    for (const [collider, startY, restY] of [
      // Top half of slab ([-0.12, 0]): center y=-0.01 settles above at +0.65 (not -0.77)
      [slab, -0.01, 0.65],
      // Exact midpoint (y=-0.06) breaks ties upward (+0.65)
      [slab, -0.06, 0.65],
      // Near underside (y=-0.11, 1cm above underside) exits downward to -0.77 (not +0.65)
      [slab, -0.11, -0.77],
      // Mirrored slab preserves outward face orientation and pushes y=-0.01 up to +0.65
      [mirroredSlab, -0.01, 0.65],
      // Deep ceiling embed near underside (y=2.61 for [2.60, 2.75]) pushes down to 1.95
      [ceiling, 2.61, 1.95],
    ] as const) {
      simulate([collider], {
        at: [0, startY, 0],
        frames: 5,
        each: (p) => expect(p.y).toBeCloseTo(restY, 3),
      })
    }

    // Single-sided plane at x=0 approached to land right on x=0 keeps capsule strictly on -X side
    const { position } = simulate([singlePlane], { at: [-0.1, 1.2, 0], launch: [6, 0, 0] })
    expect(position.x).toBeLessThanOrEqual(-(RADIUS - 1e-3))
  })

  test('pushes stationary and moving capsules outward from closed walls and columns while keeping single-sided plane back faces solid', () => {
    const wall = makeBoxCollider(0.3, 3, 10, [0, 1.5, 0])
    const partition = makeBoxCollider(0.12, 3, 6, [0, 1.5, 0])
    const column = makeBoxCollider(0.4, 3, 0.4, [-0.15, 1.5, 0])
    const singlePlane = makePlaneCollider(6, 3, [0, 1.5, 0], Math.PI / 2)
    const exitX = (collider: THREE.Mesh, startX: number, launch?: Vec3) =>
      simulate([collider], { at: [startX, 1.2, 0], launch }).position.x

    // Stationary capsule embedded inside 0.30 m wall at x=+0.14 exits to x=+0.40 on frames 1, 2, 120
    simulate([wall], {
      at: [0.14, 1.2, 0],
      frames: 120,
      each: (p, _, frame) => {
        if (frame === 1 || frame === 2 || frame === 120) expect(p.x).toBeCloseTo(0.4, 4)
      },
    })

    // Opposite half of 0.30 m wall exits to -0.40
    expect(exitX(wall, -0.14)).toBeCloseTo(-0.4, 4)
    // Thin 0.12 m partition at x=0.05 exits to 0.31
    expect(exitX(partition, 0.05)).toBeCloseTo(0.31, 4)
    // Overlapping 0.40 m column spanning [-0.35, +0.05] with capsule at x=0 exits out near face +0.05 -> 0.30
    expect(exitX(column, 0)).toBeCloseTo(0.3, 4)
    // Embedded capsule moving outward (+2 m/s toward +X) exits cleanly instead of being pulled back inside
    expect(exitX(wall, 0.14, [2, 0, 0])).toBeGreaterThanOrEqual(0.4 - 1e-4)
    // Stationary capsule behind single-sided PlaneGeometry at x=-0.20 pushes back to -0.25 (not teleported through)
    expect(exitX(singlePlane, -0.2)).toBeCloseTo(-0.25, 4)
    // Moving capsule behind single-sided PlaneGeometry walking toward +X stops at -0.25
    expect(exitX(singlePlane, -0.2, [2, 0, 0])).toBeLessThanOrEqual(-(RADIUS - 1e-3))
  })

  test('oppositely wound distant pane in merged BVH never makes player walk through the front pane', () => {
    const pane1 = makePlaneCollider(6, 3, [0, 1.5, 0])
    const pane2 = makePlaneCollider(6, 3, [0, 1.5, -5], Math.PI)
    const room = [
      makeBoxCollider(12, 0.2, 16, [0, -0.1, -1]),
      makeBoxCollider(12, 0.2, 16, [0, 3.1, -1]),
      makeBoxCollider(12, 3, 0.2, [0, 1.5, -9]),
      makeBoxCollider(12, 3, 0.2, [0, 1.5, 7]),
      makeBoxCollider(0.2, 3, 16, [-6, 1.5, -1]),
      makeBoxCollider(0.2, 3, 16, [6, 1.5, -1]),
    ]
    for (const parts of [[pane1], [pane1, pane2], [pane1, pane2, ...room]]) {
      const { position } = simulate([mergeStaticMeshes(parts)], {
        at: [0, 1.2, -0.6],
        hold: [0, 0, 2],
        frames: 60,
        each: (p) => expect(p.z).toBeLessThanOrEqual(-RADIUS + 1e-3),
      })
      expect(position.z).toBeCloseTo(-RADIUS, 3)
    }
  })

  test('ejects stationary capsule completely enclosed inside wide columns (axis-aligned, rotated, mirrored, and over terrain sheet)', () => {
    const deepCol = makeBoxCollider(0.8, 3, 0.8)
    const rotatedCol = makeBoxCollider(0.8, 3, 0.8, [0, 0, 0], Math.PI / 4)
    const mirroredCol = rescale(makeBoxCollider(0.8, 3, 0.8), [-1, 1, 1])
    // Column resting flush at y=-0.8 on a single-sided +Y terrain sheet (no bottom face on terrain)
    const colOnTerrain = makeBoxCollider(0.8, 3, 0.8, [0, 0.7, 0])
    const terrainSheet = tilt(makePlaneCollider(20, 20, [0, -0.8, 0]), -Math.PI / 2)
    const terrainMerged = mergeStaticMeshes([colOnTerrain, terrainSheet])

    // 0.8 x 3 x 0.8 column at (0,0,0), capsule at (0.05, 0, 0) -> ejects to x=0.65 on Frame 1
    simulate([deepCol], {
      at: [0.05, 0, 0],
      frames: 120,
      each: (p, _, frame) => {
        if (frame !== 1 && frame !== 120) return
        expect(p.x).toBeCloseTo(0.65, 3)
        expect(Math.abs(p.y)).toBeLessThan(1e-3)
      },
    })

    // 45-deg rotated deep column: capsule offset along (+cos45, 0, +sin45) ejects along that outward face normal
    const cos45 = Math.SQRT1_2
    const rotated = simulate([rotatedCol], { at: [0.05 * cos45, 0, 0.05 * cos45] }).position
    expect(rotated.x).toBeCloseTo(0.65 * cos45, 3)
    expect(rotated.z).toBeCloseTo(0.65 * cos45, 3)

    // Mirrored deep column (negative determinant scale.x = -1) still ejects to near outer face
    expect(simulate([mirroredCol], { at: [0.05, 0, 0] }).position.x).toBeCloseTo(0.65, 3)

    // Column sitting flush on a single-sided +Y terrain sheet ejects horizontally rather than falling under terrain
    const onTerrain = simulate([terrainMerged], { at: [0.05, 0.7, 0] }).position
    expect(onTerrain.x).toBeCloseTo(0.65, 3)
    expect(onTerrain.y).toBeCloseTo(0.7, 3)
  })

  test('pane flush with or 4cm inside a column never traps capsule inside the column', () => {
    const col = makeBoxCollider(0.8, 3, 0.8)
    const wideFlushPane = makePlaneCollider(6, 3, [0, 0, -0.4])
    const exactCornerFlushPane = makePlaneCollider(0.8, 3, [0, 0, -0.4])
    const interiorPane = makePlaneCollider(6, 3, [0, 0, -0.36])
    for (const world of [
      mergeStaticMeshes([col, wideFlushPane]),
      mergeStaticMeshes([col, exactCornerFlushPane]),
      mergeStaticMeshes([col, interiorPane]),
      // Also verify tagged source groups (matching build-collider-world mergeColliderGeometries)
      mergeStaticMeshes([col, exactCornerFlushPane], [0, 1]),
    ]) {
      simulate([world], {
        at: [0.05, 0, 0],
        frames: 120,
        each: (p, _, frame) => {
          if (frame === 1 || frame === 120) expect(p.x).toBeCloseTo(0.65, 3)
        },
      })
    }
  })

  test('rejects disconnected gapped panels and open tubes while handling CSG walls with window cutouts', () => {
    // 1. Six outward-facing 80%-shrunk panels around 8x3x8 empty space
    const gappedRoom = mergeStaticMeshes([
      makePlaneCollider(8 * 0.8, 3 * 0.8, [0, 0, -4], Math.PI),
      makePlaneCollider(8 * 0.8, 3 * 0.8, [0, 0, 4], 0),
      makePlaneCollider(8 * 0.8, 3 * 0.8, [4, 0, 0], Math.PI / 2),
      makePlaneCollider(8 * 0.8, 3 * 0.8, [-4, 0, 0], -Math.PI / 2),
      tilt(makePlaneCollider(8 * 0.8, 8 * 0.8, [0, 1.5, 0]), -Math.PI / 2),
      tilt(makePlaneCollider(8 * 0.8, 8 * 0.8, [0, -1.5, 0]), Math.PI / 2),
    ])
    // 2. Open-ended 4-wall tube
    const openTube = makeCollider(new THREE.CylinderGeometry(1, 1, 3, 4, 1, true).toNonIndexed())
    // 3. CSG wall with a window cutout (contains T-junctions)
    const csgMerged = mergeStaticMeshes([subtract([6, 3, 0.2], [1.2, 1.4, 1.0])])

    simulate([gappedRoom], {
      at: [0, 0, 0],
      frames: 120,
      each: (p) => expect(p.length()).toBeLessThan(1e-4),
    })
    expect(simulate([openTube], { at: [0, 0, 0] }).position.length()).toBeLessThan(1e-4)

    // Window cutout remains open, while solid masonry ejects outward
    expect(simulate([csgMerged], { at: [0, 0, 0] }).position.length()).toBeLessThan(1e-4)
    expect(simulate([csgMerged], { at: [2.0, 0, 0.05] }).position.z).toBeCloseTo(0.35, 3)
  })

  test('applies pushBackThreshold slop and pushBackDamping relaxation rate when specified', () => {
    const wall = makeBoxCollider(0.2, 3, 6, [0.1, 1.5, 0])

    // Shallow overlap (0.02 m) stays ignored when threshold=0.05 and separates when threshold=0.001
    const ignored = simulate([wall], { at: [-0.23, 1.2, 0], pushBackThreshold: 0.05 })
    expect(ignored.position.x).toBeCloseTo(-0.23, 4)

    // Gentle pushBackDamping=0.05 pushes partially per step without overshooting -0.249
    const pressed: Run = { at: [-0.23, 1.2, 0], launch: [1, 0, 0], pushBackThreshold: 0.001 }
    const gentle = simulate([wall], { ...pressed, pushBackDamping: 0.05 })
    expect(gentle.position.x).toBeLessThan(-0.231)
    expect(gentle.position.x).toBeGreaterThan(-0.245)
    expect(Math.abs(gentle.velocity.x)).toBeLessThan(1e-6)

    // Full damping=1 resolves immediately to -0.249 with zero outward launch overshoot
    const full = simulate([wall], { ...pressed, pushBackDamping: 1 })
    expect(full.position.x).toBeCloseTo(-0.249, 4)
    expect(Math.abs(full.velocity.x)).toBeLessThan(1e-6)

    // Approaching from outside stops cleanly at capsuleRadius with default BVHEcctrl settings
    // (threshold=0.05, damping=0.1) AND with pushBackDamping=0 without sinking past slop.
    for (const pushBackDamping of [0.1, 0]) {
      simulate([wall], {
        at: [-0.35, 1.2, 0],
        hold: [4, 0, 0],
        frames: 60,
        pushBackThreshold: 0.05,
        pushBackDamping,
        each: (p) => expect(p.x).toBeLessThanOrEqual(-0.249),
      })
    }
  })

  test('does not eject stationary capsule inside a symmetric 6-holed open room', () => {
    const facePositions: number[] = []
    const addHoledFace = (...[normal, up, right]: Vec3[]) => {
      const p = (u: number, v: number): Vec3 => [
        normal![0] * 3 + right![0] * u + up![0] * v,
        normal![1] * 3 + right![1] * u + up![1] * v,
        normal![2] * 3 + right![2] * u + up![2] * v,
      ]
      // Bottom band (-3..3 x -3..-1), top band (-3..3 x 1..3), left (-3..-1 x -1..1), right (1..3 x -1..1)
      pushQuad(facePositions, p(-3, -3), p(3, -3), p(3, -1), p(-3, -1))
      pushQuad(facePositions, p(-3, 1), p(3, 1), p(3, 3), p(-3, 3))
      pushQuad(facePositions, p(-3, -1), p(-1, -1), p(-1, 1), p(-3, 1))
      pushQuad(facePositions, p(1, -1), p(3, -1), p(3, 1), p(1, 1))
    }
    addHoledFace([0, 0, 1], [0, 1, 0], [1, 0, 0])
    addHoledFace([0, 0, -1], [0, 1, 0], [-1, 0, 0])
    addHoledFace([1, 0, 0], [0, 1, 0], [0, 0, -1])
    addHoledFace([-1, 0, 0], [0, 1, 0], [0, 0, 1])
    addHoledFace([0, 1, 0], [0, 0, -1], [1, 0, 0])
    addHoledFace([0, -1, 0], [0, 0, 1], [1, 0, 0])
    const holedMesh = makeSoupCollider(facePositions)

    for (const start of [
      [1.4, 0, 1.4],
      [0, 0, 0],
    ] as Vec3[]) {
      simulate([holedMesh], {
        at: start,
        frames: 120,
        each: (p) => {
          expect(p.x).toBeCloseTo(start[0], 4)
          expect(p.y).toBeCloseTo(start[1], 4)
          expect(p.z).toBeCloseTo(start[2], 4)
        },
      })
    }
  })

  test('keeps hollow CSG room cavity walkable while ejecting wall, roof, and enclosed island column embeds', () => {
    const hollowRoom = mergeStaticMeshes([subtract([8, 4, 8], [7.6, 3.6, 7.6])])
    const islandColumn = makeBoxCollider(0.8, 3, 0.8, [2, 0, 2])
    const hollowPlusIsland = mergeStaticMeshes([hollowRoom, islandColumn])

    // Stationary player at empty room center stays put for 120 frames (both solo & with island column)
    for (const collider of [hollowRoom, hollowPlusIsland]) {
      simulate([collider], {
        at: [0, 0, 0],
        frames: 120,
        each: (p) => expect(p.length()).toBeLessThan(1e-4),
      })
    }

    // Embedded inside the 0.2m east wall (x in [3.8, 4.0]) ejects cleanly on frame 1
    const fromWall = simulate([hollowRoom], { at: [3.9, 0, 0] }).position
    expect(Math.abs(fromWall.x - 3.9)).toBeGreaterThanOrEqual(0.349)

    // Embedded inside the 0.2m roof (y in [1.8, 2.0]) ejects cleanly out of the roof on frame 1
    const fromRoof = simulate([hollowRoom], { at: [0, 1.9, 0] }).position
    expect(fromRoof.y >= 2.64 || fromRoof.y <= 1.16).toBe(true)

    // Embedded inside the solid island column inside the hollow room ejects outward on frame 1
    const fromColumn = simulate([hollowPlusIsland], { at: [2.05, 0, 2] }).position
    expect(fromColumn.x).toBeGreaterThanOrEqual(2.64)
  })

  test('flush pane with matching winding coincident with column face still ejects embedded capsule', () => {
    const column = makeBoxCollider(0.8, 3, 0.8, [0, 1.5, 0])
    const sameDiagPane = makePlaneCollider(0.8, 3, [0, 1.5, 0.4])
    // Alternate-diagonal +Z pane sharing the exact 4 corner vertices of column's z=+0.4 face
    const altDiagTris: number[] = []
    pushQuad(altDiagTris, [-0.4, 0, 0.4], [0.4, 0, 0.4], [0.4, 3, 0.4], [-0.4, 3, 0.4])
    const altDiagPane = makeSoupCollider(altDiagTris)

    for (const pane of [sameDiagPane, altDiagPane]) {
      // Ungrouped, then one source group (single source mesh sharing triangles across column + coincident pane)
      for (const groups of [undefined, [0, 0]]) {
        const collider = mergeStaticMeshes([column, pane], groups)
        const { position } = simulate([collider], { at: [0.05, 1.5, 0], frames: 120 })
        expect(position.x).toBeCloseTo(0.65, 3)
      }
    }
  })

  test('pre-existing floor slop does not mask inward wall motion with default BVHEcctrl thresholds', () => {
    const floor = makeBoxCollider(10, 0.2, 10, [0, -0.1, 0])
    const wall = makeBoxCollider(0.2, 3, 6, [0.1, 1.5, 0])
    // Bottom of standing capsule is y - 0.65 -> y = 0.61 puts capsule 0.04 m into floor (< 0.05 slop)
    simulate([wall, floor], {
      ...LIVE,
      at: [-0.255, 0.61, 0],
      hold: [0.6, 0, 0],
      frames: 30,
      each: (p, v) => {
        expect(-p.x).toBeGreaterThanOrEqual(0.249)
        expect(Math.abs(v.x)).toBeLessThan(1e-6)
      },
    })
  })

  test('pane sharing an edge with a CSG wall in the same source mesh keeps embedded player recovery working', () => {
    const csgWall = subtract([6, 3, 1], [1.2, 1.4, 1.2])
    const fullPane = makePlaneCollider(1, 3, [3.5, 0, 0.5])
    const midPane = makePlaneCollider(1, 1.4, [3.5, 0, 0.5])
    for (const collider of [
      mergeStaticMeshes([csgWall, fullPane], [0, 0]),
      mergeStaticMeshes([csgWall, fullPane]),
      mergeStaticMeshes([csgWall, midPane], [0, 0]),
    ]) {
      simulate([collider], {
        at: [2, 0, 0.05],
        frames: 120,
        each: (p, _, frame) => {
          if (frame === 1 || frame === 120) expect(p.z).toBeCloseTo(0.75, 3)
        },
      })
      const inOpening = simulate([collider], { at: [0, 0, 0], frames: 30 }).position
      expect(inOpening.length()).toBeLessThan(1e-4)
    }
  })

  test('grazing motion tangent to a wall does not accumulate penetration across 600 or 2400 frames', () => {
    const wall = makeBoxCollider(0.2, 3, 24, [0.1, 1.5, 0])
    const floor = makeBoxCollider(10, 0.2, 24, [0, -0.1, 0])
    for (const [pushBackDamping, frames] of [
      [0.1, 600],
      [0, 2400],
    ] as const) {
      for (const startY of [1.2, 0.61]) {
        const { position } = simulate([wall, floor], {
          at: [-0.25, startY, 0],
          hold: [0.005, 0, 0.25],
          frames,
          pushBackThreshold: 0.05,
          pushBackDamping,
          each: (p, v) => {
            expect(-p.x).toBeGreaterThanOrEqual(0.2499)
            expect(Math.abs(v.x)).toBeLessThan(1e-6)
          },
        })
        expect(position.z).toBeGreaterThan((frames / 60) * 0.25 - 0.1)
      }
    }
  })

  test('treats a baked rotated solid touching a flush pane across same/opposite winding without pulling back inside', () => {
    const angle = 0.23
    const rotMatrix = new THREE.Matrix4().makeRotationY(angle)
    const invRot = rotMatrix.clone().invert()
    const baked = (x: number, y: number, z: number) =>
      new THREE.Vector3(x, y, z).applyMatrix4(rotMatrix).toArray()

    const wall = makeBoxCollider(6, 3, 1, [0, 0, 0], angle)
    const bakedWall = mergeStaticMeshes([wall])
    for (const [paneWidth, localX] of [
      [6, 0],
      [2, 2],
    ] as const) {
      for (const paneAngle of [angle, angle + Math.PI]) {
        const pane = makePlaneCollider(paneWidth, 3, baked(localX, 0, 0.5), paneAngle)
        for (const colliderSet of [
          [mergeStaticMeshes([wall, pane])],
          [mergeStaticMeshes([wall, pane], [0, 0])],
          [mergeStaticMeshes([wall, pane], [1, 2])],
          [bakedWall, mergeStaticMeshes([pane])],
        ]) {
          simulate(colliderSet, {
            at: baked(2, 0, 0.05),
            frames: 120,
            each: (p) => expect(p.clone().applyMatrix4(invRot).z).toBeCloseTo(0.75, 2),
          })
          const exit = simulate(colliderSet, {
            at: baked(2, 0, 0.49),
            launch: baked(0, 0, 2),
            frames: 5,
          })
          expect(exit.position.applyMatrix4(invRot).z).toBeGreaterThanOrEqual(0.749)
        }
      }
    }
  })

  test('first stationary capsule step over 129x129 sculpted terrain rests on the surface', () => {
    const base = createTerrainField({ cols: 129, rows: 129, spacing: 1, origin: [-64, -64] })
    const heights = new Int16Array(base.heights.length)
    for (let r = 0; r < base.rows; r += 1) {
      for (let c = 0; c < base.cols; c += 1) {
        heights[r * base.cols + c] = Math.round(
          (Math.sin(c * 0.15) * 2.5 + Math.cos(r * 0.12) * 1.8) / base.step,
        )
      }
    }
    const { cols, rows } = base
    const field = applyHeightPatch(base, { col0: 0, row0: 0, cols, rows, heights })
    const terrainMesh = makeCollider(createTerrainColliderGeometry(field)!)
    const centerHeight = field.heights[64 * field.cols + 64]! * field.step

    const { position } = simulate([terrainMesh], { at: [0, centerHeight + 0.62, 0] })
    expect(position.y).toBeGreaterThanOrEqual(centerHeight + 0.64)
  })

  test('attached pane canceling the full-length vertical edge of a split T-junction box keeps containment working', () => {
    for (const angle of [0, 0.23]) {
      const rotMatrix = new THREE.Matrix4().makeRotationY(angle)
      const invRot = rotMatrix.clone().invert()
      for (const doubleHidden of [false, true]) {
        const collider = makeSoupCollider(splitBoxWithPanes(doubleHidden), (g) => g.rotateY(angle))
        simulate([collider], {
          at: new THREE.Vector3(0, 0, 0.05).applyMatrix4(rotMatrix).toArray(),
          frames: 60,
          each: (p) => expect(p.clone().applyMatrix4(invRot).z).toBeCloseTo(0.75, 3),
        })
      }
    }
  })

  test('five-triangle tetrahedron with one attached exterior triangle or duplicate face ejects enclosed capsule', () => {
    const v0: Vec3 = [2, 2, 2]
    const v1: Vec3 = [2, -2, -2]
    const v2: Vec3 = [-2, 2, -2]
    const v3: Vec3 = [-2, -2, 2]
    const tetraFaces = [
      [v0, v1, v2],
      [v0, v2, v3],
      [v0, v3, v1],
      [v1, v3, v2],
    ] as const
    const baseTris = tetraFaces.flat(2)
    const withAttachedExtTri = [...baseTris, ...v0, ...v1, 5, 0, 0]
    const withDuplicateFace = [...baseTris, ...v0, ...v1, ...v2]

    for (const tris of [withAttachedExtTri, withDuplicateFace]) {
      expect(tris.length / 9).toBe(5)
      simulate([makeSoupCollider(tris)], {
        at: [0, 0, 0],
        frames: 60,
        each: (p) => {
          // Verify the capsule axis segment is outside all 4 tetrahedron planes and >= RADIUS from the solid.
          const seg = new THREE.Line3(
            new THREE.Vector3(p.x, p.y + LENGTH / 2, p.z),
            new THREE.Vector3(p.x, p.y - LENGTH / 2, p.z),
          )
          let hasSeparatingFace = false
          let minDist = Number.POSITIVE_INFINITY
          for (const corners of tetraFaces) {
            const tri = new ExtendedTriangle(...corners.map((v) => new THREE.Vector3(...v)))
            const normal = tri.getNormal(new THREE.Vector3())
            const dStart = seg.start.clone().sub(tri.a).dot(normal)
            const dEnd = seg.end.clone().sub(tri.a).dot(normal)
            if (dStart >= RADIUS - 1e-3 && dEnd >= RADIUS - 1e-3) hasSeparatingFace = true
            minDist = Math.min(minDist, tri.closestPointToSegment(seg))
          }
          expect(hasSeparatingFace).toBe(true)
          expect(minDist).toBeGreaterThanOrEqual(RADIUS - 1e-3)
        },
      })
    }
  })

  test('baked Z rotation and translation on two-pane T-junction box recovers closed containment', () => {
    for (const includeSecondSplitPane of [false, true]) {
      const collider = makeSoupCollider(splitBoxWithPanes(includeSecondSplitPane), (g) =>
        g.rotateZ(1.588).translate(5, 10, 0),
      )
      simulate([collider], {
        at: [5, 10, 0.05],
        frames: 60,
        each: (p) => expect(p.z).toBeCloseTo(0.75, 3),
      })
    }
  })

  test('overlapping closed solids eject embedded capsule to clear exterior without ping-pong trapping', () => {
    // 1. Overlapping parallel 6x3x1 boxes at z=-0.4 and z=+0.4 across maxIterations = 1, 6, 12
    const boxA = makeBoxCollider(6, 3, 1, [0, 0, -0.4])
    const boxB = makeBoxCollider(6, 3, 1, [0, 0, 0.4])
    const mergedAB = mergeStaticMeshes([boxA, boxB], [1, 2])
    for (const maxIterations of [1, 6, 12]) {
      for (const colliders of [[mergedAB], [boxA, boxB]]) {
        simulate(colliders, {
          at: [0, 0, 0.005],
          frames: 60,
          maxIterations,
          each: (p) => expect(p.z).toBeCloseTo(1.15, 2),
        })
      }
    }

    // 2. Rotated (0.23 rad Y) overlapping pair
    const rotAngle = 0.23
    const rotMat = new THREE.Matrix4().makeRotationY(rotAngle)
    const invRot = rotMat.clone().invert()
    const rotated = (z: number) => new THREE.Vector3(0, 0, z).applyMatrix4(rotMat).toArray()
    const mergedRotAB = mergeStaticMeshes(
      [-0.4, 0.4].map((z) => makeBoxCollider(6, 3, 1, rotated(z), rotAngle)),
      [1, 2],
    )
    const rotPos = simulate([mergedRotAB], { at: rotated(0.005) }).position
    expect(rotPos.applyMatrix4(invRot).z).toBeCloseTo(1.15, 2)

    // 3. 3-wall overlapping chain at z = -1.2, -0.4, +0.4 starting inside middle wall
    const boxC = makeBoxCollider(6, 3, 1, [0, 0, -1.2])
    const mergedABC = mergeStaticMeshes([boxC, boxA, boxB], [1, 2, 3])
    const chainPos = simulate([mergedABC], { at: [0, 0, -0.4] }).position
    expect(Math.abs(chainPos.y)).toBeLessThan(0.01)
    expect(Math.abs(chainPos.z)).toBeGreaterThanOrEqual(1.149)

    // 4. Orthogonal wall + floor corner
    const floorCorner = makeBoxCollider(6, 0.2, 6, [0, -0.1, 0])
    const wallCorner = makeBoxCollider(6, 3.2, 0.4, [0, 1.4, 0])
    const mergedCorner = mergeStaticMeshes([floorCorner, wallCorner], [1, 2])
    const cornerPos = simulate([mergedCorner], { at: [0, 0.25, 0.05], frames: 60 }).position
    expect(cornerPos.y).toBeCloseTo(0.65, 2)
    expect(cornerPos.z).toBeCloseTo(0.45, 2)
  })

  test('overlap escape rejects gaps narrower than the capsule diameter and clears thin barriers', () => {
    const boxA = makeBoxCollider(6, 3, 1, [0, 0, -0.4])
    const boxB = makeBoxCollider(6, 3, 1, [0, 0, 0.4])
    const barrierPos = makeBoxCollider(6, 3, 0.04, [0, 0, 1.22])
    const barrierNeg = makeBoxCollider(6, 3, 0.04, [0, 0, -1.22])
    const singleGap = [boxA, boxB, barrierPos]
    const doubleGap = [...singleGap, barrierNeg]
    const singleGapSets = [[mergeStaticMeshes(singleGap, [1, 2, 3])], singleGap]
    const doubleGapSets = [[mergeStaticMeshes(doubleGap, [1, 2, 3, 4])], doubleGap]

    // Single 0.30 m narrow gap at +Z: must reject z=1.15 and escape to clear z=-1.15 across maxIterations=1/6/12
    for (const maxIterations of [1, 6, 12]) {
      for (const colliders of singleGapSets) {
        simulate(colliders, {
          at: [0, 0, 0.005],
          frames: 60,
          maxIterations,
          each: (p) => expect(p.z).toBeCloseTo(-1.15, 2),
        })
      }
    }

    // Narrow 0.30 m gaps on BOTH sides: must clear past the thin barrier instead of getting stuck inside
    for (const colliders of doubleGapSets) {
      simulate(colliders, {
        at: [0, 0, 0.005],
        frames: 60,
        each: (p) => expect(Math.abs(p.z)).toBeGreaterThanOrEqual(1.48),
      })
    }

    // Starting directly INSIDE the 0.30 m gap [0.90, 1.20] (both centered z=1.05 and off-center
    // single-contact z=1.16 / 1.1501 / 0.94): must escape to clear z=1.49 even with maxIterations=1
    // and under live walkthrough pushBackThreshold=0.05, pushBackDamping=0.1 across 600 frames.
    for (const startZ of [1.05, 1.16, 1.1501, 0.94]) {
      for (const settings of [
        { maxIterations: 1 },
        { maxIterations: 6 },
        { maxIterations: 12 },
        { ...LIVE, frames: startZ === 1.05 ? 600 : 60 },
        { ...LIVE, pushBackDamping: 0 },
      ]) {
        for (const colliders of singleGapSets) {
          simulate(colliders, {
            at: [0, 0, startZ],
            frames: 60,
            ...settings,
            each: (p) => expect(p.z).toBeCloseTo(1.49, 2),
          })
        }
      }
    }

    // Negative control: approaching the 0.04 m barrier from outside at z=1.80 must stop cleanly at z=1.49
    for (const colliders of singleGapSets) {
      simulate(colliders, {
        ...LIVE,
        at: [0, 0, 1.8],
        hold: [0, 0, -2],
        frames: 60,
        each: (p) => expect(p.z).toBeGreaterThanOrEqual(1.488),
      })
    }
  })

  test('floor plus two perpendicular walls escapes locally without ejecting to the roof', () => {
    const corner = [
      makeBoxCollider(10, 0.4, 10, [0, -0.2, 0]),
      makeBoxCollider(10, 6, 0.4),
      makeBoxCollider(0.4, 6, 10),
    ]
    const mergedCorner = mergeStaticMeshes(corner, [1, 2, 3])
    for (const maxIterations of [1, 6, 12]) {
      for (const colliders of [[mergedCorner], corner]) {
        simulate(colliders, {
          at: [0.05, 0.25, 0.05],
          frames: 60,
          maxIterations,
          each: (p) => {
            expect(p.x).toBeCloseTo(0.45, 2)
            expect(p.y).toBeCloseTo(0.65, 2)
            expect(p.z).toBeCloseTo(0.45, 2)
          },
        })
      }
    }
  })

  test('shallow-pinch escape handles floor-plus-gap, rotated gaps, and wall-plus-pane gaps', () => {
    const boxes = [makeBoxCollider(6, 3, 1, [0, 0, -0.4]), makeBoxCollider(6, 3, 1, [0, 0, 0.4])]

    // 1. Floor + 0.30 m narrow gap at y=0.55 / y=0.42 (shallow floor overlap alongside gap pinch)
    const floorSlab = makeBoxCollider(10, 0.4, 10, [0, -0.2, 0])
    const floorGap = [floorSlab, ...boxes, makeBoxCollider(6, 3, 0.04, [0, 0, 1.22])]
    const mergedFloorGap = mergeStaticMeshes(floorGap, [1, 2, 3, 4])
    for (const [startY, startZ] of [
      [0.55, 1.05],
      [0.42, 1.16],
    ] as const) {
      for (const maxIterations of [1, 6]) {
        for (const colliders of [[mergedFloorGap], floorGap]) {
          const { position } = simulate(colliders, {
            ...LIVE,
            at: [0, startY, startZ],
            frames: 60,
            maxIterations,
          })
          expect(position.y).toBeCloseTo(0.65, 2)
          expect(position.z).toBeCloseTo(1.49, 2)
        }
      }
    }

    // 2. Rotated + translated narrow gap
    const rotAngle = 0.73
    const rotMat = new THREE.Matrix4()
      .makeTranslation(5, 0, -3)
      .multiply(new THREE.Matrix4().makeRotationY(rotAngle))
    const invRotMat = rotMat.clone().invert()
    const placed = (z: number) => new THREE.Vector3(0, 0, z).applyMatrix4(rotMat).toArray()
    const rotGap = [
      makeBoxCollider(6, 3, 1, placed(-0.4), rotAngle),
      makeBoxCollider(6, 3, 1, placed(0.4), rotAngle),
      makeBoxCollider(6, 3, 0.04, placed(1.22), rotAngle),
    ]
    for (const colliders of [[mergeStaticMeshes(rotGap, [1, 2, 3])], rotGap]) {
      const { position } = simulate(colliders, { ...LIVE, at: placed(1.05), frames: 60 })
      expect(position.applyMatrix4(invRotMat).z).toBeCloseTo(1.49, 2)
    }

    // 3. Wall + zero-thickness open pane 0.30 m gap
    const paneGap = [...boxes, makePlaneCollider(6, 3, [0, 0, 1.2])]
    for (const colliders of [[mergeStaticMeshes(paneGap, [1, 2, 3])], paneGap]) {
      simulate(colliders, {
        ...LIVE,
        at: [0, 0, 1.05],
        frames: 60,
        each: (p) => expect(p.z).toBeGreaterThanOrEqual(1.45),
      })
    }
  })

  test('walking into a narrowing corridor stops at the constriction without crossing either wall', () => {
    const angle2 = (2 * Math.PI) / 180
    const makeCorridor = (angle: number) => [
      makeBoxCollider(0.04, 4, 10, [-0.27, 0, 0], -angle),
      makeBoxCollider(0.04, 4, 10, [0.27, 0, 0], angle),
    ]
    /** The same parts as separate colliders and baked into one. */
    const bothWays = (parts: THREE.Mesh[]) => [
      parts,
      [
        mergeStaticMeshes(
          parts,
          parts.map((_, i) => i + 1),
        ),
      ],
    ]
    const corridor = makeCorridor(angle2)
    const corridorSets = bothWays(corridor)
    const floorSlab = makeBoxCollider(10, 0.4, 14, [0, -0.2, 0])

    const assertInside2DegCorridor = (p: THREE.Vector3) => {
      const cosA = Math.cos(angle2)
      const sinA = Math.sin(angle2)
      const faceDistL = (p.x + 0.27) * cosA + p.z * sinA - 0.02
      const faceDistR = -(p.x - 0.27) * cosA + p.z * sinA - 0.02
      expect(faceDistL).toBeGreaterThanOrEqual(RADIUS - 2e-3)
      expect(faceDistR).toBeGreaterThanOrEqual(RADIUS - 2e-3)
      expect(Math.abs(p.x)).toBeLessThan(0.05)
      expect(p.z).toBeGreaterThanOrEqual(-0.02)
    }

    // Sanity-check corridor orientation: wide at z=+1.5 (> 0.25 m clearance), narrow at z=-1.5 (< 0.25 m)
    expect((0 + 0.27) * Math.cos(angle2) + 1.5 * Math.sin(angle2) - 0.02).toBeGreaterThan(0.3)
    expect((0 + 0.27) * Math.cos(angle2) - 1.5 * Math.sin(angle2) - 0.02).toBeLessThan(0.2)

    // 1. (0, 0, 1.5) -> walk -Z at 2 m/s, 60Hz, merged & separate
    for (const settings of [
      TIGHT,
      LIVE,
      { pushBackThreshold: 0, pushBackDamping: 1, maxIterations: 1 },
      { pushBackThreshold: 0, pushBackDamping: 1, maxIterations: 6 },
      { pushBackThreshold: 0, pushBackDamping: 1, maxIterations: 12 },
    ]) {
      for (const colliders of corridorSets) {
        const { position } = simulate(colliders, {
          ...settings,
          at: [0, 0, 1.5],
          hold: [0, 0, -2],
          frames: 200,
          each: assertInside2DegCorridor,
        })
        expect(position.z).toBeLessThanOrEqual(0.1)
      }
    }

    // 2. Off-center diagonal entry + 0.02 m floor slop under live controller thresholds
    for (const colliders of bothWays([floorSlab, ...corridor])) {
      simulate(colliders, {
        ...TIGHT,
        at: [0.04, 0.63, 1.5],
        hold: [0.5, 0, -2],
        frames: 200,
        each: assertInside2DegCorridor,
      })
    }

    // 3. Ultra-narrow ±0.05° corridor, 3-wall funnel, and 12 m/s sprint into open 0.30 m slot
    for (const colliders of bothWays(makeCorridor((0.05 * Math.PI) / 180))) {
      simulate(colliders, {
        ...TIGHT,
        at: [0, 0, 1.5],
        hold: [0, 0, -2],
        frames: 200,
        each: (p) => {
          expect(Math.abs(p.x)).toBeLessThan(0.05)
          expect(p.z).toBeGreaterThanOrEqual(-0.05)
        },
      })
    }

    // 3-wall funnel: ±2° side walls + pitched ceiling descending along -Z
    const ceilingSlope = tilt(makeBoxCollider(2, 0.04, 10, [0, 1.315, 0]), -angle2)
    expect(-(1.05 - 1.315) * Math.cos(angle2) + 1.5 * Math.sin(angle2) - 0.02).toBeGreaterThan(
      RADIUS,
    )
    for (const colliders of bothWays([floorSlab, ...corridor, ceilingSlope])) {
      const { position } = simulate(colliders, {
        ...TIGHT,
        at: [0, 0.65, 1.5],
        hold: [0, 0, -2],
        frames: 200,
        each: (p) => {
          assertInside2DegCorridor(p)
          expect(p.y - LENGTH / 2).toBeGreaterThanOrEqual(RADIUS - 2e-3)
          const ceilDist =
            -(p.y + LENGTH / 2 - 1.315) * Math.cos(angle2) + p.z * Math.sin(angle2) - 0.02
          expect(ceilDist).toBeGreaterThanOrEqual(RADIUS - 2e-3)
          expect(p.y).toBeCloseTo(0.65, 2)
        },
      })
      expect(position.z).toBeCloseTo(0.148, 2)
    }

    // Open-ended parallel 0.30 m gap approached from outside (+Z entrance) at 12 m/s
    const slot = [
      makeBoxCollider(0.2, 4, 4, [-0.25, 0, 0]),
      makeBoxCollider(0.2, 4, 4, [0.25, 0, 0]),
    ]
    for (const colliders of bothWays(slot)) {
      simulate(colliders, {
        ...TIGHT,
        at: [0, 0, 2.5],
        hold: [0, 0, -12],
        frames: 60,
        each: (p) => {
          expect(Math.abs(p.x)).toBeLessThan(0.05)
          expect(p.z).toBeGreaterThanOrEqual(2.0 + Math.sqrt(RADIUS * RADIUS - 0.15 * 0.15) - 2e-3)
        },
      })
    }

    // 4. Spawn-recovery contrast on the exact same ±2° corridor: illegal stationary spawn deep
    //    inside the narrow section at (0, 0, -2.0) must still escape to a clear exterior position.
    for (const colliders of corridorSets) {
      const { position } = simulate(colliders, { ...TIGHT, at: [0, 0, -2.0], frames: 60 })
      expect(Math.abs(position.x)).toBeGreaterThan(0.35)
    }
  })
})
