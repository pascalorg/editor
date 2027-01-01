import type { AnyNode } from '@pascal-app/core'
import * as THREE from 'three'
import { buildPortalGraph } from '../../../engine/portal-graph'
import {
  planVisibility,
  type VisibilityPlan,
  type VisibilityRecord,
} from '../../../engine/visibility-plan'
import type { InteriorStructure } from '../interior-structure-build'
import { createPortalPolicy, glassMirrorsOutdoors } from '../portal-glass-policy'
import { roomsBehindNearPlane } from '../portal-room-certificate'
import { INTERIOR_CULL_ENTER_M, INTERIOR_CULL_EXIT_M } from './thresholds'

/** Plans one eye after another: a proof counts once the plan before it agrees. */
export function createEyePlanner() {
  let previous: VisibilityPlan | undefined
  let frame = 0
  const lastEye = new THREE.Vector3()
  const lastRotation = new THREE.Quaternion()
  const projection = new THREE.Matrix4()
  return {
    lastEye,
    get previous() {
      return previous
    },
    forget() {
      previous = undefined
    },
    plan({
      camera,
      cameraPos,
      nodes,
      structure,
      epoch,
      occluded,
      candidates,
      reset,
    }: {
      camera: THREE.Camera
      cameraPos: THREE.Vector3
      nodes: Readonly<Record<string, AnyNode>>
      structure: InteriorStructure | undefined
      epoch: number
      occluded: ReadonlySet<number>
      candidates: readonly VisibilityRecord[]
      reset: boolean
    }) {
      reset ||=
        lastEye.distanceTo(cameraPos) > INTERIOR_CULL_ENTER_M - INTERIOR_CULL_EXIT_M ||
        lastRotation.angleTo(camera.quaternion) > Math.PI / 4
      lastEye.copy(cameraPos)
      lastRotation.copy(camera.quaternion)
      previous = planVisibility(
        {
          frame: ++frame,
          epoch,
          viewKey: camera.uuid,
          pass: 'beauty',
          occluded,
          pose: cameraPos.toArray(),
          near: (camera as THREE.PerspectiveCamera).near,
          within: structure && roomsBehindNearPlane(structure.roomProofs.values(), camera),
          viewProjection: projection.multiplyMatrices(
            camera.projectionMatrix,
            camera.matrixWorldInverse,
          ).elements,
          reset,
          previous,
        },
        candidates,
        // A fully distance-rejected tower needs no aperture traversal.
        candidates.length ? structure!.graph! : buildPortalGraph(epoch, []),
        createPortalPolicy(nodes, {
          cameraOutside: glassMirrorsOutdoors(),
          perspective: (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true,
        }),
      )
      return previous
    },
  }
}
