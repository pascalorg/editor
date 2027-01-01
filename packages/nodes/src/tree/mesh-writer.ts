import {
  randomStream,
  TREE_HABITS,
  type TreeBranch,
  type TreeForm,
  type TreeMesh,
  type TreeParameters,
  type TreeShoot,
} from '@pascal-app/core'
import {
  type FoliagePalette,
  foliageTone,
  linearColor,
  type MeshWriter,
  type Rgb,
  writeTriangle,
  writeVertex,
} from '../shared/foliage'
import { along, branchRadius, treeCircle, treeUnit } from './limb'

type TreeWriter = MeshWriter & {
  barkUV: Float32Array
  sprigs: Uint8Array
  cards: number
  sprigCorners: 3 | 4
}
export function treeWriter(triangles: number, cards: number, sprigCorners: 3 | 4): TreeWriter {
  // Tubes share their rings. Foliage has no shared vertices between shoots.
  const woodTriangles = triangles - cards * (sprigCorners - 2)
  const vertices = woodTriangles + sprigCorners * cards
  return {
    position: new Float32Array(vertices * 3),
    normal: new Float32Array(vertices * 3),
    color: new Float32Array(vertices * 3),
    index: new Uint16Array(triangles * 3),
    barkUV: new Float32Array(woodTriangles * 2),
    sprigs: new Uint8Array(cards),
    vertices: 0,
    indices: 0,
    cards: 0,
    sprigCorners,
  }
}
export function finishTreeMesh(out: TreeWriter): TreeMesh {
  return {
    position: out.position.subarray(0, out.vertices * 3),
    normal: out.normal.subarray(0, out.vertices * 3),
    color: out.color.subarray(0, out.vertices * 3),
    index: out.index,
    barkUV: out.barkUV.subarray(0, (out.vertices - out.cards * out.sprigCorners) * 2),
    sprigs: out.sprigs,
    sprigCorners: out.sprigCorners,
  }
}

export type CardCorner = { point: Rgb; normal: Rgb; color: Rgb }

