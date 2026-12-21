// Frames as matrices, and the triangles a three.js object draws, gathered into the site frame.
import * as THREE from 'three'

export type Vec3 = [number, number, number]
export type Frame = { position: Vec3; axes: [Vec3, Vec3, Vec3] }

export function frameMatrix(frame: Frame): THREE.Matrix4 {
  const [x, y, z] = frame.axes.map((axis) => new THREE.Vector3(...axis)) as [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
  ]
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(...frame.position)
}

export function matrixFrame(matrix: THREE.Matrix4): Frame {
  const e = matrix.elements
  return {
    position: [e[12]!, e[13]!, e[14]!],
    axes: [
      [e[0]!, e[1]!, e[2]!],
      [e[4]!, e[5]!, e[6]!],
      [e[8]!, e[9]!, e[10]!],
    ],
  }
}

/** `parent` composed with a local translation and rotation (three's Euler, order XYZ). */
export function composeFrame(parent: Frame, position: Vec3, rotation: Vec3 = [0, 0, 0]): Frame {
  const local = new THREE.Matrix4().compose(
    new THREE.Vector3(...position),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...rotation, 'XYZ')),
    new THREE.Vector3(1, 1, 1),
  )
  return matrixFrame(frameMatrix(parent).multiply(local))
}

export function pointIn(frame: Frame, p: Vec3): Vec3 {
  return [0, 1, 2].map(
    (i) =>
      frame.position[i]! +
      frame.axes[0][i]! * p[0] +
      frame.axes[1][i]! * p[1] +
      frame.axes[2][i]! * p[2],
  ) as Vec3
}

/** How far apart two frames are: the larger of the origins' distance and the axes' largest gap. */
export function frameGap(a: Frame, b: Frame): number {
  let gap = Math.hypot(...([0, 1, 2].map((i) => a.position[i]! - b.position[i]!) as Vec3))
  for (let k = 0; k < 3; k++)
    for (let i = 0; i < 3; i++) gap = Math.max(gap, Math.abs(a.axes[k]![i]! - b.axes[k]![i]!))
  return gap
}

/** Triangles in the site frame, vertices compacted to those the triangles use. */
export class TriangleSink {
  readonly positions: number[] = []
  readonly indices: number[] = []

  get triangleCount(): number {
    return this.indices.length / 3
  }

  /**
   * The triangles `geometry` draws (its groups when it has any, as a multi-material mesh draws
   * them; else its draw range), each vertex moved by `matrix` into the site frame.
   */
  add(geometry: THREE.BufferGeometry, matrix: THREE.Matrix4): void {
    const position = geometry.getAttribute('position')
    if (!position || position.count === 0) return
    const index = geometry.getIndex()
    const total = index ? index.count : position.count
    const ranges = geometry.groups.length
      ? geometry.groups.map((group) => [group.start, group.count] as const)
      : [
          [
            geometry.drawRange.start,
            Math.min(total - geometry.drawRange.start, geometry.drawRange.count),
          ] as const,
        ]
    const remap = new Map<number, number>()
    const vertex = new THREE.Vector3()
    const at = (i: number) => {
      const source = index ? index.getX(i) : i
      let mapped = remap.get(source)
      if (mapped === undefined) {
        mapped = this.positions.length / 3
        vertex.fromBufferAttribute(position, source).applyMatrix4(matrix)
        this.positions.push(vertex.x, vertex.y, vertex.z)
        remap.set(source, mapped)
      }
      return mapped
    }
    for (const [start, count] of ranges) {
      const end = Math.min(total, start + count)
      for (let i = start; i + 2 < end; i += 3) this.indices.push(at(i), at(i + 1), at(i + 2))
    }
  }

  /** Every visible mesh under `root` but `root`'s own geometry, placed by `site` ∘ its matrix. */
  addObject(
    root: THREE.Object3D,
    site: THREE.Matrix4,
    accept: (mesh: THREE.Mesh) => boolean = () => true,
  ): void {
    root.updateMatrixWorld(true)
    const rootInverse = root.matrixWorld.clone().invert()
    root.traverseVisible((object) => {
      const mesh = object as THREE.Mesh
      if (!mesh.isMesh || mesh === root || !accept(mesh)) return
      this.add(mesh.geometry, site.clone().multiply(rootInverse).multiply(mesh.matrixWorld))
    })
  }

  append(other: TriangleSink): void {
    const offset = this.positions.length / 3
    for (const value of other.positions) this.positions.push(value)
    for (const i of other.indices) this.indices.push(i + offset)
  }
}
