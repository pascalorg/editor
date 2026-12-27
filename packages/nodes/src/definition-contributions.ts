import type { AnyNodeDefinition, NodeDefinition } from '@pascal-app/core'

type NodeSchema = AnyNodeDefinition['schema']

type EditField =
  | 'placement'
  | 'facingIndicator'
  | 'drafting'
  | 'connectedMove'
  | 'carry'
  | 'parametrics'
  | 'subTarget'
  | 'placementNotice'
  | 'quickActions'
  | 'quickActionNodeScope'
  | 'tool'
  | 'affordanceTools'
  | 'affordances'
  | 'toolHints'
  | 'affordanceHints'
  | 'toolOptions'
  | 'toolChoices'
  | 'toolReady'
  | 'snapProfile'
  | 'drawingSnap'
  | 'pointSnap'
  | 'snapDraftDirectional'
  | 'preview'
  | 'keyboardActions'
  | 'handles'
  | 'floorplanDependencies'
  | 'floorplanDependsOnSiblings'
  | 'floorplanAffectedIds'
  | 'floorplanSiblingOverrides'
  | 'floorplanAffordances'
  | 'floorplanMoveTarget'

type Capabilities<S extends NodeSchema> = NonNullable<NodeDefinition<S>['capabilities']>

export type NodeRenderDefinition<S extends NodeSchema> = Omit<
  NodeDefinition<S>,
  EditField | 'capabilities'
> & { capabilities: Omit<Capabilities<S>, 'paint'> }

// The only render adapters are editor-state renderer wrappers and preview ceiling cuts.
export type NodeEditContribution<S extends NodeSchema> = Partial<
  Pick<NodeDefinition<S>, EditField | 'extensions' | 'renderer' | 'nativeRecipes'>
> & { capabilities?: Pick<Capabilities<S>, 'paint' | 'ceilingCut' | 'deletable' | 'openingRoom'> }

/** Contributions merge by capability and extension key; arrays and functions are replaced. */
export function composeNodeDefinition<S extends NodeSchema>(
  render: NodeRenderDefinition<S>,
  edit: NodeEditContribution<S>,
): NodeDefinition<S> {
  return {
    ...render,
    ...edit,
    extensions: { ...render.extensions, ...edit.extensions },
    capabilities: { ...render.capabilities, ...edit.capabilities },
  }
}
