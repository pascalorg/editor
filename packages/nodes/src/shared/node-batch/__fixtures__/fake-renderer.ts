import { BufferAttribute, BufferGeometry, type Mesh } from 'three'

/** Three's bookkeeping: buffers are created once, then rewritten by range, and die with a known geometry. */
export function fakeRenderer() {
  const versions = new Map<BufferAttribute, number>()
  const known = new Set<BufferGeometry>()
  let bytes = 0
  const update = (attribute: BufferAttribute) => {
    const version = versions.get(attribute)
    if (version !== undefined && version >= attribute.version) return
    bytes +=
      version === undefined || !attribute.updateRanges.length
        ? attribute.array.byteLength
        : attribute.updateRanges.reduce((sum, { count }) => sum + count * 4, 0)
    if (version !== undefined) attribute.clearUpdateRanges()
    versions.set(attribute, attribute.version)
  }
  return {
    versions,
    take() {
      const taken = bytes
      bytes = 0
      return taken
    },
    /** What a draw copies when its shader reads every attribute, whatever was copied ahead. */
    draw({ geometry }: Mesh) {
      update(geometry.index!)
      for (const attribute of Object.values(geometry.attributes)) update(attribute as BufferAttribute)
    },
    _attributes: {
      has: (attribute: BufferAttribute) => versions.has(attribute),
      get: (attribute: BufferAttribute) => ({ version: versions.get(attribute) }),
      update,
    },
    _geometries: {
      has: (geometry: BufferGeometry) => known.has(geometry),
      initGeometry(geometry: BufferGeometry) {
        known.add(geometry)
        geometry.addEventListener('dispose', () => {
          known.delete(geometry)
          for (const attribute of [geometry.index, ...Object.values(geometry.attributes)])
            versions.delete(attribute as BufferAttribute)
        })
      },
    },
  }
}

export function shape(vertices: number, seed = 1) {
  const data = new Float32Array(vertices * 3).map((_, i) => ((i * 7919 + seed) % 101) / 10)
  return new BufferGeometry()
    .setAttribute('position', new BufferAttribute(data, 3))
    .setAttribute('normal', new BufferAttribute(data.slice(), 3))
}

/** `shape` with every other attribute that a loaded model may carry. */
export function mappedShape(vertices: number, seed = 1) {
  const geometry = shape(vertices, seed)
  for (const [name, size] of Object.entries({ uv: 2, uv1: 2, tangent: 4, color: 3 }))
    geometry.setAttribute(name, new BufferAttribute(new Float32Array(vertices * size), size))
  return geometry
}
