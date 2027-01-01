import { type InteractiveState, useInteractive } from '@pascal-app/core'

type Swings = Pick<InteractiveState, 'doorAnimations' | 'windowAnimations'>
type Poses = Swings & Pick<InteractiveState, 'doors'>

/**
 * Whether a door or a window is on its way. The store publishes a new pose on each frame of the
 * run, so whatever redraws or relights the scene for a pose waits for the landing.
 */
export function openingsSwinging(state: Swings = useInteractive.getState()): boolean {
  for (const _ in state.doorAnimations) return true
  for (const _ in state.windowAnimations) return true
  return false
}

/**
 * The poses a picture was drawn with. They stay current while an opening moves: at rest, a picture
 * from before the run or from the middle of it is out of date, once.
 */
export class DrawnPoses {
  private drawn: readonly unknown[] = []

  /** `geometry` is part of the pose: a leaf that cannot be posed in place is rebuilt each frame. */
  current(state: Poses, geometry: number): boolean {
    return (
      openingsSwinging(state) ||
      (this.drawn[0] === state.doors &&
        this.drawn[1] === state.doorAnimations &&
        this.drawn[2] === state.windowAnimations &&
        this.drawn[3] === geometry)
    )
  }

  take(state: Poses, geometry: number): void {
    this.drawn = openingsSwinging(state)
      ? []
      : [state.doors, state.doorAnimations, state.windowAnimations, geometry]
  }
}
