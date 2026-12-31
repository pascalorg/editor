import * as THREE from 'three'

export type Point = readonly [number, number]
export type Vec3 = readonly [number, number, number]
export type Vertex = { position: Vec3; normal: Vec3; uv: Point }

export class MeshBuilder {
  private positions: number[] = []
  private normals: number[] = []
  private uvs: number[] = []
  private indices: number[] = []
  private seen = new Map<string, number>()

  private vertex({ position, normal, uv }: Vertex): number {
    const key = [...position, ...normal, ...uv].map((value) => Math.round(value * 1e5)).join()
    let index = this.seen.get(key)
    if (index === undefined) {
      index = this.positions.length / 3
      this.seen.set(key, index)
      this.positions.push(...position)
      this.normals.push(...normal)
      this.uvs.push(...uv)
    }
    return index
  }

  /** Winds the triangle to face the way its normals do. */
  triangle(a: Vertex, b: Vertex, c: Vertex) {
    const face = cross(subtract(b.position, a.position), subtract(c.position, a.position))
    if (Math.hypot(...face) < 1e-10) return
    const mean = add(add(a.normal, b.normal), c.normal)
    const ordered = dot(face, mean) >= 0 ? [a, b, c] : [a, c, b]
    this.indices.push(...ordered.map((vertex) => this.vertex(vertex)))
  }

  build(): THREE.BufferGeometry {
    // An empty attribute would leave a WebGPU vertex slot unbound: keep one invisible triangle.
    if (this.indices.length === 0) {
      this.positions = new Array(9).fill(0)
      this.normals = new Array(9).fill(0)
      this.uvs = new Array(6).fill(0)
      this.indices = [0, 1, 2]
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3))
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3))
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(this.uvs, 2))
    geometry.setAttribute('uv2', new THREE.Float32BufferAttribute(this.uvs, 2))
    geometry.setIndex(this.indices)
    return geometry
  }
}

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const subtract = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
export const normalize = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v) || 1
  return [v[0] / length, v[1] / length, v[2] / length]
}
