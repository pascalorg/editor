import { BufferGeometry, Float32BufferAttribute, Vector2, Vector3 } from 'three'

/** Steps of a full round outline. A multiple of 4 keeps a vertex on all four tangents. */
export const ELLIPSE_SEGMENTS = 64

/** One straight run of an outline, with the outward normal at each end. */
export type ContourEdge = { a: Vector2; b: Vector2; na: Vector2; nb: Vector2 }

/** An outline drawn in by `inset`, always with the same number of edges. */
export type Contour = (inset: number) => ContourEdge[]

/** A cross-section point: how far in from the outline, and where through the wall. */
export type ProfilePoint = { inset: number; z: number }

type Vertex = { p: Vector3; n: Vector3; u: number; v: number }

/** Collects triangles with given normals, wound to face them. */
export class SurfaceBuilder {
  private positions: number[] = []
  private normals: number[] = []
  private uvs: number[] = []

  triangle(a: Vertex, b: Vertex, c: Vertex) {
    const face = b.p.clone().sub(a.p).cross(c.p.clone().sub(a.p))
    if (face.lengthSq() < 1e-20) return
    const facing = face.dot(a.n.clone().add(b.n).add(c.n)) >= 0
    for (const { p, n, u, v } of facing ? [a, b, c] : [a, c, b]) {
      this.positions.push(p.x, p.y, p.z)
      this.normals.push(n.x, n.y, n.z)
      this.uvs.push(u, v)
    }
  }

  convex(vertices: Vertex[]) {
    for (let i = 2; i < vertices.length; i++)
      this.triangle(vertices[0]!, vertices[i - 1]!, vertices[i]!)
  }

  build() {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(this.positions, 3))
    geometry.setAttribute('normal', new Float32BufferAttribute(this.normals, 3))
    geometry.setAttribute('uv', new Float32BufferAttribute(this.uvs, 2))
    return geometry
  }
}

/** The ellipse of half-axes `rx` × `ry` about the origin, or its arc between two angles. */
export function ellipseContour(rx: number, ry: number, from = 0, to = 2 * Math.PI): Contour {
  const steps = Math.max(2, Math.round((ELLIPSE_SEGMENTS * (to - from)) / (2 * Math.PI)))
  return (inset) => {
    const a = Math.max(rx - inset, 1e-4)
    const b = Math.max(ry - inset, 1e-4)
    const at = (i: number) => {
      const angle = from + ((to - from) * i) / steps
      const x = Math.cos(angle)
      const y = Math.sin(angle)
      return { p: new Vector2(a * x, b * y), n: new Vector2(b * x, a * y).normalize() }
    }
    return Array.from({ length: steps }, (_, i) => {
      const start = at(i)
      const end = at(i + 1)
      return { a: start.p, b: end.p, na: start.n, nb: end.n }
    })
  }
}

/** The half of the ellipse on `side`, closed by a straight edge `clearance` off the middle. */
export function halfEllipseContour(
  rx: number,
  ry: number,
  side: -1 | 1,
  clearance: number,
): Contour {
  return (inset) => {
    const a = Math.max(rx - inset, 1e-4)
    const meet = Math.min(clearance + inset, a * 0.999)
    const reach = Math.acos(meet / a)
    const steps = ELLIPSE_SEGMENTS / 2
    const b = Math.max(ry - inset, 1e-4)
    const at = (i: number) => {
      const angle = reach * ((2 * i) / steps - 1)
      const x = side * Math.cos(angle)
      const y = Math.sin(angle)
      return { p: new Vector2(a * x, b * y), n: new Vector2(b * x, a * y).normalize() }
    }
    const edges = Array.from({ length: steps }, (_, i) => {
      const start = at(i)
      const end = at(i + 1)
      return { a: start.p, b: end.p, na: start.n, nb: end.n }
    })
    const inward = new Vector2(-side, 0)
    edges.push({ a: at(steps).p, b: at(0).p, na: inward, nb: inward })
    return edges
  }
}

/** A closed rectangular section `width` wide between two depths, its inner edges eased. */
export function ringProfile(width: number, back: number, front: number): ProfilePoint[] {
  const ease = Math.min(0.003, width / 4, (front - back) / 4)
  return [
    { inset: 0, z: back },
    { inset: width - ease, z: back },
    { inset: width, z: back + ease },
    { inset: width, z: front - ease },
    { inset: width - ease, z: front },
    { inset: 0, z: front },
    { inset: 0, z: back },
  ]
}

/**
 * Runs a cross-section round an outline. The section goes in along its back, so its outside is on
 * the right. UVs are metres: across the section, then along the outline, as the grain of a bent rail.
 */
export function sweepContour(surface: SurfaceBuilder, contour: Contour, profile: ProfilePoint[]) {
  const along = [0]
  for (const { a, b } of contour(0)) along.push(along[along.length - 1]! + a.distanceTo(b))
  let across = 0
  for (let k = 1; k < profile.length; k++) {
    const from = profile[k - 1]!
    const to = profile[k]!
    const length = Math.hypot(to.inset - from.inset, to.z - from.z)
    if (length < 1e-9) continue
    const inward = (to.z - from.z) / length
    const facing = -(to.inset - from.inset) / length
    const outer = contour(from.inset)
    const inner = contour(to.inset)
    const vertex = (p: Vector2, z: number, n: Vector2, u: number, v: number): Vertex => ({
      p: new Vector3(p.x, p.y, z),
      n: new Vector3(-n.x * inward, -n.y * inward, facing),
      u,
      v,
    })
    for (let i = 0; i < outer.length; i++) {
      const o = outer[i]!
      const n = inner[i]!
      const v0 = along[i]!
      const v1 = along[i + 1]!
      const corners = [
        vertex(o.a, from.z, o.na, across, v0),
        vertex(o.b, from.z, o.nb, across, v1),
        vertex(n.b, to.z, n.nb, across + length, v1),
        vertex(n.a, to.z, n.na, across + length, v0),
      ]
      surface.convex(corners)
    }
    across += length
  }
}

/** Closes the two ends of an arc swept with a convex section. */
export function capSweepEnds(surface: SurfaceBuilder, contour: Contour, profile: ProfilePoint[]) {
  for (const end of [0, -1]) {
    const run = contour(0).at(end)!
    const direction = run.b.clone().sub(run.a).normalize()
    if (end === 0) direction.negate()
    const n = new Vector3(direction.x, direction.y, 0)
    surface.convex(
      profile.map(({ inset, z }) => {
        const edge = contour(inset).at(end)!
        const p = end === 0 ? edge.a : edge.b
        return { p: new Vector3(p.x, p.y, z), n, u: inset, v: z }
      }),
    )
  }
}

/** A round frame, or the casing round one: `width` wide inside half-axes `rx` × `ry`. */
export function ellipticalRingGeometry(
  rx: number,
  ry: number,
  width: number,
  back: number,
  front: number,
): BufferGeometry {
  const surface = new SurfaceBuilder()
  sweepContour(surface, ellipseContour(rx, ry), ringProfile(width, back, front))
  return surface.build()
}
