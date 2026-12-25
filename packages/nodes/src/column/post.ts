import {
  type AnyNode,
  type AnyNodeId,
  type ColumnNode,
  type ColumnPostBase,
  FRAMING_POST_BASE_LABELS,
  FRAMING_POST_MATERIAL_REF,
  FRAMING_POST_SIZES,
  type FramingPostSize,
  formatLinearMeasurement,
  framingPostBasePatch,
  framingPostHeightLimit,
  framingPostSize,
  framingPostTopAt,
  type ParametricTargetContext,
  type ParamField,
  type ParamValues,
} from '@pascal-app/core'
import { electedPostFoot } from './post-placement'

/** Sawn lumber for a post kept dry inside; a post's default is treated (`FRAMING_POST_MATERIAL_REF`). */
const UNTREATED_REF = 'library:wood-woodfine2'

/** The fields that make a post another square size, its base kept in proportion. */
export function framingPostSizePatch(post: ColumnNode, size: FramingPostSize): Partial<ColumnNode> {
  const side = FRAMING_POST_SIZES[size]
  return {
    width: side,
    depth: side,
    radius: side / 2,
    ...framingPostBasePatch(
      { width: side, depth: side, slots: post.slots },
      post.postBase ?? 'none',
    ),
  }
}

/** Where a post's top goes: the beam over it, else the ceiling plane, and its height to it from its foot. */
export function framingPostFit(
  nodes: Record<AnyNodeId, AnyNode>,
  post: ColumnNode,
  foot: number,
): { height: number; beamId: string | null } | null {
  if (!post.parentId) return null
  const { top, beamId } = framingPostTopAt(
    nodes,
    post.parentId,
    [post.position[0], post.position[2]],
    { baseElevation: foot, side: post.width },
  )
  return { height: top - foot, beamId }
}

export function postFit(node: ColumnNode, { sceneApi }: ParametricTargetContext) {
  const nodes = sceneApi.nodes()
  return node.parentId
    ? framingPostFit(nodes, node, electedPostFoot(nodes, node.parentId)(node))
    : null
}

export function postFields(
  node: ColumnNode,
  { display }: ParametricTargetContext,
): ParamField<ParamValues>[] {
  const limit = framingPostHeightLimit(node)
  return [
    {
      key: 'postSize',
      label: 'Size',
      kind: 'enum',
      display: 'segmented',
      options: [...Object.keys(FRAMING_POST_SIZES), ...(framingPostSize(node) ? [] : ['custom'])],
    },
    {
      key: 'postBase',
      label: 'Base',
      kind: 'enum',
      display: 'segmented',
      options: ['none', 'post-base', 'pier'],
      optionLabels: FRAMING_POST_BASE_LABELS,
    },
    {
      key: 'wood',
      label: 'Wood',
      kind: 'enum',
      display: 'segmented',
      options: ['treated', 'untreated'],
    },
    {
      key: 'height',
      label: 'Height',
      kind: 'number',
      min: 0.3,
      step: 0.01,
      precision: 3,
      unit: 'm',
      hint: limit
        ? /* i18n */ {
            id: 'node.column.postSection.aSizeDeckPostStandsNo',
            message:
              'A {size} deck post stands no taller than {limit} (IRC Table R507.4, by species and the area it carries). Check it or use the next size up.',
            values: {
              size: limit.size,
              limit: formatLinearMeasurement(
                limit.limit,
                display?.unit ?? 'metric',
                display?.metricNotation ?? 'meters',
              ),
            },
          }
        : undefined,
    },
  ]
}
export function postValue(node: ColumnNode, key: string) {
  if (key === 'postSize') return framingPostSize(node) ?? 'custom'
  if (key === 'postBase') return node.postBase ?? 'none'
  if (key === 'wood')
    return (node.slots?.shaft ?? FRAMING_POST_MATERIAL_REF) === FRAMING_POST_MATERIAL_REF
      ? 'treated'
      : 'untreated'
  return node[key as keyof ColumnNode]
}
export function postEdit(node: ColumnNode, patch: ParamValues): Partial<ColumnNode> {
  if ('postSize' in patch)
    return patch.postSize === 'custom'
      ? {}
      : framingPostSizePatch(node, patch.postSize as FramingPostSize)
  if ('postBase' in patch && patch.postBase)
    return framingPostBasePatch(node, patch.postBase as ColumnPostBase)
  if ('wood' in patch)
    return {
      slots: {
        ...node.slots,
        shaft: patch.wood === 'treated' ? FRAMING_POST_MATERIAL_REF : UNTREATED_REF,
      },
    }
  return patch
}
