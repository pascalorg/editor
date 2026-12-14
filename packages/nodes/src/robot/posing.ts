import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  robotDescriptionsGeneration,
  shippedRobotDescription,
  subscribeRobotDescriptions,
} from './descriptions'
import { holdRobotDescription } from './load'
import type { RobotDescription, RobotJoint } from './urdf'

/**
 * A robot's stored joint values that are values: own entries with finite numbers (a stored node is
 * not parsed when a scene opens, so this is not assumed).
 */
export function robotJointValues(stored: unknown): Array<[string, number]> {
  if (!stored || typeof stored !== 'object') return []
  return Object.entries(stored).filter(
    (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
  )
}

/** The joints a person poses: those that move on their own (not mimic, fixed, floating or planar). */
export function posableRobotJoints(description: RobotDescription): RobotJoint[] {
  return description.joints.filter(
    (joint) =>
      !joint.mimic &&
      (joint.type === 'revolute' || joint.type === 'prismatic' || joint.type === 'continuous'),
  )
}

type DescriptionState = { key: string; description: RobotDescription | null }

/**
 * A robot's description, the one the renderer draws (one shared load, held while the caller shows
 * it, read again when the host's resolver changes); a shipped one is known at once. Null until
 * known, or when it cannot be had.
 */
export function useRobotDescription(reference: unknown): RobotDescription | null {
  const generation = useSyncExternalStore(
    subscribeRobotDescriptions,
    robotDescriptionsGeneration,
    robotDescriptionsGeneration,
  )
  const key = reference === undefined ? '' : `${generation} ${JSON.stringify(reference)}`
  const [state, setState] = useState<DescriptionState>({ key: '', description: null })
  useEffect(() => {
    if (!key) return
    let cancelled = false
    const hold = holdRobotDescription(JSON.parse(key.slice(key.indexOf(' ') + 1)))
    hold.loaded.then(
      ({ description }) => {
        if (!cancelled) setState({ key, description })
      },
      () => {
        if (!cancelled) setState({ key, description: null })
      },
    )
    return () => {
      cancelled = true
      hold.release()
    }
  }, [key])
  if (state.key === key && state.description) return state.description
  return key ? shippedRobotDescription(reference) : null
}
