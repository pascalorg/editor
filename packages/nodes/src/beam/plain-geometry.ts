import { BEAM_MATERIAL_LIBRARY_REFS, type BeamNode } from '@pascal-app/core'
import { geometryBounds, geometryHash, type PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import { beamBox, buildBeamGeometry } from './geometry'

/** Resolved top elevation when the node does not specify one. */
export type BeamGeometryDeps = { top: number }

export const buildPlainBeamGeometry: PlainGeometryBuilder<BeamNode, BeamGeometryDeps> = (input) => {
  const { node, detail, depsVersion, previewGeneration } = input
  const box = beamBox(node, node.topElevation ?? input.deps.top)
  const length = box?.size[0] ?? 0
  const hash = geometryHash({
    builderId: 'beam',
    builderVersion: 1,
    detail,
    geometry: {
      length,
      width: node.width,
      depth: node.depth,
      plies: node.material === 'steel' ? 1 : node.plies,
      profile: node.material === 'steel' ? 'steel' : 'timber',
    },
  })
  const parts = []
  if (box) {
    const geometry = buildBeamGeometry(node, length)
    try {
      const matrix = new Matrix4().compose(
        new Vector3(...box.position),
        new Quaternion().setFromEuler(new Euler(0, box.rotationY, 0)),
        new Vector3(1, 1, 1),
      )
      parts.push({
        ...copyPlainMeshPart(geometry, 'beam', 'body', matrix),
        surfaceRole: 'wall',
        ifcRole: 'IfcBeam',
        castShadow: true,
        receiveShadow: true,
        occluder: true,
      })
    } finally {
      geometry.dispose()
    }
  }
  return {
    parts,
    materialSlots: [{ slotId: 'body', materialRef: BEAM_MATERIAL_LIBRARY_REFS[node.material] }],
    bounds: geometryBounds(parts),
    geometryHash: hash,
    detail,
    depsVersion,
    previewGeneration,
  }
}
