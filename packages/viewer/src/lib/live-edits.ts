import { sceneRegistry, useDrawnTransforms } from '@pascal-app/core'
import { carriedNode } from './carried-node'

/** Whether the live transform of a node is somebody's edit. */
export const isEdited = (id: string) => {
  const carried = carriedNode()
  return carried?.id !== id || sceneRegistry.nodes.get(id) !== carried.object
}

/** How many nodes somebody is moving. */
export function liveTransformEdits(): number {
  const { transforms } = useDrawnTransforms.getState()
  const carried = carriedNode()
  return transforms.size - (carried && transforms.has(carried.id) && !isEdited(carried.id) ? 1 : 0)
}
