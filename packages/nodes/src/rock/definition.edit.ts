import {
  type AnyNode,
  type AnyNodeId,
  defaultI18n,
  FLAT_GROUND_Y,
  planRock,
  ROCK_EMBED,
  type RockNode,
  rockSpan,
  terrainFieldOf,
} from '@pascal-app/core'
import { addRock } from '@pascal-app/core/agent-operations'
import { polygonPointHandles } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { rockParametrics } from './parametrics'

export const rockEditContribution: NodeEditContribution<typeof RockNode> = {
  snapProfile: 'structural',
  snapDraftDirectional: false,
  placement: {
    family: 'place-on-surface',
    options: { surfaces: ['floor'], pose: 'vertical', parent: 'site' },
    position: (node, point) => {
      const center = node.polygon.reduce(
        (sum, p) => [sum[0]! + p[0] / node.polygon.length, sum[1]! + p[1] / node.polygon.length],
        [0, 0],
      )
      return {
        polygon: node.polygon.map((p) => [
          p[0] + point[0] - center[0]!,
          p[1] + point[2] - center[1]!,
        ]),
      }
    },
    create: (node, nodes) => {
      const plan = planRock(node)
      if (plan.problem || !plan.withinBudget) return { node }
      const site = nodes[node.parentId as AnyNodeId]
      // Only the rock is wanted. Asked of the bare Site, the operation does not work out which walls
      // and floors it goes through, which each move of the pointer would wait for.
      const result = addRock(
        site ? { [site.id]: { ...site, children: [] } as AnyNode } : {},
        {
          siteId: node.parentId!,
          outline: node.polygon,
          height: node.height,
          seed: node.seed,
          rockType: node.rockType,
          weathering: node.weathering,
          moss: node.moss,
          form: node.form,
          strata: node.strata,
          lichen: node.lichen,
        },
        { activeLevelId: null },
      )
      return { node: { ...result.changes?.create?.[0]?.node, ...node } }
    },
    validate: (node) => {
      const plan = planRock(node)
      return plan.problem || !plan.withinBudget
        ? defaultI18n._(
            /* i18n */ {
              id: 'node.rock.placement.invalid',
              message: 'Choose a simple rock outline within the size limit.',
            },
          )
        : null
    },
  },
  handles: (node, scene) => {
    const site = node.parentId ? scene?.nodes()[node.parentId] : undefined
    const ground = site?.type === 'site' ? site : null
    return polygonPointHandles(
      node,
      'polygon',
      node.polygon,
      rockSpan(node, terrainFieldOf(ground), ground ? FLAT_GROUND_Y : 0).footY + ROCK_EMBED,
    )
  },
  parametrics: rockParametrics,
}
