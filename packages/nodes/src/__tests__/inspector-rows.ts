import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  type ParametricDescriptor,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamText,
  type ParamValues,
  useScene,
} from '@pascal-app/core'
import { useDrawingView } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'

const text = (value: ParamText | undefined): string | undefined =>
  value === undefined || typeof value === 'string'
    ? value
    : (value.message ?? '').replace(/\{(\w+)\}/g, (_, name) => String(value.values?.[name] ?? ''))

/**
 * The selected node's inspector as the generated inspector reads it: each row with its section, its
 * label and what it shows, and `set`, which commits a value as the row's control does.
 */
export function inspectorRows(parametrics: ParametricDescriptor<any> | undefined) {
  const target = parametrics?.target as ParametricTarget<AnyNode>
  const id = useViewer.getState().selection.selectedIds[0] as AnyNodeId
  const node = useScene.getState().nodes[id]!
  const context: ParametricTargetContext = {
    sceneApi: createSceneApi(useScene),
    subId: null,
    select: () => {},
    display: {
      unit: useViewer.getState().unit,
      metricNotation: 'meters',
      locale: 'en',
      drawingType: useDrawingView.getState().drawingType,
    },
  }
  return target.groups(node, context).flatMap(({ label: section, fields }) =>
    fields.map((field: ParamField<ParamValues>) => {
      const key = String(field.key)
      return {
        section,
        key,
        label: text(field.label),
        kind: field.kind,
        field: field as ParamField<ParamValues> & Record<string, any>,
        value: target.value(node, key, context) as any,
        set: (value: unknown) =>
          target.commit(useScene.getState().nodes[id]!, { [key]: value }, context),
      }
    }),
  )
}

export type InspectorRow = ReturnType<typeof inspectorRows>[number]

/** The one row `key` names; throws when it is not shown. */
export function row(rows: InspectorRow[], key: string): InspectorRow {
  const found = rows.filter((entry) => entry.key === key)
  if (found.length !== 1) throw new Error(`expected one ${key}, found ${found.length}`)
  return found[0]!
}

export const sectionsOf = (rows: InspectorRow[]) => [...new Set(rows.map(({ section }) => section))]
