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
