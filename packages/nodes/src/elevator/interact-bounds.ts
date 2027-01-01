import {
  type AnyNode,
  getElevatorShaftDepth,
  getElevatorShaftWidth,
  isNativeElevator,
  resolveElevatorLevels,
} from '@pascal-app/core'
import { Box3, Vector3 } from 'three'

/** Metres about the shaft for the buttons of its landings, and over and under its storeys. */
const [LANDING, PIT] = [0.6, 0.5]

/** A lift with the landings of every storey that it goes to. */
export function elevatorInteractBounds(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): Box3 | null {
  if (!isNativeElevator(node)) return null
  const { shaftBaseY, shaftTopY } = resolveElevatorLevels(
    node,
    nodes as Parameters<typeof resolveElevatorLevels>[1],
  )
  const x = getElevatorShaftWidth(node) / 2 + LANDING
  const z = getElevatorShaftDepth(node) / 2 + LANDING
  return new Box3(new Vector3(-x, shaftBaseY - PIT, -z), new Vector3(x, shaftTopY + PIT, z))
}