/** One leaf card, its corners in the order of the tile: root edge, then the edge across it. */
export function writeTreeCard(out: TreeWriter, sprig: number, corners: readonly CardCorner[]) {
  const first = out.vertices
  out.sprigs[out.cards++] = sprig
  const [a, b, c] = corners.map(({ point }) => point) as [Rgb, Rgb, Rgb]
  const [ux, uy, uz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
  const [vx, vy, vz] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
  let facing = 0
  for (const { point, normal, color } of corners) {
    writeVertex(out, ...point, ...normal, ...color)
    facing +=
      (uy * vz - uz * vy) * normal[0] +
      (uz * vx - ux * vz) * normal[1] +
      (ux * vy - uy * vx) * normal[2]
  }
  // Two-sided lighting turns the normal with the face, so the front must look along it.
  for (let last = 2; last < corners.length; last++)
    if (facing >= 0) writeTriangle(out, first, first + last - 1, first + last)
    else writeTriangle(out, first, first + last, first + last - 1)
}

type TubeRing = {
  center: Rgb
  radius: number
  /** Upward lean of the ring's normals, for a profile that swells or steps. */
  rise: number
  color: Rgb
  /** Bark phase along the trunk, in tiles; a fold must fall on a ring. */
  grain: number
}

/** A tube of level rings around a centreline. */
export function writeTreeTube(
  out: TreeWriter,
  rows: number,
  sides: number,
  ring: (row: number) => TubeRing,
) {
  const first = out.vertices
  for (let row = 0; row <= rows; row++) {
    const { center, radius, rise, color, grain } = ring(row)
    for (let side = 0; side < sides; side++) {
      // Turning clockwise seen from above puts the front of each face outside.
      const [x, z] = treeCircle(-side / sides)
      const index = writeVertex(
        out,
        center[0] + x * radius,
        center[1],
        center[2] + z * radius,
        ...treeUnit(x, rise, z),
        ...color,
      )
      // The tile lies on its side: its long plates become fibre that rings the trunk.
      out.barkUV[2 * index] = mirror(grain)
      out.barkUV[2 * index + 1] = 0.2 * mirror(barkAround(side, sides))
    }
  }
  writeTubeFaces(out, first, rows, sides)
}

function writeTubeFaces(out: TreeWriter, first: number, rows: number, sides: number) {
  for (let row = 0; row < rows; row++)
    for (let side = 0; side < sides; side++) {
      const a = first + row * sides + side
      const b = first + row * sides + ((side + 1) % sides)
      writeTriangle(out, a, b, b + sides)
      writeTriangle(out, a, b + sides, a + sides)
    }
}

/** The painted bark's tone, carried by every wood vertex. */
export const TREE_BARK_TONE = linearColor('#a39785')

export function writeTreeBranch(out: TreeWriter, branch: TreeBranch, far = false) {
  const trunk = branch.sides === 9
  const collar = far ? undefined : branch.collar
  const points = collar
    ? [branch.points[0]!, ...collar.rings, ...branch.points.slice(1)]
    : branch.points
  const sides = far ? (trunk ? 6 : 3) : branch.sides
  const segments = far ? (trunk ? 3 : 1) : points.length - 1
  const first = out.vertices
  const rows = []
  for (let row = 0; row <= segments; row++) {
    const t = row / segments
    const source = Math.round(t * (points.length - 1))
    const point = points[source] as Rgb
    const before = points[Math.max(0, source - 1)] as Rgb
    const after = points[Math.min(points.length - 1, source + 1)] as Rgb
    const growthRing = collar ? (row < 3 ? row / 3 : row - 2) : row
    const heightFraction = trunk
      ? (point[1] - (branch.points[0] as Rgb)[1]) /
        ((branch.points[branch.points.length - 1] as Rgb)[1] - (branch.points[0] as Rgb)[1])
      : growthRing / (collar ? segments - 2 : segments)
    rows.push({
      t,
      point,
      axis: treeUnit(after[0] - before[0], after[1] - before[1], after[2] - before[2]),
      heightFraction,
      taper: branchRadius(branch, heightFraction),
    })
  }
  const { grain, width } = barkGrain(rows)
  // The ring frame is carried from row to row, so a bending limb does not twist its bark.
  let frame: Rgb | undefined
  for (const [row, { t, point, axis, heightFraction, taper }] of rows.entries()) {
    const [dx, dy, dz] = axis
    frame = ringFrame(frame, dx, dy, dz)
    const u = frame
    const v: Rgb = [dy * u[2] - dz * u[1], dz * u[0] - dx * u[2], dx * u[1] - dy * u[0]]
    for (let side = 0; side < sides; side++) {
      const [x, z] = treeCircle(side / sides)
      const normal: Rgb = [u[0] * x + v[0] * z, u[1] * x + v[1] * z, u[2] * x + v[2] * z]
      const foot = trunk ? Math.max(0, 1 - heightFraction * 8) ** 2 : 0
      const radius = taper * (1 + foot * (side % 2 === 0 ? 0.71 : 0.24))
      let woodNormal = normal
      if (collar && row < 3) {
        // On the seam, both surfaces inherit the normal of the parent cylinder.
        const { axis, parentRadius } = collar
        const base = branch.points[0]!
        const rx = point[0] + normal[0] * radius - base[0]
        const ry = point[1] + normal[1] * radius - base[1]
        const rz = point[2] + normal[2] * radius - base[2]
        const axial = rx * axis[0] + ry * axis[1] + rz * axis[2]
        const radial = treeUnit(rx - axial * axis[0], ry - axial * axis[1], rz - axial * axis[2])
        const distance = rx * radial[0] + ry * radial[1] + rz * radial[2]
        const blend = Math.max(0, Math.min(1, 1.6 - distance / parentRadius))
        woodNormal = treeUnit(...along(normal, radial, blend))
      }
      const shade = 0.84 + (0.11 * (side % 3)) / 2 + 0.05 * t
      const index = writeVertex(
        out,
        point[0] + normal[0] * radius,
        point[1] + (trunk && row === 0 ? 0 : normal[1] * radius),
        point[2] + normal[2] * radius,
        ...woodNormal,
        TREE_BARK_TONE[0] * shade,
        TREE_BARK_TONE[1] * shade,
        TREE_BARK_TONE[2] * shade,
      )
      out.barkUV[2 * index] = mirror(barkAround(side, sides)) * (width[row] as number)
      out.barkUV[2 * index + 1] = mirror(grain[row] as number)
    }
  }
  writeTubeFaces(out, first, segments, sides)
}

// The bark tile sits in an atlas and repeats by mirroring, so every fold must land on
// a vertex. A fold inside a face would squash that face's bark into a smear.
function mirror(phase: number): number {
  return 1 - Math.abs((phase % 2) - 1)
}

/** Two mirrored tiles close the ring. Odd rings split their sides unevenly between them. */
function barkAround(side: number, sides: number): number {
  const half = Math.floor(sides / 2)
  return side <= half ? side / half : 1 + (side - half) / (sides - half)
}

/** Bark phase per ring, in tiles, and the share of a tile's width each ring wraps.
 * A tile is half the girth long, so its texels stay square however the fit stretches
 * the limb. A ring longer than that would stretch its tile, so the tile grows to the
 * ring and the ring wraps a narrower strip of it: the bark gets coarser, never streaky.
 * Folds go on the rings nearest the ideal ones and the tile stretches to meet them. */
function barkGrain(rows: { point: Rgb; taper: number }[]) {
  const steps = [0]
  for (let row = 1; row < rows.length; row++) {
    const a = rows[row - 1]!
    const b = rows[row]!
    // Measured on the surface, so a flare ring around one centre still gets bark.
    steps.push(
      Math.hypot(
        b.point[0] - a.point[0],
        b.point[1] - a.point[1],
        b.point[2] - a.point[2],
        b.taper - a.taper,
      ),
    )
  }
  const tile = rows.map((ring, row) =>
    Math.max(Math.PI * Math.max(1e-3, ring.taper), steps[row]!, steps[row + 1] ?? 0),
  )
  const width = rows.map((ring, row) => Math.min(1, (Math.PI * ring.taper) / tile[row]!))
  const ideal = [0]
  const length = [0]
  for (let row = 1; row < rows.length; row++) {
    // Each ring's tile is at least as long as its neighbouring steps, so a step never
    // passes a whole tile and every fold can land on a ring.
    ideal.push(ideal[row - 1]! + (2 * steps[row]!) / (tile[row - 1]! + tile[row]!))
    length.push(length[row - 1]! + steps[row]!)
  }
  const grain = new Array<number>(rows.length)
  let fold = 0
  let folds = 0
  for (let row = 1; row <= rows.length; row++) {
    const last = row === rows.length
    if (!last && Math.round(ideal[row]!) === folds) continue
    // Spread one tile by length over the rings since the previous fold. After the last
    // fold the branch ends part way into a tile.
    const span = length[last ? row - 1 : row]! - length[fold]!
    for (let r = fold; r < row; r++) {
      grain[r] = last
        ? folds + ideal[r]! - ideal[fold]!
        : folds + (span > 0 ? (length[r]! - length[fold]!) / span : 0)
    }
    if (last) break
    fold = row
    folds++
    grain[row] = folds
  }
  return { grain, width }
}

/** Carries the previous ring's side direction onto the new axis (a rotation-minimising
 * frame). Building it from the axis alone spins it on limbs near the depth axis. */
function ringFrame(previous: Rgb | undefined, dx: number, dy: number, dz: number): Rgb {
  if (previous) {
    const dot = previous[0] * dx + previous[1] * dy + previous[2] * dz
    const x = previous[0] - dot * dx
    const y = previous[1] - dot * dy
    const z = previous[2] - dot * dz
    if (x * x + y * y + z * z > 1e-6) return treeUnit(x, y, z)
  }
  return dx * dx + dy * dy > 1e-6 ? treeUnit(dy, -dx, 0) : treeUnit(dz, 0, -dx)
}

/** Card length before the leaf scale. A pine card carries one needle tuft, so it grows
 * only slowly with the tree; broadleaf cards carry whole sprigs. */
export function treeSprigLength(input: TreeParameters): number {
  if (input.form === 'conifer') return 0.24 + 0.014 * input.heightM + 0.004 * input.spreadM
  return (0.044 * input.heightM + 0.018 * input.spreadM) * (SPRIG_SCALE[input.form] ?? 1.09)
}

const SPRIG_SCALE: Partial<Record<TreeForm, number>> = {
  weeping: 1.34,
  multistem: 0.97,
  cypress: 1.28,
  umbrella: 1.16,
  olive: 1.04,
}

/** How far a form's reflected green leans blue: needles, silver olive leaves and the undersides
 * of willow foliage are cooler than a plain leaf. */
const COOL_TONE: Partial<Record<TreeForm, number>> = {
  conifer: 0.17,
  cypress: 0.16,
  umbrella: 0.12,
  olive: 0.15,
  weeping: 0.11,
}

export function writeTreeSprigs(
  out: TreeWriter,
  shoot: TreeShoot,
  input: TreeParameters,
  palette: FoliagePalette,
  count: number,
) {
  const far = out.sprigCorners === 3
  const random = randomStream(shoot.seed + 109)
  const [sx, sy, sz] = treeUnit(
    shoot.end[0] - shoot.start[0],
    shoot.end[1] - shoot.start[1],
    shoot.end[2] - shoot.start[2],
  )
  const habit = TREE_HABITS[input.form]
  const pine = input.form === 'conifer'
  const cypress = input.form === 'cypress'
  const umbrella = input.form === 'umbrella'
  const radius = input.spreadM / 2
  const length = treeSprigLength(input)
  // The needle photos are dark: sunlit Mediterranean needles are drawn brighter over them.
  const shine = pine ? 0.73 : cypress || umbrella ? 1.1 : 0.83
  // A leader shoot climbs; a bough or twig runs out sideways.
  const flat = Math.sqrt(sx * sx + sz * sz)
  let tuft: { root: Rgb; axis: Rgb; roll: number; size: number; sprig: number } | undefined
  for (let i = 0; i < count; i++) {
    let root: Rgb
    let axis: Rgb
    let widthAxis: Rgb
    let size: number
    if (pine) {
      // Each shoot is clothed along its length in needle-clad branchlets and upturned
      // tufts, so a bough reads as one dense frond. Every
      // card has a crossed twin, so the foliage keeps its volume from any side.
      if (i % 2 === 0 || !tuft) {
        const branchlet = random() < 0.4
        // Tufts stand all along the shoot, thickest toward its growing tip.
        const t = branchlet ? 0.15 + 0.85 * random() : 1 - 0.85 * random() ** 1.4
        const [x, z] = treeCircle(random())
        const spread = branchlet ? 0.25 * random() : 0.35 + 0.4 * random()
        const hx = flat < 0.4 ? 0 : sx / flat,
          hz = flat < 0.4 ? 0 : sz / flat
        tuft = {
          root: along(shoot.start, shoot.end, t),
          axis: treeUnit(
            hx * (0.85 - 0.3 * spread) + x * spread,
            (branchlet ? 0.08 + 0.22 * random() : 0.25 + 0.45 * random()) + sy * 0.3,
            hz * (0.85 - 0.3 * spread) + z * spread,
          ),
          // Branchlets cross in an X about their shoot; tufts face every way.
          roll: branchlet
            ? (random() < 0.5 ? -1 : 1) * Math.PI * (0.25 + 0.1 * random())
            : random() * Math.PI,
          size:
            length *
            input.leafScale *
            (0.75 + 0.5 * random()) *
            (far ? 2.28 : branchlet ? 1.45 : 1),
          sprig: branchlet ? 3 : random() < 0.5 ? 0 : 1,
        }
      } else tuft.roll += Math.PI / 2
      root = tuft.root
      axis = tuft.axis
      size = tuft.size
      const cross = treeUnit(axis[2], 0, -axis[0])
      const up: Rgb = [
        axis[1] * cross[2] - axis[2] * cross[1],
        axis[2] * cross[0] - axis[0] * cross[2],
        axis[0] * cross[1] - axis[1] * cross[0],
      ]
      const [cos, sin] = [Math.cos(tuft.roll), Math.sin(tuft.roll)]
      widthAxis = treeUnit(
        cross[0] * cos + up[0] * sin,
        cross[1] * cos + up[1] * sin,
        cross[2] * cos + up[2] * sin,
      )
    } else {
      // A cypress shoot is clothed evenly, or gaps would open its closed column.
      const t = cypress ? (i + 0.35 + 0.3 * random()) / count : random()
      root = along(shoot.start, shoot.end, t)
      const [x, z] = treeCircle(random())
      axis = cypress
        ? // Scale-leaf sprays hug the column and climb.
          treeUnit(
            sx * 0.55 + x * 0.38,
            sy * 0.65 + 0.72 + (random() - 0.25) * 0.45,
            sz * 0.55 + z * 0.38,
          )
        : umbrella
          ? // Needle tufts sit up on the parasol instead of hanging through it.
            treeUnit(
              sx * 0.72 + x * 0.72,
              sy * 0.32 + 0.24 + (random() - 0.45) * 0.55,
              sz * 0.72 + z * 0.72,
            )
          : treeUnit(
              sx * 0.75 + x * 0.85,
              sy * 0.38 + (random() - 0.31) * 1.4 - habit.pendulous * 1.7,
              sz * 0.75 + z * 0.85,
            )
      const cross = treeUnit(axis[2], 0, -axis[0])
      const roll = (random() - 0.5) * (cypress ? 1.2 : 1.65)
      widthAxis = treeUnit(
        cross[0] - axis[1] * cross[2] * roll,
        (axis[0] * cross[2] - axis[2] * cross[0]) * roll,
        cross[2] + axis[1] * cross[0] * roll,
      )
      // Sprays shorten toward the flame's tip.
      const taper = cypress ? Math.max(0.45, 1.15 - (0.65 * root[1]) / input.heightM) : 1
      size = length * input.leafScale * (0.68 + 0.58 * random()) * (far ? 2.28 : 1) * taper
    }
    const outward = treeUnit(
      root[0] / radius,
      (root[1] / input.heightM - 0.56) * 2.5,
      root[2] / radius,
    )
    const halfWidth = size * (pine ? 0.46 : 0.48)
    const normal = treeUnit(
      outward[0] * 0.8 + axis[0] * 0.2,
      outward[1] * 0.7 + 0.4 + random() * 0.22,
      outward[2] * 0.8 + axis[2] * 0.2,
    )
    // Orient the front toward the crown normal so two-sided lighting is coherent on the exterior.
    const nx = widthAxis[1] * axis[2] - widthAxis[2] * axis[1]
    const ny = widthAxis[2] * axis[0] - widthAxis[0] * axis[2]
    const nz = widthAxis[0] * axis[1] - widthAxis[1] * axis[0]
    const front = nx * normal[0] + ny * normal[1] + nz * normal[2] >= 0
    const tilt = front ? 0.28 : -0.28
    const litNormal = treeUnit(normal[0] + nx * tilt, normal[1] + ny * tilt, normal[2] + nz * tilt)
    const exposure = Math.min(
      1,
      (Math.sqrt(root[0] * root[0] + root[2] * root[2]) / radius) * 0.7 +
        (0.42 * root[1]) / input.heightM,
    )
    const tint = (pine ? 0.13 : 0.27) + 0.3 * exposure + 0.25 * random()
    const tone = foliageTone(palette, tint, shine + 0.15 * exposure)
    tone[2] += (tone[1] - tone[2]) * (COOL_TONE[input.form] ?? 0)
    const first = out.vertices
    out.sprigs[out.cards++] = far ? 3 : pine && tuft ? tuft.sprig : Math.floor(random() * 3)
    for (let corner = 0; corner < out.sprigCorners; corner++) {
      // At the coarse level a card carries several shoots and straddles the twig.
      const tip = corner > 1 ? 1 : 0
      const forward = (tip - (far ? 0.28 : pine ? 0.24 : 0.04)) * size
      const across = far && tip ? 0 : (corner === 0 || corner === 3 ? -1 : 1) * halfWidth
      writeVertex(
        out,
        root[0] + axis[0] * forward + widthAxis[0] * across,
        root[1] + axis[1] * forward + widthAxis[1] * across,
        root[2] + axis[2] * forward + widthAxis[2] * across,
        ...litNormal,
        tone[0] * (tip ? 1 : 0.8),
        tone[1] * (tip ? 1 : 0.85),
        tone[2] * (tip ? 1 : 0.88),
      )
    }
    if (front) {
      writeTriangle(out, first, first + 1, first + 2)
      if (!far) writeTriangle(out, first, first + 2, first + 3)
    } else {
      writeTriangle(out, first, first + 2, first + 1)
      if (!far) writeTriangle(out, first, first + 3, first + 2)
    }
  }
}
