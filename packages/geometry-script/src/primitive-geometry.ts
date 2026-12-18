import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'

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
  for (const index of segments[String(name)] ?? []) {
    const n = args[index]
    if (typeof n === 'number' && n > 3)
      args[index] = Math.min(n, Math.max(4, 4 * Math.floor(n / 16)))
  }
  return REBUILT[String(name)]!(...(args as never[]))
}
