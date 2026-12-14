import {
  type GroundRead,
  HEDGE_EDGING_ACROSS,
  type HedgeFootRun,
  type HedgeFootStation,
  type HedgeFormInput,
  type HedgeMesh,
  hashSeed,
  hedgeEdgingCost,
  hedgeEdgingLoops,
  hedgeLateral,
  hedgeNormal,
  randomStream,
} from '@pascal-app/core'
import { type MeshWriter, type Rgb, writeTriangle, writeVertex } from '../shared/foliage'

/**
 * What lines the foot of a hedge, as plain geometry beside its body: a row of stone or brick
 * blocks, or a strip of gravel or mulch, in a band round the hedge. An open run is ringed by one
 * band, round its sides and both ends; a ring hedge has one band on each side. Each band is cut
 * into the pieces `hedgeEdgingLoops` counts, stretched to fit, and stands on the ground it is
 * read on. Like the body: only `+ − × ÷` and `Math.sqrt`, and the hedge's seed.
 */

/** A point of a band's outline: a place on the centreline, the way out, and the band's reach. */
type Frame = { x: number; z: number; dx: number; dz: number; inner: number; outer: number }

/** Linear RGB of each edging, how far it stands proud of the ground, and how much it varies. */
type Look = { color: Rgb; proud: number; vary: number; gap: number }
const LOOKS: Record<Exclude<HedgeFormInput['edging'], 'none'>, Look> = {
  stone: { color: [0.3, 0.285, 0.25], proud: 0.08, vary: 0.4, gap: 0.015 },
  brick: { color: [0.3, 0.075, 0.04], proud: 0.05, vary: 0.35, gap: 0.01 },
  gravel: { color: [0.46, 0.4, 0.31], proud: 0.025, vary: 0.55, gap: 0 },
  mulch: { color: [0.075, 0.038, 0.02], proud: 0.04, vary: 0.7, gap: 0 },
}

/** Segments in each quarter of a band's round end. */
const END_STEPS = 8

/** The outline of each band round a run, as frames in order round it. */
function bandsOf(run: HedgeFootRun, input: HedgeFormInput): Frame[][] {
  const inner = input.width / 2 + input.edgingOffset
  const outer = inner + input.edgingWidth
  const side = (station: HedgeFootStation, sign: 1 | -1): Frame => {
    const [nx, nz] = hedgeNormal(station)
    return {
      x: station.x,
      z: station.z,
      dx: nx * sign,
      dz: nz * sign,
      // On the inside of a tight turn the band stops short of the turn's centre, as the body does.
      inner: Math.abs(hedgeLateral(station, sign * inner)),
      outer: Math.abs(hedgeLateral(station, sign * outer)),
    }
  }
  if (run.ring) return [run.stations.map((s) => side(s, 1)), run.stations.map((s) => side(s, -1))]
  // Round an end: from one side, over the end, to the other, a quarter at a time. The body comes
  // to a point at its tip, so past it the band keeps only its offset and width: half an ellipse,
  // not a circle as wide as the hedge, which would close an opening between two runs.
  const reach = (across: number, along: number, cos: number, sin: number) => {
    const b = Math.max(1e-3, along)
    return (across * b) / Math.hypot(b * cos, across * sin)
  }
  const [innerPast, outerPast] = [input.edgingOffset, input.edgingOffset + input.edgingWidth]
  const end = (station: HedgeFootStation, sign: 1 | -1): Frame[] => {
    const [nx, nz] = hedgeNormal(station)
    const [tx, tz] = [station.tx * sign, station.tz * sign]
    const frames: Frame[] = []
    for (let quarter = 0; quarter < 2; quarter++)
      for (let n = 1; n <= END_STEPS; n++) {
        if (quarter === 1 && n === END_STEPS) break
        const u = n / END_STEPS
        const [c, s] = [(1 - u * u) / (1 + u * u), (2 * u) / (1 + u * u)]
        const [cos, sin] = quarter === 0 ? [c, s] : [-s, c]
        frames.push({
          x: station.x,
          z: station.z,
          dx: sign * nx * cos + tx * sin,
          dz: sign * nz * cos + tz * sin,
          inner: reach(inner, innerPast, cos, sin),
          outer: reach(outer, outerPast, cos, sin),
        })
      }
    return frames
  }
  const first = run.stations[0] as HedgeFootStation
  const last = run.stations[run.stations.length - 1] as HedgeFootStation
  return [
    [
      ...run.stations.map((s) => side(s, 1)),
      ...end(last, 1),
      ...run.stations.map((s) => side(s, -1)).reverse(),
      ...end(first, -1),
    ],
  ]
}

