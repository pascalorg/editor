import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  nodeRegistry,
  type ParamBoundsField,
  type ParamField,
  type ParametricDescriptor,
  resolveParamBounds,
} from '@pascal-app/core'

type Nodes = Readonly<Record<string, AnyNode | undefined>>
type Descriptor = ParametricDescriptor<AnyNode>
type Conditions = {
  visibleIf?: (node: AnyNode) => boolean
  appliesTo?: (node: AnyNode) => boolean
}

const descriptorOf = (node: AnyNode) =>
  nodeRegistry.forNode(node)?.parametrics as Descriptor | undefined

const fieldsOf = (descriptor: Descriptor | undefined): ParamField<AnyNode>[] =>
  (descriptor?.groups ?? []).flatMap((group) => group.fields as ParamField<AnyNode>[])

const ownField = (node: AnyNode, key: string) =>
  fieldsOf(descriptorOf(node)).find((field) => String(field.key) === key)

/** The definitions of the selected nodes, each resolved from its own recipe. */
export function selectionDefinitions(ids: readonly AnyNodeId[], nodes: Nodes): AnyNodeDefinition[] {
  return [
    ...new Set(
      ids.flatMap((id) => {
        const node = nodes[id]
        const definition = node && nodeRegistry.forNode(node)
        return definition ? [definition as unknown as AnyNodeDefinition] : []
      }),
    ),
  ]
}

/** What a field accepts, apart from the node it is read on. */
const accepts = (field: ParamField<AnyNode>) => {
  const { default: _default, min: _min, max: _max, step: _step, ...rest } = field as Record<
    string,
    unknown
  >
  return JSON.stringify(rest)
}

/**
 * One inspector for a selection of several recipes: only the fields every one of them has and
 * reads the same way, each node keeping its own limits, visibility and follow-up edits.
 */
export function sharedParametrics(
  definitions: readonly AnyNodeDefinition[],
): Descriptor | undefined {
  const descriptors = definitions.map((definition) => definition.parametrics as Descriptor)
  const [first, ...others] = descriptors
  if (!first || others.some((other) => !other)) return undefined
  if (!others.length) return first
  const share = (field: ParamField<AnyNode>): ParamField<AnyNode>[] => {
    const key = String(field.key)
    const twins = others.map((other) => fieldsOf(other).find((entry) => String(entry.key) === key))
    if (
      field.kind === 'custom' ||
      twins.some((twin) => !twin || accepts(twin) !== accepts(field))
    )
      return []
    const conditions: Conditions = {
      visibleIf: (node) => (ownField(node, key) as Conditions | undefined)?.visibleIf?.(node) ?? true,
      appliesTo: (node) => (ownField(node, key) as Conditions | undefined)?.appliesTo?.(node) ?? true,
    }
    if (field.kind !== 'number') return [{ ...field, ...conditions } as ParamField<AnyNode>]
    return [
      {
        ...field,
        ...conditions,
        bounds: (node, host) => {
          const own = ownField(node, key) as ParamBoundsField<AnyNode> | undefined
          return own ? resolveParamBounds(own, node, host) : {}
        },
      } as ParamField<AnyNode>,
    ]
  }
  return {
    groups: first.groups.flatMap((group) => {
      const fields = (group.fields as ParamField<AnyNode>[]).flatMap(share)
      return fields.length ? [{ ...group, fields }] : []
    }),
    derive: (next, patch, previous, nodes) =>
      descriptorOf(next)?.derive?.(next, patch, previous, nodes) ?? {},
    reconcile: (previous, next, nodes) =>
      descriptorOf(next)?.reconcile?.(previous, next, nodes) ?? [],
  }
}
