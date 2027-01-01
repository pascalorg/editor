import type { Plane, Scene } from 'three'
import { isAttachedAndVisible, type PartitionedSnapshot } from './static-render-slices'
import type { DisabledClip } from './static-render-types'

export function computeSectionShadowSignature(
  sectionRoot: DisabledClip | null,
  sectionActive: boolean,
): string {
  if (!sectionActive || !sectionRoot || !sectionRoot.enabled || !sectionRoot.clipShadows) return ''
  const planes = sectionRoot.clippingPlanes as readonly Plane[] | undefined
  if (!planes?.length) return ''
  let sig = '1:'
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i]!
    sig += `${p.normal.x.toFixed(4)},${p.normal.y.toFixed(4)},${p.normal.z.toFixed(4)},${p.constant.toFixed(4)};`
  }
  return sig
}

export function computeAttachedLevelsSignature(snap: PartitionedSnapshot, scene: Scene): string {
  let sig = ''
  for (const [levelId, slice] of snap.levels) {
    if (slice.levelObj && isAttachedAndVisible(slice.levelObj, scene)) {
      sig += `${levelId},`
    }
  }
  return sig
}