/** A closed outline cut into `pieces` evenly by the length of its middle: `pieces` frames. */
function cut(frames: Frame[], pieces: number, shift: (k: number) => number): Frame[] {
  const count = frames.length
  const along = new Float64Array(count + 1)
  const middle = (f: Frame): [number, number] => [
    f.x + f.dx * (f.inner + f.outer) * 0.5,
    f.z + f.dz * (f.inner + f.outer) * 0.5,
  ]
  for (let i = 0; i < count; i++) {
    const [ax, az] = middle(frames[i] as Frame)
    const [bx, bz] = middle(frames[(i + 1) % count] as Frame)
    along[i + 1] = (along[i] as number) + Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az))
  }
  const total = along[count] as number
  const out: Frame[] = []
  let i = 0
  for (let k = 0; k < pieces; k++) {
    const target = (total * (k + shift(k))) / pieces
    while (i < count - 1 && (along[i + 1] as number) <= target) i++
    const span = (along[i + 1] as number) - (along[i] as number)
    const t = span > 0 ? Math.min(1, Math.max(0, (target - (along[i] as number)) / span)) : 0
    const [a, b] = [frames[i] as Frame, frames[(i + 1) % count] as Frame]
    const mix = (p: number, q: number) => p + (q - p) * t
    let [dx, dz] = [mix(a.dx, b.dx), mix(a.dz, b.dz)]
    const d = Math.sqrt(dx * dx + dz * dz) || 1
    dx /= d
    dz /= d
    out.push({
      x: mix(a.x, b.x),
      z: mix(a.z, b.z),
      dx,
      dz,
      inner: mix(a.inner, b.inner),
      outer: mix(a.outer, b.outer),
    })
  }
  return out
}

