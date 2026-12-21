import { FenceGateNode, FenceOpeningNode, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'

import {
  AnimationClip,
  type KeyframeTrack,
  type Object3D,
  QuaternionKeyframeTrack,
  VectorKeyframeTrack,
} from 'three'
import type { NodeRenderDefinition } from '../definition-contributions'
import { fenceGateBatchable, staticBatchable } from '../shared/node-batch/batchable'
import { buildFenceFeatureFloorplan } from './floorplan'
import { buildFenceFeatureGeometry } from './geometry'
import { fenceGateMechanism } from './mechanism'

function bakeFenceGateClip(id: string, object: Object3D): AnimationClip | null {
  const tracks: KeyframeTrack[] = []
  object.traverse((part) => {
    const marker = part.userData.pascalFenceGateLeaf as
      | { openRotationY?: number; slide?: [number, number, number, number][] }
      | undefined
    // A sliding leaf steps off the fence, then runs along it (turning with a curved fence): its
    // clip follows the recorded path, so it never cuts across the jamb in a straight line.
    if (marker?.slide && marker.slide.length > 1) {
      const times = marker.slide.map(([time]) => time)
      const positions = marker.slide.flatMap(([, x, z]) => [x, 0, z])
      const rotations = marker.slide.flatMap(([, , , rotationY]) => {
        part.rotation.y = rotationY
        return part.quaternion.toArray()
      })
      part.position.set(positions[0]!, 0, positions[2]!)
      part.rotation.y = marker.slide[0]![3]
      tracks.push(
        new VectorKeyframeTrack(`${part.uuid}.position`, times, positions),
        new QuaternionKeyframeTrack(`${part.uuid}.quaternion`, times, rotations),
      )
      return
    }
    if (typeof marker?.openRotationY !== 'number' || Math.abs(marker.openRotationY) < 1e-5) return
    part.rotation.y = 0
    const closed = part.quaternion.clone()
    part.rotation.y = marker.openRotationY
    const open = part.quaternion.clone()
    part.rotation.y = 0
    tracks.push(
      new QuaternionKeyframeTrack(
        `${part.uuid}.quaternion`,
        [0, 1],
        [...closed.toArray(), ...open.toArray()],
      ),
    )
  })
  if (tracks.length === 0) return null
  const clip = new AnimationClip(`${id}: open`, 1, tracks)
  clip.userData = { loop: false }
  return clip
}

export const fenceGateRenderDefinition: NodeRenderDefinition<
  typeof FenceGateNode | typeof FenceOpeningNode
> & { kind: 'fence-gate' } = {
  schemaVersion: FAMILY_VERSIONS['fence-gate'],
  category: 'structure' as const,
  capabilities: {
    movable: { axes: ['x', 'z'], gridSnap: true },
    exterior: true,
    selectable: { hitVolume: 'bbox' as const },
    deletable: true,
    batchable: fenceGateBatchable,
    mechanism: fenceGateMechanism,
  },
  geometry: buildFenceFeatureGeometry,
  system: {
    module: () => import('./system'),
    priority: 2,
  },
  kind: 'fence-gate',
  extensions: { 'pascal:viewer': { family: 'site' } },
  schema: FenceGateNode,
  frame: storedPlacementFrame,
  exportAnimation: ({ node, object }) =>
    node.type === 'fence-gate' ? bakeFenceGateClip(node.id, object) : null,
  defaults: () => {
    const { id, type, ...rest } = FenceGateNode.parse({})
    return rest
  },
  floorplan: buildFenceFeatureFloorplan,
  presentation: {
    label: 'Gate',
    description: 'A gate hosted by a fence.',
    icon: { kind: 'url', src: '/icons/fence.webp' },
    paletteSection: 'structure',
    hidden: true,
  },
}

export const fenceOpeningRenderDefinition: NodeRenderDefinition<
  typeof FenceGateNode | typeof FenceOpeningNode
> & { kind: 'fence-opening' } = {
  schemaVersion: FAMILY_VERSIONS['fence-opening'],
  category: 'structure' as const,
  capabilities: {
    movable: { axes: ['x', 'z'], gridSnap: true },
    exterior: true,
    selectable: { hitVolume: 'bbox' as const },
    deletable: true,
    batchable: staticBatchable,
  },
  geometry: buildFenceFeatureGeometry,
  kind: 'fence-opening',
  extensions: { 'pascal:viewer': { family: 'site' } },
  schema: FenceOpeningNode,
  frame: storedPlacementFrame,
  defaults: () => {
    const { id, type, ...rest } = FenceOpeningNode.parse({})
    return rest
  },
  floorplan: buildFenceFeatureFloorplan,
  presentation: {
    label: 'Open Passage',
    description: 'An intentional opening in a fence.',
    icon: { kind: 'url', src: '/icons/door.webp' },
    paletteSection: 'structure',
    hidden: true,
  },
}
