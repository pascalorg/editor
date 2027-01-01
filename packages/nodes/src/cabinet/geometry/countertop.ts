import {
  type Brush,
  createGeometryBrush,
  csgEvaluator,
  csgGeometry,
  prepareBrushForCSG,
  SUBTRACTION,
} from '@pascal-app/viewer/geometry'
import { BoxGeometry, BufferGeometry, Float32BufferAttribute, type Group } from 'three'
import { extrude, type Point2 } from '../../element/planar'
import type { GeometryMaterial, GeometryMesh } from '../../shared/geometry-draft'
import { type CabinetSlab, type RunSinkCut, rectangle, sinkOpenings } from '../countertop-layout'
import { addBox } from './shared'

type Openings = ReturnType<typeof sinkOpenings>

// Match the Float32 mesh corners before triangulation. Two nominally aligned rims
// must not acquire a sliver between them that collapses when the buffers are written.
function rim(x: number, z: number, width: number, depth: number): Point2[] {
  return rectangle(x, z, width, depth).map(([u, v]) => [Math.fround(u), Math.fround(v)])
}

// Ear clipping can leave a long diagonal across the narrow bridge between sinks.
// Flip only interior cap edges. Split normals keep walls and the two caps separate.
function improveCapDiagonals(indices: number[], positions: number[]) {
  const stride = positions.length / 3
  const x = (i: number) => positions[i * 3]!
  const z = (i: number) => positions[i * 3 + 2]!
  const turn = (a: number, b: number, c: number) =>
    (x(b) - x(a)) * (z(c) - z(a)) - (z(b) - z(a)) * (x(c) - x(a))
  const cotangent = (a: number, b: number, c: number) =>
    ((x(b) - x(a)) * (x(c) - x(a)) + (z(b) - z(a)) * (z(c) - z(a))) / Math.abs(turn(a, b, c))
  const next = (i: number) => (i % 3 === 2 ? i - 2 : i + 1)
  const edges = new Map<number, number>()
  // Rebuild adjacency after a flip. Bound the work on unusually long runs.
  for (let pass = 0; pass < indices.length / 3; pass++) {
    edges.clear()
    let changed = false
    for (let i = 0; i < indices.length; i++) {
      const a = indices[i]!,
        b = indices[next(i)]!,
        c = indices[next(next(i))]!
      const winding = turn(a, b, c)
      if (!winding) continue // vertical wall in XZ
      const j = edges.get(b * stride + a)
      if (j === undefined) {
        edges.set(a * stride + b, i)
        continue
      }
      const d = indices[next(next(j))]!
      if (turn(d, b, c) * winding <= 0 || turn(c, a, d) * winding <= 0) continue
      // Local Delaunay test. Keep the existing diagonal on a near tie.
      if (cotangent(c, a, b) + cotangent(d, b, a) >= -1e-10) continue
      indices[i] = d
      indices[j] = c
      changed = true
      break
    }
    if (!changed) break
  }
}

function cutSlab(slab: CabinetSlab, openings: Openings) {
  const [w, h, d] = slab.size
  const [cx, , cz] = slab.position
  const holes = openings.map(({ x, z, width, depth }) => rim(x - cx, z - cz, width, depth))
  let part
  try {
    part = extrude(
      {
        surfaceId: 'top',
        frame: { origin: [0, h / 2, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] },
        polygon: rim(0, 0, w, d),
        thickness: h,
        cutMode: 'analytic-2d',
      },
      holes,
    )
  } catch {
    // Overlapping or edge-crossing cuts cannot be represented as interior rings.
    return null
  }

  // Reuse exact corners within each face but keep the sharp cap/reveal normals.
  // Anchor UVs to the original box so cutting a hole does not move the finish.
  const corners = new Map<string, number>()
  const positions: number[] = [],
    normals: number[] = [],
    uvs: number[] = [],
    indices: number[] = []
  const { positions: p, normals: n } = part
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i]!,
      y = p[i + 1]!,
      z = p[i + 2]!
    const nx = n[i]!,
      ny = n[i + 1]!,
      nz = n[i + 2]!
    const key = [x, y, z, nx, ny, nz].join(',')
    let index = corners.get(key)
    if (index === undefined) {
      index = corners.size
      corners.set(key, index)
      positions.push(x, y, z)
      normals.push(nx, ny, nz)
      if (ny) uvs.push(w / 2 + x, d / 2 - ny * z)
      else if (nx) uvs.push(d / 2 - nx * z, h / 2 + y)
      else uvs.push(w / 2 + nz * x, h / 2 + y)
    }
    indices.push(index)
  }
  improveCapDiagonals(indices, positions)
  const uv = new Float32BufferAttribute(uvs, 2)
  return new BufferGeometry()
    .setAttribute('position', new Float32BufferAttribute(positions, 3))
    .setAttribute('normal', new Float32BufferAttribute(normals, 3))
    .setAttribute('uv', uv)
    .setAttribute('uv2', uv.clone())
    .setIndex(indices)
}

function subtractBoxes(countertop: GeometryMesh, openings: Openings, thickness: number) {
  let result = createGeometryBrush(countertop.geometry)
  result.position.copy(countertop.position)
  prepareBrushForCSG(result)
  for (const { x, z, width, depth } of openings) {
    const cutter = createGeometryBrush(new BoxGeometry(width, thickness * 4, depth))
    cutter.position.set(x, countertop.position.y, z)
    prepareBrushForCSG(cutter)
    const next = csgEvaluator.evaluate(result, cutter, SUBTRACTION) as Brush
    prepareBrushForCSG(next)
    cutter.geometry.dispose()
    if (result.geometry !== countertop.geometry) result.geometry.dispose()
    result = next
  }
  return csgGeometry(result)
}

export function addCountertop(
  group: Group,
  slab: CabinetSlab,
  material: GeometryMaterial,
  name: string,
  cuts: RunSinkCut[],
) {
  const top = addBox(group, slab.size, slab.position, material, name, 'countertop')
  if (!cuts.length) return
  const openings = sinkOpenings(cuts)
  if (!openings.length) return
  const geometry = cutSlab(slab, openings) ?? subtractBoxes(top, openings, slab.size[1])
  top.geometry.dispose()
  top.geometry = geometry
}