/** Writes a triangle wound to face the way `(fx, fy, fz)` points. */
function facing(
  out: MeshWriter,
  a: number,
  b: number,
  c: number,
  fx: number,
  fy: number,
  fz: number,
) {
  const p = out.position
  const [ax, ay, az] = [p[a * 3] as number, p[a * 3 + 1] as number, p[a * 3 + 2] as number]
  const [ux, uy, uz] = [
    (p[b * 3] as number) - ax,
    (p[b * 3 + 1] as number) - ay,
    (p[b * 3 + 2] as number) - az,
  ]
  const [vx, vy, vz] = [
    (p[c * 3] as number) - ax,
    (p[c * 3 + 1] as number) - ay,
    (p[c * 3 + 2] as number) - az,
  ]
  const [cx, cy, cz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
  if (cx * fx + cy * fy + cz * fz >= 0) writeTriangle(out, a, b, c)
  else writeTriangle(out, a, c, b)
}

/** A strip of gravel or mulch: mounded a little across, mottled vertex by vertex. */
function writeStrip(
  out: MeshWriter,
  frames: Frame[],
  look: Look,
  ground: GroundRead,
  random: () => number,
) {
  const across = HEDGE_EDGING_ACROSS
  for (const f of frames)
    for (let c = 0; c <= across; c++) {
      const r = f.inner + ((f.outer - f.inner) * c) / across
      const [x, z] = [f.x + f.dx * r, f.z + f.dz * r]
      const edge = c === 0 || c === across
      const y = ground.heightAt(x, z) + (edge ? 0.004 : look.proud * (0.75 + 0.5 * random()))
      const tone = 1 - look.vary / 2 + look.vary * random()
      const tint = 0.94 + 0.12 * random()
      writeVertex(
        out,
        x,
        y,
        z,
        0,
        1,
        0,
        look.color[0] * tone * tint,
        look.color[1] * tone,
        (look.color[2] * tone) / tint,
      )
    }
  const count = frames.length
  for (let k = 0; k < count; k++) {
    const [a, b] = [k * (across + 1), ((k + 1) % count) * (across + 1)]
    for (let c = 0; c < across; c++) {
      facing(out, a + c, a + c + 1, b + c, 0, 1, 0)
      facing(out, a + c + 1, b + c + 1, b + c, 0, 1, 0)
    }
  }
}

/** A quad of four new vertices with one flat normal, turned to face it. */
function writeFace(
  out: MeshWriter,
  corners: readonly (readonly [number, number, number])[],
  normal: readonly [number, number, number],
  color: Rgb,
) {
  const base = out.vertices
  for (const [x, y, z] of corners)
    writeVertex(out, x, y, z, normal[0], normal[1], normal[2], color[0], color[1], color[2])
  facing(out, base, base + 1, base + 2, normal[0], normal[1], normal[2])
  facing(out, base, base + 2, base + 3, normal[0], normal[1], normal[2])
}

const flat = (x: number, z: number): [number, number, number] => {
  const d = Math.sqrt(x * x + z * z) || 1
  return [x / d, 0, z / d]
}

/** A row of stone or brick blocks, one a piece: a top and four sides, sunk into the ground. */
function writeBlocks(
  out: MeshWriter,
  frames: Frame[],
  look: Look,
  ground: GroundRead,
  random: () => number,
) {
  const count = frames.length
  const g = look.gap / 2
  for (let k = 0; k < count; k++) {
    const [f0, f1] = [frames[k] as Frame, frames[(k + 1) % count] as Frame]
    // A block between two cuts, short of each by half a joint and inside the band by as much.
    const along = (f: Frame, r: number): [number, number] => [f.x + f.dx * r, f.z + f.dz * r]
    const ends = (f: Frame, o: Frame) => {
      const [ix, iz] = along(f, f.inner + g)
      const [ox, oz] = along(f, f.outer - g)
      const [jx, jz] = along(o, o.inner + g)
      const [px, pz] = along(o, o.outer - g)
      const [li, lo] = [
        Math.sqrt((jx - ix) * (jx - ix) + (jz - iz) * (jz - iz)),
        Math.sqrt((px - ox) * (px - ox) + (pz - oz) * (pz - oz)),
      ]
      const [ti, to] = [li > 0 ? Math.min(0.45, g / li) : 0, lo > 0 ? Math.min(0.45, g / lo) : 0]
      return [
        [ix + (jx - ix) * ti, iz + (jz - iz) * ti],
        [ox + (px - ox) * to, oz + (pz - oz) * to],
      ] as const
    }
    const [i0, o0] = ends(f0, f1)
    const [i1, o1] = ends(f1, f0)
    const plan = [i0, o0, o1, i1]
    const heights = plan.map(([x, z]) => ground.heightAt(x, z))
    const top = Math.max(...heights) + look.proud * (0.8 + 0.4 * random())
    const bottom = Math.min(...heights) - 0.06
    const tone = 1 - look.vary / 2 + look.vary * random()
    const color: Rgb = [
      look.color[0] * tone * (0.95 + 0.1 * random()),
      look.color[1] * tone,
      look.color[2] * tone,
    ]
    const side: Rgb = [color[0] * 0.8, color[1] * 0.8, color[2] * 0.8]
    writeFace(
      out,
      plan.map(([x, z]) => [x, top, z] as const),
      [0, 1, 0],
      color,
    )
    const [mx, mz] = [(i0[0] + o0[0] + o1[0] + i1[0]) / 4, (i0[1] + o0[1] + o1[1] + i1[1]) / 4]
    for (let e = 0; e < 4; e++) {
      const [a, b] = [
        plan[e] as readonly [number, number],
        plan[(e + 1) % 4] as readonly [number, number],
      ]
      writeFace(
        out,
        [
          [a[0], bottom, a[1]],
          [b[0], bottom, b[1]],
          [b[0], top, b[1]],
          [a[0], top, a[1]],
        ],
        flat((a[0] + b[0]) / 2 - mx, (a[1] + b[1]) / 2 - mz),
        side,
      )
    }
  }
}

/** The edging round one run, a mesh a band; nothing when the hedge has none. */
export function buildEdging(
  input: HedgeFormInput,
  run: HedgeFootRun,
  runIndex: number,
  ground: GroundRead,
  meshes: HedgeMesh[],
) {
  const loops = hedgeEdgingLoops(run, input)
  if (input.edging === 'none' || loops.length === 0) return
  const edging = input.edging
  const bands = bandsOf(run, input)
  loops.forEach((pieces, band) => {
    const random = randomStream(hashSeed(input.seed, runIndex, -11, band))
    const blocks = edging === 'stone' || edging === 'brick'
    // Stones are laid at uneven lengths; bricks and strips evenly.
    const shift =
      edging === 'stone' ? (k: number) => (k === 0 ? 0 : (random() - 0.5) * 0.5) : () => 0
    const frames = cut(bands[band] as Frame[], pieces, shift)
    const { vertices, triangles } = hedgeEdgingCost(edging, pieces)
    const out: MeshWriter = {
      position: new Float32Array(vertices * 3),
      normal: new Float32Array(vertices * 3),
      color: new Float32Array(vertices * 3),
      index: vertices > 65535 ? new Uint32Array(triangles * 3) : new Uint16Array(triangles * 3),
      vertices: 0,
      indices: 0,
    }
    if (blocks) writeBlocks(out, frames, LOOKS[edging], ground, random)
    else writeStrip(out, frames, LOOKS[edging], ground, random)
    meshes.push({
      position: out.position,
      normal: out.normal,
      color: out.color,
      index: out.index,
      bodyIndexCount: out.index.length,
    })
  })
}
