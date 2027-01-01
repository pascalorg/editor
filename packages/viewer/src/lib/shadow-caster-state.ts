import type { Material, Object3D } from 'three'

export function materialDepthPolicy(material: Material, visible: boolean): string | number {
  const mat = material as import('three').MeshStandardMaterial
  const sideCode =
    mat.shadowSide === null || mat.shadowSide === undefined ? mat.side : mat.shadowSide + 4
  const flags = sideCode * 4 + Number(visible) * 2 + Number(mat.alphaHash)
  if (!mat.alphaTest && !mat.alphaHash && !mat.alphaMap && !mat.displacementMap) return flags
  return [
    flags,
    mat.alphaTest,
    mat.opacity,
    mat.alphaMap?.id,
    mat.alphaMap?.version,
    mat.map?.id,
    mat.map?.version,
    mat.displacementMap?.id,
    mat.displacementMap?.version,
    mat.displacementScale,
    mat.displacementBias,
  ].join(',')
}

export type InstanceShadowState = {
  matricesRef: unknown
  matricesVersion: number
  morphRef: unknown
  morphVersion: number
  count: number
  infoHash: number
}

export type InstanceCaster = Object3D & {
  isInstancedMesh?: boolean
  isBatchedMesh?: boolean
  count?: number
  instanceMatrix?: { version?: number } | null
  morphTexture?: { version?: number } | null
  _matricesTexture?: { version?: number } | null
  _instanceInfo?: ReadonlyArray<{ active: boolean; visible: boolean; geometryIndex: number }>
  _geometryInfo?: ReadonlyArray<{ active: boolean; start: number; count: number }>
}

function hashBatchedInfo(caster: InstanceCaster): number {
  // Linked templates publish real owner/source visibility changes via requestShadowUpdate.
  // Their per-eye furniture gate also uses setVisibleAt, without changing depth ownership.
  const includeVisibility =
    caster.userData.linkedTemplate !== true && caster.userData.linkedBatchedProxy !== true
  const instanceInfo = caster._instanceInfo
  const geometryInfo = caster._geometryInfo
  let h = (instanceInfo?.length ?? 0) | 0
  if (instanceInfo) {
    for (let i = 0; i < instanceInfo.length; i++) {
      const entry = instanceInfo[i]!
      const word =
        (entry.geometryIndex << 2) |
        (entry.active ? 2 : 0) |
        (includeVisibility && entry.visible ? 1 : 0)
      h = Math.imul(h ^ word, 2654435761) | 0
    }
  }
  h = Math.imul(h ^ (geometryInfo?.length ?? 0), 2654435761) | 0
  if (geometryInfo) {
    for (let i = 0; i < geometryInfo.length; i++) {
      const entry = geometryInfo[i]!
      const word = (entry.active ? 1 : 0) ^ (entry.start << 1) ^ (entry.count << 9)
      h = Math.imul(h ^ word, 2654435761) | 0
    }
  }
  return h
}

export function instanceStateChanged(
  caster: InstanceCaster,
  memo: { instanceState?: InstanceShadowState },
  alreadyChanged: boolean,
  eyeSlices: boolean,
  probe = false,
): boolean {
  const batched = caster.isBatchedMesh
  const matricesRef = batched ? caster._matricesTexture : caster.instanceMatrix
  const matricesVersion = eyeSlices ? -1 : (matricesRef?.version ?? -1)
  const morphRef = caster.morphTexture
  const morphVersion = morphRef?.version ?? -1
  const count = batched ? (caster._instanceInfo?.length ?? 0) : eyeSlices ? 0 : (caster.count ?? 0)
  const infoHash = batched ? hashBatchedInfo(caster) : 0
  const prev = memo.instanceState
  if (
    prev &&
    prev.matricesRef === matricesRef &&
    prev.matricesVersion === matricesVersion &&
    prev.morphRef === morphRef &&
    prev.morphVersion === morphVersion &&
    prev.count === count &&
    prev.infoHash === infoHash
  )
    return false
  if (!probe)
    memo.instanceState = { matricesRef, matricesVersion, morphRef, morphVersion, count, infoHash }
  return !!prev || !alreadyChanged
}
