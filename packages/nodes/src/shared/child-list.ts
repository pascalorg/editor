import type {
  AnyNode,
  AnyNodeId,
  ParametricTargetContext,
  ParamField,
  ParamText,
  ParamValues,
} from '@pascal-app/core'
import { triggerSFX } from '@pascal-app/editor'

/** The name a child was given, else its kind and place: "Segment 2". */
const segmentName = (child: AnyNode, index: number): ParamText =>
  child.name
    ? /* i18n */ { id: 'node.panel.name', message: '{name}', values: { name: child.name } }
    : /* i18n */ {
        id: 'node.segmentNumber',
        message: 'Segment {number}',
        values: { number: index + 1 },
      }

/**
 * The parts a node is made of, in its order: the flights of a stair, the planes of a roof. Each row
 * goes to its part, takes it out or moves it along; `add` puts another at the end.
 */
export function childListField<C extends AnyNode>(
  key: string,
  parent: AnyNode,
  children: readonly C[],
  { sceneApi, select }: ParametricTargetContext,
  {
    detail,
    add,
  }: {
    detail: (child: C) => ParamText
    add: readonly { label: ParamText; onClick: () => void }[]
  },
): ParamField<ParamValues> {
  return {
    key,
    kind: 'list',
    add,
    items: children.map((child, index) => ({
      key: child.id,
      label: segmentName(child, index),
      detail: detail(child),
      onSelect: () => select(child.id as AnyNodeId),
      onRemove: () => {
        triggerSFX('sfx:structure-delete')
        sceneApi.delete(child.id as AnyNodeId)
      },
    })),
    onReorder: (id, to) => {
      const live = sceneApi.get(parent.id as AnyNodeId)
      if (!live || !('children' in live)) return
      const order = live.children as string[]
      // The place is counted among the parts listed: anything else the node holds keeps its own.
      const listed = children
        .map((child) => child.id as string)
        .filter((part) => order.includes(part))
      const from = listed.indexOf(id)
      const target = listed[to]
      if (from < 0 || !target || from === to) return
      const next = order.filter((part) => part !== id)
      next.splice(next.indexOf(target) + (to > from ? 1 : 0), 0, id)
      sceneApi.update(live.id as AnyNodeId, { children: next } as Partial<AnyNode>)
    },
  }
}
