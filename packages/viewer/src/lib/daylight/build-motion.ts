import { isCameraMoving, isViewObserved } from '../../engine/view-motion'

export interface DaylightBuildMotionInput {
  cameraDragging: boolean
  pointersActive: boolean
  wheelActive: boolean
  poseMoving: boolean
  initialBuild: boolean
}

export interface DaylightBuildMotionState {
  /** Any camera or pointer/wheel navigation (used for whole-scene emitter scans). */
  navigating: boolean
  /** Whether background room-map construction should pause for camera motion. */
  pauseBuild: boolean
  /** Whether the drawn view itself is currently moving (`isCameraMoving()`). */
  viewMoving: boolean
}

/**
 * Evaluates camera-motion gating for background daylight room builds.
 *
 * Explicit drag/pointer/wheel input always pauses builds. Once rooms have committed,
 * any camera motion pauses rebuilds until rest. During the initial uncommitted build
 * (`!committed || rooms.length === 0`, covering pre-hydration empty commits in the editor)
 * in a live observed view (`ViewerEngine`), programmatic/rail camera motion does not strand
 * the initial room build before rooms have ever committed.
 * A truly roomless scene remains `initialBuild`, which is acceptable because its rebuilds
 * only fire on structural edits.
 */
export function evaluateDaylightBuildMotion(
  input: DaylightBuildMotionInput,
): DaylightBuildMotionState {
  const viewMoving = isCameraMoving()
  const explicitInput = input.cameraDragging || input.pointersActive || input.wheelActive
  const navigating = explicitInput || input.poseMoving || viewMoving
  const pauseBuild =
    explicitInput || (!(input.initialBuild && isViewObserved()) && (input.poseMoving || viewMoving))
  return { navigating, pauseBuild, viewMoving }
}
