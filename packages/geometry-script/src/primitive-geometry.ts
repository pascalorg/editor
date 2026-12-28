import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { mapsSidesAlike } from './visual-lod-box'

/** Constructors a geometry can be rebuilt with, by `geometry.type`. */
const REBUILT: Record<string, (...args: never[]) => THREE.BufferGeometry> = {
  BoxGeometry: (...a) => new THREE.BoxGeometry(...a),
  SphereGeometry: (...a) => new THREE.SphereGeometry(...a),
  CylinderGeometry: (...a) => new THREE.CylinderGeometry(...a),
  ConeGeometry: (...a) => new THREE.ConeGeometry(...a),
  TorusGeometry: (...a) => new THREE.TorusGeometry(...a),
  TorusKnotGeometry: (...a) => new THREE.TorusKnotGeometry(...a),
  PlaneGeometry: (...a) => new THREE.PlaneGeometry(...a),
  CircleGeometry: (...a) => new THREE.CircleGeometry(...a),
  RingGeometry: (...a) => new THREE.RingGeometry(...a),
  CapsuleGeometry: (...a) => new THREE.CapsuleGeometry(...a),
  DodecahedronGeometry: (...a) => new THREE.DodecahedronGeometry(...a),
  IcosahedronGeometry: (...a) => new THREE.IcosahedronGeometry(...a),
  OctahedronGeometry: (...a) => new THREE.OctahedronGeometry(...a),
  TetrahedronGeometry: (...a) => new THREE.TetrahedronGeometry(...a),
  RoundedBoxGeometry: (...a) => new RoundedBoxGeometry(...a),
}

/** The constructor arguments a geometry was made with, when rebuilding from them gives it back. */
export function constructorArgs(geometry: THREE.BufferGeometry): unknown[] | null {
  const parameters = (geometry as { parameters?: Record<string, unknown> }).parameters
  if (!parameters || geometry.getAttribute('color')) return null
  const type = geometry instanceof RoundedBoxGeometry ? 'RoundedBoxGeometry' : geometry.type
  if (!(type in REBUILT)) return null
  const args = Object.values(parameters)
  if (!args.every((a) => typeof a === 'number' || typeof a === 'boolean')) return null
  const rebuilt = REBUILT[type]!(...(args as never[]))
  try {
    const a = geometry.getAttribute('position')
    const b = rebuilt.getAttribute('position')
    if (!a || !b || a.count !== b.count) return null
    const expectedCount = geometry.index ? geometry.index.count : a.count
    if (geometry.drawRange.start !== 0 || geometry.drawRange.count < expectedCount) return null
    const idxA = geometry.index
    const idxB = rebuilt.index
    if (Boolean(idxA) !== Boolean(idxB)) return null
    if (idxA && idxB) {
      if (idxA.count !== idxB.count) return null
      for (let i = 0; i < idxA.count; i++) {
        if (idxA.getX(i) !== idxB.getX(i)) return null
      }
    }
    for (let i = 0; i < a.count; i++)
      if (
        Math.abs(a.getX(i) - b.getX(i)) > 1e-5 ||
        Math.abs(a.getY(i) - b.getY(i)) > 1e-5 ||
        Math.abs(a.getZ(i) - b.getZ(i)) > 1e-5
      )
        return null
    return [type, ...args.map((v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v))]
  } finally {
    rebuilt.dispose()
  }
}

/**
 * Whether the constructor gives back every stream but the positions. Metric UVs, a second UV
 * layout or edited normals belong to the author, and a rebuilt primitive would replace them.
 */
function hasConstructorStreams(geometry: THREE.BufferGeometry, rebuilt: THREE.BufferGeometry) {
  return Object.entries(geometry.attributes).every(([name, stream]) => {
    if (name === 'position') return true
    const made = rebuilt.getAttribute(/^uv[12]$/.test(name) ? 'uv' : name)
    if (!made || made.itemSize !== stream.itemSize || made.count !== stream.count) return false
    for (let i = 0; i < stream.count; i++)
      for (let c = 0; c < stream.itemSize; c++)
        if (Math.abs(stream.getComponent(i, c) - made.getComponent(i, c)) > 1e-4) return false
    return true
  })
}

/** The same primitive with fewer segments, or null where that would lose something authored. */
export function reducedPrimitive(geometry: THREE.BufferGeometry) {
  const segments: Record<string, number[]> = {
    BoxGeometry: [3, 4, 5],
    CylinderGeometry: [3, 4],
    SphereGeometry: [1, 2],
    ConeGeometry: [2, 3],
    TorusGeometry: [2, 3],
    TorusKnotGeometry: [2, 3],
    CircleGeometry: [1],
    RingGeometry: [2, 3],
    PlaneGeometry: [2, 3],
    RoundedBoxGeometry: [3],
  }
  if (!(geometry.type in segments) && !(geometry instanceof RoundedBoxGeometry)) return null
  const made = constructorArgs(geometry)
  if (!made) return null
  const [name, ...args] = made
  const same = REBUILT[String(name)]!(...(args as never[]))
  const plain = hasConstructorStreams(geometry, same)
  same.dispose()
  if (!plain) return null
  for (const index of segments[String(name)] ?? []) {
    const n = args[index]
    if (typeof n === 'number' && n > 3)
      args[index] = Math.min(n, Math.max(4, 4 * Math.floor(n / 16)))
  }
  if (!(geometry instanceof RoundedBoxGeometry)) return REBUILT[String(name)]!(...(args as never[]))
  // three takes the direction of a rounded side's UVs from the sign of a rounding error, so it
  // turns with the number of segments: take the fewest that keep it.
  const [width, height, depth, fewest, radius] = args as number[]
  const segmentsMade = made[4] as number
  for (let n = fewest!; n <= Math.max(fewest!, segmentsMade / 2); n++) {
    const reduced = new RoundedBoxGeometry(width, height, depth, n, radius)
    if (mapsSidesAlike(geometry, reduced)) return reduced
    reduced.dispose()
  }
  return null
}
