import * as THREE from 'three'

export type ScaleGroup = { scale: THREE.Vector3; instances: number[] }

/** Each group is one more draw, so copies of endlessly varied sizes share the closest of these. */
export const MAX_SCALE_GROUPS = 16
/** How far apart, as a ratio on any axis, two scales may be and still share UVs: 1% cannot be seen. */
const TOLERANCES = [1.01, 1.1, 1.25, 1.5, 2]

function ratio(a: THREE.Vector3, b: THREE.Vector3) {
  let widest = 1
  for (const axis of ['x', 'y', 'z'] as const) {
    if (a[axis] !== b[axis]) widest = Math.max(widest, a[axis] / b[axis], b[axis] / a[axis])
  }
  return widest
}

/**
 * The drawn copies of `mesh` by world scale, each group under the scale of its first copy, at most
 * `limit` of them: scales are told apart to 1% when that fits, else as finely as it allows.
 */
export function scaleGroups(mesh: THREE.InstancedMesh, limit = MAX_SCALE_GROUPS): ScaleGroup[] {
  const matrix = new THREE.Matrix4()
  const scales = Array.from({ length: mesh.count }, (_, i) => {
    mesh.getMatrixAt(i, matrix)
    return new THREE.Vector3().setFromMatrixScale(matrix.premultiply(mesh.matrixWorld))
  })
  const group = (tolerance: number, forced: boolean) => {
    const groups: ScaleGroup[] = []
    const collapsed: number[] = []
    for (const [i, scale] of scales.entries()) {
      // Scaled to nothing, as a hidden copy is: it shows no UVs and needs no draw of its own.
      if (scale.lengthSq() < 1e-12) {
        collapsed.push(i)
        continue
      }
      let nearest = groups[0]
      let gap = nearest ? ratio(nearest.scale, scale) : Number.POSITIVE_INFINITY
      for (const candidate of groups) {
        const apart = ratio(candidate.scale, scale)
        if (apart < gap) {
          nearest = candidate
          gap = apart
        }
      }
      if (nearest && (gap <= tolerance || (forced && groups.length >= limit)))
        nearest.instances.push(i)
      else if (groups.length >= limit) return null
      else groups.push({ scale, instances: [i] })
    }
    if (!groups.length) return [{ scale: scales[0]!, instances: collapsed }]
    if (groups.length > 1) {
      for (const entry of groups) entry.instances = []
      for (const [i, scale] of scales.entries()) {
        if (scale.lengthSq() < 1e-12) continue
        let nearest = groups[0]!
        let gap = ratio(nearest.scale, scale)
        for (let g = 1; g < groups.length; g++) {
          const apart = ratio(groups[g]!.scale, scale)
          if (apart < gap) {
            nearest = groups[g]!
            gap = apart
          }
        }
        nearest.instances.push(i)
      }
    }
    groups[0]!.instances.push(...collapsed)
    return groups
  }
  for (const tolerance of TOLERANCES) {
    const groups = group(tolerance, false)
    if (groups) return groups
  }
  return group(TOLERANCES.at(-1)!, true)!
}

function pick(source: THREE.InstancedBufferAttribute, instances: number[]) {
  const { itemSize, normalized } = source
  const array = source.array.slice(0, instances.length * itemSize)
  for (const [to, from] of instances.entries()) {
    for (let k = 0; k < itemSize; k++) array[to * itemSize + k] = source.array[from * itemSize + k]!
  }
  return new THREE.InstancedBufferAttribute(array, itemSize, normalized)
}

/**
 * Leaves `mesh` the copies of the first group and gives each other group a child InstancedMesh: a
 * child stands in its frame, follows its clips and part, and needs no parent to be there. Returns
 * them in the order of `groups`; the attributes `mesh` had are left as they were.
 */
export function splitInstances(mesh: THREE.InstancedMesh, groups: ScaleGroup[]) {
  if (groups.length < 2) return [mesh]
  const { instanceMatrix, instanceColor } = mesh
  return groups.map(({ instances }, i) => {
    const part = i ? new THREE.InstancedMesh(mesh.geometry, mesh.material, 0) : mesh
    part.count = instances.length
    part.instanceMatrix = pick(instanceMatrix, instances)
    part.instanceColor = instanceColor && pick(instanceColor, instances)
    part.boundingBox = null
    part.boundingSphere = null
    if (i) {
      if (mesh.name) part.name = `${mesh.name}_scale_${i + 1}`
      mesh.add(part)
      part.matrixWorld.copy(mesh.matrixWorld)
    }
    return part
  })
}
