import type { FloorOpeningNode } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { openingFollowsOwner } from './owner-preview'
import { floorOpeningHandles } from './shape'

export const floorOpeningEditContribution: NodeEditContribution<typeof FloorOpeningNode> = {
  floorplanSiblingOverrides: openingFollowsOwner,
  handles: (node, scene) => floorOpeningHandles(node, scene),
}
