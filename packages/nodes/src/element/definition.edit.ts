import type { ElementNode, ElementTypeNode } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'

export const elementEditContribution: NodeEditContribution<typeof ElementNode> = {}
export const elementTypeEditContribution: NodeEditContribution<typeof ElementTypeNode> = {}
