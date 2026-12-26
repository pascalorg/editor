import { type ProfileSet, profileRings } from '@pascal-app/core'
import type { GeometryDetail } from '@pascal-app/core/geometry'
import { BufferAttribute, BufferGeometry } from 'three'
import { extrude } from './planar'

/** Uprights run up Y from the foot. A span runs along X about its midpoint.
 * A positive rise sweeps the section radially along a circular centreline. */
export function sweepProfile(
  profile: ProfileSet,
  length: number,
  detail: GeometryDetail,
  horizontal = false,
  rise = 0,
) {
  const segments = detail === 'high' ? 64 : detail === 'medium' ? 32 : 16
  const [outer, ...holes] = profileRings(profile, segments)
  const arc = rise > 0 ? { rise, segments } : undefined
  return extrude(
    {
      surfaceId: 'section',
      frame: horizontal
        ? { origin: [length / 2, 0, 0], uAxis: [0, 0, -1], normal: [1, 0, 0] }
        : { origin: [0, length, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] },
      polygon: outer!,
      thickness: length,
      cutMode: 'none',
    },
    holes,
    arc,
  )
}

export function profileGeometry(profile: ProfileSet, length: number, horizontal: boolean) {
  const part = sweepProfile(profile, length, 'high', horizontal)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(part.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(part.normals, 3))
  geometry.setAttribute('uv', new BufferAttribute(part.uvs!, 2))
  return geometry
}
