import { afterAll, beforeAll } from 'bun:test'
import {
  type AnyNodeDefinition,
  type Capabilities,
  CeilingNode,
  nodeRegistry,
  registerNode,
  SeparatorNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'

/**
 * The kinds rooms are made of, with only what the shared controls ask of them: this package has no
 * kinds of its own. The built-in kinds' own declarations are tested where they are.
 */
export function declareRoomKinds() {
  const kind = (
    slug: string,
    schema: unknown,
    capabilities: Capabilities,
    more: Partial<AnyNodeDefinition> = {},
  ) =>
    ({
      ...{ kind: slug, schemaVersion: 99, schema, category: 'structure', defaults: () => ({}) },
      ...{ capabilities, ...more },
    }) as unknown as AnyNodeDefinition
  let restore = () => {}
  beforeAll(() => {
    restore = nodeRegistry._snapshot()
    for (const definition of [
      kind('wall', WallNode, { boundsRooms: 'body' }, { elementBase: true }),
      kind('separator', SeparatorNode, { boundsRooms: 'line' }),
      kind('zone', ZoneNode, {
        paintedRegions: (node, side) => (node as ZoneNode)[side]?.regions ?? [],
      }),
      kind(
        'ceiling',
        CeilingNode,
        {
          paintedRegions: (node, side) =>
            side === 'ceiling' ? ((node as CeilingNode).regions ?? []) : null,
        },
        { surfaceRole: 'ceiling' },
      ),
    ])
      registerNode(definition)
  })
  afterAll(() => restore())
}
