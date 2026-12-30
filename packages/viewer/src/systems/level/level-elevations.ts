import { getLevelElevations } from '@pascal-app/core'

type Nodes = Parameters<typeof getLevelElevations>[0]

/** By snapshot, held weakly: a closed project's nodes go with it, whoever read them last. */
const elevations = new WeakMap<Nodes, ReturnType<typeof getLevelElevations>>()

/** Where each level of a snapshot stands, worked out once for every system that asks. */
export function readLevelElevations(nodes: Nodes): ReturnType<typeof getLevelElevations> {
  let known = elevations.get(nodes)
  if (!known) {
    known = getLevelElevations(nodes)
    elevations.set(nodes, known)
  }
  return known
}
