import { emitter, useInteractive, useScene } from '@pascal-app/core'
import { type RootState, useFrame, useThree } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { useViewerEngine } from '../../components/viewer/viewer-island'
import { daylightUniforms, getActiveDaylightAtmosphere } from '../../lib/daylight/runtime'
import { isIsolationActive } from '../../lib/isolation'
import { attachOcclusionCuller, type CullingPipeline } from '../../lib/occlusion-culler'
import { sectionActive } from '../../lib/section'
import { registerVisualOwner } from '../../lib/visual-lod'
import { xrayActive } from '../../lib/xray'
import useViewer from '../../store/use-viewer'
import { hasFloorCut, isWalkCamera } from './interior-cull/cull-view'
import { createFrameController } from './interior-cull/frame-controller'
import { createSkylineCuller } from './interior-cull/skyline-culler'
import {
  capturing,
  collectLinkedGates,
  distanceCullSuspendDepth,
  presentationRevision,
  runTransientCullToggle,
  thumbnailCaptures,
} from './interior-cull/suspension'
import { glassMirrorsOutdoors } from './portal-glass-policy'
import { storeyPlannerFor } from './storey-plan-frame'

/** Publishes the eye-only mask. */
export function InteriorCullSystem() {
  const { invalidate, scene, gl, get } = useThree()
  const engine = useViewerEngine()
  useEffect(() => {
    const pipeline = (gl as unknown as { drawingPipeline?: CullingPipeline }).drawingPipeline
    if (!pipeline?.isCulled) return
    const culler = createSkylineCuller(scene)
    const detach = attachOcclusionCuller({
      scene,
      pipeline,
      culler,
      getCamera: () => get().camera,
      isEnabled: () => !engine?.viewRequest?.capture && !scene.userData.__glbOcclusionActive,
    })
    return () => {
      detach()
      culler.dispose()
    }
  }, [engine, scene, gl, get])
  const controller = useMemo(() => createFrameController(scene), [scene])
  const lastCamPos = useRef(new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN))
  const camPos = useRef(new THREE.Vector3())
  const sampledPosition = useRef(new THREE.Vector3())
  const rotation = useRef(new THREE.Quaternion())
  const lens = useRef(new THREE.Matrix4())
  const lastState = useRef<unknown[] | null>(null)
  const lastDistance = useRef(-1)

  useLayoutEffect(() => {
    const revealCapture = () => {
      lastState.current = null
      controller.bypass(camPos.current, 1)
      // The shutter can fire without another island frame. Reopen shared batches
      // synchronously and let the next linked sync establish the new eye mask.
      runTransientCullToggle(() => {
        for (const gate of collectLinkedGates(true)) gate(true)
      })
      return Promise.resolve()
    }
    const releaseVisual = registerVisualOwner(
      revealCapture,
      () => {
        lastState.current = null
        invalidate()
      },
      revealCapture,
    )
    const onBeforeCapture = () => {
      thumbnailCaptures.add(controller)
      void revealCapture()
    }
    const onAfterCapture = () => {
      thumbnailCaptures.delete(controller)
      lastState.current = null
      invalidate()
    }
    emitter.on('thumbnail:before-capture', onBeforeCapture)
    emitter.on('thumbnail:after-capture', onAfterCapture)
    return () => {
      releaseVisual()
      emitter.off('thumbnail:before-capture', onBeforeCapture)
      emitter.off('thumbnail:after-capture', onAfterCapture)
      thumbnailCaptures.delete(controller)
      controller.restoreAll()
    }
  }, [controller, invalidate])

  // Priority 5.5: runs after LevelSystem (5) and geometry transforms settle;
  // NodeBatchSystem (5) subscribes synchronously via `subscribeDistanceCullChanges` so
  // distance-culled batch slices still toggle immediately on the same frame.
  const frame = ({ camera, size, clock }: RootState) => {
    const nodes = useScene.getState().nodes
    const viewer = useViewer.getState()
    const isOrtho = Boolean((camera as { isOrthographicCamera?: boolean }).isOrthographicCamera)
    // Walk uses physical rooms and the eye frustum even when the daylight renderer is off.
    const walk = isWalkCamera(camera, viewer)
    const indoor = daylightUniforms.cameraOutside.value < 0.5
    const daylight = getActiveDaylightAtmosphere() !== null && viewer.shading !== 'solid'
    const { doorAnimations, windowAnimations } = useInteractive.getState()
    const radiusScale = engine?.dynamicResolution?.effectiveScale ?? 1
    const bypassed =
      isOrtho ||
      Boolean(engine?.viewRequest?.capture) ||
      distanceCullSuspendDepth > 0 ||
      capturing() ||
      isIsolationActive() ||
      viewer.isolatedZoneId !== null ||
      viewer.wallMode !== 'up' ||
      viewer.levelMode === 'solo' ||
      viewer.levelMode === 'exploded' ||
      sectionActive(viewer) ||
      xrayActive(viewer)

    // Selection arrays can be republished with identical contents during a walk.
    const inputs = [
      // A leaf that is asked to move shows the room behind it before it has moved.
      doorAnimations,
      windowAnimations,
      glassMirrorsOutdoors(),
      indoor,
      daylight,
      camera,
      size.height,
      viewer.walkthroughMovement,
      viewer.walkthroughMode,
      viewer.renderQuality,
      viewer.isolatedZoneId,
      viewer.levelMode,
      viewer.wallMode,
      hasFloorCut(viewer),
      viewer.showCeilingTops,
      viewer.selection.levelId,
      viewer.hoveredId,
      bypassed,
      camera.layers.mask,
      ...viewer.selection.selectedIds,
    ]
    const prev = lastState.current
    const sameInputs =
      lastDistance.current === presentationRevision &&
      prev?.length === inputs.length &&
      lens.current.equals(camera.projectionMatrix) &&
      inputs.every((value, i) => value === prev[i])

    camera.getWorldPosition(camPos.current)
    const movedSq = camPos.current.distanceToSquared(lastCamPos.current)
    // The margin is relative to the last full plan. A small motion can stop
    // inside that margin, so use the last sampled pose for idle detection.
    const moving = viewer.cameraDragging || !sampledPosition.current.equals(camPos.current)
    sampledPosition.current.copy(camPos.current)
    if (
      sameInputs &&
      !controller.unfinished &&
      (!controller.revealsPending || movedSq === 0) &&
      rotation.current.equals(camera.quaternion) &&
      (movedSq === 0 || movedSq < controller.movementMargin ** 2) &&
      (bypassed ||
        (controller.drawsCurrent() &&
          controller.structureCurrent(nodes, viewer, movedSq === 0) &&
          (moving || controller.revealsPending || !controller.checkStationary(nodes)))) &&
      !controller.updateRingFrame(camPos.current, radiusScale)
    ) {
      if (!bypassed && controller.revealsPending) {
        controller.promote(camera, nodes, walk)
        lastDistance.current = presentationRevision
        if (controller.revealsPending) invalidate()
      }
      return
    }

    lastCamPos.current.copy(camPos.current)
    rotation.current.copy(camera.quaternion)
    lens.current.copy(camera.projectionMatrix)
    lastState.current = inputs
    if (bypassed) {
      controller.bypass(camPos.current, radiusScale)
      lastDistance.current = presentationRevision
      return
    }
    controller.update(camera, nodes, viewer, {
      radiusScale,
      viewportHeight: size.height,
      requireDaylightMirror: !walk,
      sliced: true,
      moving,
      planStoreys: storeyPlannerFor(controller, clock.elapsedTime),
    })
    lastDistance.current = presentationRevision
    if (controller.revealsPending || controller.unfinished) invalidate()
  }
  useFrame((state) => controller.withFrameFacts(() => frame(state)), 5.5)

  return null
}
