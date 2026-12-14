import {
  type AnyNode,
  type ParametricDescriptor,
  type ParamGroup,
  type ParamValues,
  resolveNodeSurfacePose,
  roofLineCoordinates,
  roofSurfaceLines,
  type SurfaceBinding,
} from '@pascal-app/core'
import type { RidgeVentNode } from './schema'

const RIDGE_DISTANCE_KEY = 'distanceAlongRidge'
const CONTINUOUS_NODE_KEYS = new Set(['length', 'width', 'height'])

function clampToRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function resolveRidgeBindingLine(
  node: RidgeVentNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
) {
  const binding = node.surfaceBinding
  if (!binding) return null
  const host = nodes[binding.target]
  if (host?.type !== 'roof-segment') return null
  const line = roofSurfaceLines(host).find((l) => l.feature === binding.feature)
  if (!line) return null
  const { length } = roofLineCoordinates(line, [0, 0, 0])
  if (!(length > 0)) return null
  return { binding, host, line, length }
}

function buildRidgeDistancePatch(
  node: RidgeVentNode,
  rawDistance: number,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): Partial<RidgeVentNode> | null {
  if (!Number.isFinite(rawDistance)) return null
  const ridge = resolveRidgeBindingLine(node, nodes)
  if (!ridge) return null
  const u = clampToRange(rawDistance, 0, ridge.length)
  const nextBinding: SurfaceBinding = { ...ridge.binding, u }
  const resolved = resolveNodeSurfacePose(
    { ...node, surfaceBinding: nextBinding },
    nextBinding,
    node.parentId,
    nodes as Readonly<Record<string, AnyNode>>,
    node.surfaceRotation ?? 0,
  )
  return {
    surfaceBinding: nextBinding,
    position: resolved.position,
    rotation: typeof resolved.rotation === 'number' ? resolved.rotation : node.rotation,
  }
}

const ridgeVentBaseGroups: ParamGroup<RidgeVentNode>[] = [
  {
    label: 'Style',
    fields: [
      {
        key: 'style',
        kind: 'enum',
        options: ['standard', 'shingled', 'metal'],
        display: 'segmented',
      },
      { key: 'endCaps', kind: 'boolean', default: true },
    ],
  },
  {
    label: 'Dimensions',
    fields: [
      { key: 'length', kind: 'number', unit: 'm', min: 0.5, max: 1000, step: 0.05, default: 2.0 },
      { key: 'width', kind: 'number', unit: 'm', min: 0.1, max: 0.6, step: 0.01, default: 0.3 },
      {
        key: 'height',
        kind: 'number',
        unit: 'm',
        min: 0.03,
        max: 0.2,
        step: 0.005,
        default: 0.1,
      },
    ],
  },
]

const ridgePositionGroup: ParamGroup<ParamValues> = {
  label: 'Position',
  fields: [{ key: RIDGE_DISTANCE_KEY, kind: 'number', unit: 'm', min: 0, step: 0.05, default: 0 }],
}

export const ridgeVentParametrics: ParametricDescriptor<RidgeVentNode> = {
  groups: ridgeVentBaseGroups,
  extractionGroups: [ridgePositionGroup],
  target: {
    groups: (node, { sceneApi }) => {
      const groups = ridgeVentBaseGroups as unknown as ParamGroup<ParamValues>[]
      const ridge = resolveRidgeBindingLine(node, sceneApi.nodes())
      if (!ridge) return groups
      return [
        ...groups,
        {
          ...ridgePositionGroup,
          fields: [
            {
              ...ridgePositionGroup.fields[0]!,
              max: ridge.length,
              bounds: (liveNode, host) => {
                const live = resolveRidgeBindingLine(
                  liveNode as unknown as RidgeVentNode,
                  host ? { [host.id]: host } : {},
                )
                return { min: 0, max: live ? live.length : ridge.length }
              },
            },
          ],
        },
      ]
    },
    value: (node, key) => {
      if (key === RIDGE_DISTANCE_KEY) return node.surfaceBinding?.u ?? 0
      return (node as Record<string, unknown>)[key]
    },
    preview: (node, patch, { sceneApi }) => {
      if (RIDGE_DISTANCE_KEY in patch) {
        return buildRidgeDistancePatch(node, Number(patch[RIDGE_DISTANCE_KEY]), sceneApi.nodes())
      }
      if (Object.keys(patch).some((key) => CONTINUOUS_NODE_KEYS.has(key))) {
        return patch as Partial<RidgeVentNode>
      }
      return null
    },
    commit: (node, patch, { sceneApi }) => {
      if (RIDGE_DISTANCE_KEY in patch) {
        const update = buildRidgeDistancePatch(
          node,
          Number(patch[RIDGE_DISTANCE_KEY]),
          sceneApi.nodes(),
        )
        if (update) sceneApi.update(node.id, update as Partial<AnyNode>)
        return
      }
      sceneApi.update(node.id, patch as Partial<AnyNode>)
    },
  },
}
